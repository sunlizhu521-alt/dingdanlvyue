import { transaction } from '../../db.js';
import { SLOTS } from '../shared/fulfillment.js';
import { initializeAccess, requireViewer } from './fulfillment-access.js';
import { initializeFiles, importInitialDimension } from './fulfillment-files.js';
import { readDimension } from './dimensions.js';
import { beijingDate } from '../../payment-dates.js';

// Bind the already verified host identity once. A change to that identity
// must never transfer this administrator role to another user on restart.
export function activateFulfillment(db, { userId, expectedName, dimensionFile }) {
  initializeAccess(db);
  initializeFiles(db);
  db.exec(`CREATE TABLE IF NOT EXISTS ff_installation (
    id INTEGER PRIMARY KEY CHECK(id=1), user_id TEXT NOT NULL REFERENCES users(id)
  )`);
  const account = userId && expectedName && db.prepare(`SELECT id FROM users
    WHERE id=? AND is_admin=1 AND active=1 AND (display_name=? OR username=?)`).get(userId, expectedName, expectedName);
  const existing = db.prepare('SELECT user_id FROM ff_installation WHERE id=1').get();
  if (!account || (existing && existing.user_id !== account.id)) return {};
  const syncSource = dimensionFile ? (slot, report) => readDimension(dimensionFile, slot, report) : null;
  if (!existing) {
    transaction(db, () => {
      db.prepare('INSERT INTO ff_installation(id,user_id) VALUES (1,?)').run(account.id);
      db.prepare('INSERT INTO ff_log(day,actor,action,detail) VALUES (?,?,?,?)')
        .run(beijingDate(), '系统初始化', '关联履约超级管理员', expectedName);
      db.prepare('UPDATE ff_settings SET revision=revision+1').run();
    });
    if (syncSource) for (const slot of SLOTS.filter(s => s.dimension)) {
      try { importInitialDimension(db, slot.id, syncSource(slot.id)); }
      catch {
        db.prepare('INSERT INTO ff_log(day,actor,action,detail) VALUES (?,?,?,?)')
          .run(beijingDate(), '系统初始化', '维度表读取失败，保留原版本', slot.label);
      }
    }
  }
  return { adminUserId: account.id, syncSource };
}

// A public deployment probe discloses no account, per-file or order details.
export function fulfillmentHealth(db, options) {
  let ready = false;
  if (options?.adminUserId) {
    try { ready = requireViewer(db, options.adminUserId, options.adminUserId).role === 'admin'; }
    catch { ready = false; }
  }
  const populated = new Set(db.prepare('SELECT slot FROM fulfillment_active').all().map(s => s.slot));
  const core = SLOTS.filter(s => s.dimension && !s.id.startsWith('reserve'));
  const matched = core.filter(s => populated.has(s.id)).length;
  return { app: 'dingdanlvyue', status: ready ? 'ok' : 'pending',
    release: process.env.RELEASE_SHA || 'local',
    dimensions: matched === core.length ? 'ready' : matched ? 'partial' : 'empty' };
}
