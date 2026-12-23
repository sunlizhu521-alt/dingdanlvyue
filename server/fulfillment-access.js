import { randomUUID } from 'node:crypto';
import { hashPassword } from '../../auth.js';
import { fail } from '../../storage.js';
import { canManageFile, FILE_ACTIONS, SCENES, SLOTS, supportsFileAction } from '../shared/fulfillment.js';

export function initializeAccess(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ff_access (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK(role IN ('manager','staff')),
      enabled INTEGER NOT NULL, dedicated INTEGER NOT NULL DEFAULT 0,
      scenes TEXT NOT NULL, grants TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ff_settings (
      id INTEGER PRIMARY KEY CHECK(id=1), electric_id TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL DEFAULT 0
    );
    INSERT OR IGNORE INTO ff_settings(id) VALUES(1);
    CREATE TABLE IF NOT EXISTS ff_decisions (line_key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS ff_history (
      line_key TEXT NOT NULL, day TEXT NOT NULL, owner TEXT NOT NULL,
      PRIMARY KEY(line_key,day)
    );
    CREATE TABLE IF NOT EXISTS ff_log (
      seq INTEGER PRIMARY KEY, day TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL
    );
  `);
}

const columns = `SELECT u.id,u.username,u.display_name AS displayName,u.active,
  a.enabled,a.dedicated,a.role,a.scenes,a.grants FROM users u LEFT JOIN ff_access a ON a.user_id=u.id`;

// Only the verified primary key is trusted. A matching name or funds administrator flag is insufficient.
export function fulfillmentAccounts(db, adminId, includeUnlinked = false) {
  return db.prepare(columns + ' ORDER BY u.display_name,u.username').all().flatMap(row => {
    const admin = !!adminId && row.id === adminId;
    const enabled = !!row.active && (admin || !!row.enabled);
    if (!includeUnlinked && !enabled) return [];
    const scenes = admin ? Object.keys(SCENES) : JSON.parse(row.scenes || '[]');
    const grants = admin ? {
      export: true,
      ...Object.fromEntries(Object.keys(FILE_ACTIONS).map(key => [key, SLOTS.filter(s => supportsFileAction(s, key)).map(s => s.id)])),
    } : JSON.parse(row.grants || '{}');
    return [{ ...row, enabled, active: !!row.active, dedicated: !!row.dedicated, role: admin ? 'admin' : row.role, scenes, grants }];
  });
}

export function requireViewer(db, adminId, userId) {
  const person = fulfillmentAccounts(db, adminId).find(person => person.id === userId);
  if (!person) throw fail(403, '该账号尚未开通履约权限，请联系履约系统管理员。');
  return person;
}

export function validateAssignment(users, id, scene) {
  const assigned = users.find(u => u.id === id && u.role === 'staff' && u.scenes.includes(scene));
  if (!assigned) throw fail(422, '请选择当前场景内有效的跟单人员');
  return assigned;
}

function checkedList(input, allowed) {
  if (!Array.isArray(input) || input.some(item => !allowed.includes(item))) throw fail(422, '授权范围无效，请核对场景与文件类型。');
  return [...new Set(input)];
}

export function saveAccess(db, adminId, data, passwordHash) {
  const { role, enabled, grants } = data;
  if (!['staff', 'manager'].includes(role) || typeof enabled !== 'boolean' || !grants) throw fail(422, '请核对账号角色和授权状态');
  const scenes = checkedList(data.scenes, Object.keys(SCENES));
  if (enabled && !scenes.length) throw fail(422, '请选择至少一个业务场景');
  const validated = { export: grants.export === true };
  for (const key of Object.keys(FILE_ACTIONS)) {
    const allowed = SLOTS.filter(s => supportsFileAction(s, key) && canManageFile({ role, scenes }, s));
    validated[key] = checkedList(grants[key] ?? [], allowed.map(s => s.id));
  }
  let userId = data.id;
  if (passwordHash) {
    const username = String(data.username || '').trim().toLowerCase();
    const name = String(data.displayName || '').trim();
    if (!/^[\p{L}\p{N}_.@-]{2,64}$/u.test(username) || !name || name.length > 100) throw fail(422, '请填写姓名和有效账号（2 至 64 个字符）');
    if (db.prepare('SELECT 1 FROM users WHERE username=?').get(username)) throw fail(409, '登录账号已存在，请直接关联原账号。');
    const now = new Date().toISOString();
    userId = randomUUID();
    db.prepare(`INSERT INTO users(id,username,display_name,password_hash,must_change_password,created_at,updated_at)
      VALUES (?,?,?,?,1,?,?)`).run(userId, username, name, passwordHash, now, now);
  }
  if (!userId || userId === adminId || !db.prepare('SELECT 1 FROM users WHERE id=? AND active=1').get(userId)) {
    throw fail(422, '此账号不可配置履约权限');
  }
  db.prepare(`INSERT INTO ff_access(user_id,role,enabled,dedicated,scenes,grants) VALUES(?,?,?,?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET role=excluded.role,enabled=excluded.enabled,scenes=excluded.scenes,grants=excluded.grants`)
    .run(userId, role, +enabled, passwordHash ? 1 : 0, JSON.stringify(scenes), JSON.stringify(validated));
  return userId;
}

export async function newAccountHash(data) {
  if (data.id) return null;
  return hashPassword(data.password);
}
