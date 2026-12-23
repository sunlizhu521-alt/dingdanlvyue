import { createHash, randomUUID } from 'node:crypto';
import { Router } from 'express';
import multer from 'multer';
import { MAX_UPLOAD_BYTES } from '../../../shared/constants.js';
import { FILE_ACTIONS, PARTS_HISTORY_LIMIT, SLOTS, canManageFile, supportsFileAction } from '../shared/fulfillment.js';
import { transaction, audit } from '../../db.js';
import { fail } from '../../storage.js';
import { beijingDate } from '../../payment-dates.js';
import { parseUpload } from './fulfillment-parse.js';
import { progressProjectKey } from './fulfillment-engine.js';
import { initializeProjects, projectFiles, readProjects, planProject, saveProject,
  projectHistory, changeProjectVersion } from './fulfillment-project-files.js';

// Deliberately isolated from financial file slots, drafts and version pointers.
export function initializeFiles(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS fulfillment_versions (
      id INTEGER PRIMARY KEY, slot TEXT NOT NULL, source TEXT NOT NULL, filename TEXT NOT NULL,
      content BLOB, rows_json TEXT NOT NULL, count INTEGER NOT NULL, author TEXT NOT NULL, day TEXT NOT NULL,
      uploaded_at TEXT
    );
    CREATE INDEX IF NOT EXISTS fulfillment_by_slot ON fulfillment_versions(slot, id);
    CREATE TABLE IF NOT EXISTS fulfillment_active (
      slot TEXT PRIMARY KEY, version INTEGER NOT NULL REFERENCES fulfillment_versions(id), revision INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS fulfillment_drafts (
      token TEXT PRIMARY KEY, user_id TEXT NOT NULL, slot TEXT NOT NULL, revision INTEGER NOT NULL,
      source TEXT NOT NULL, filename TEXT NOT NULL, content BLOB, rows_json TEXT NOT NULL, expires INTEGER NOT NULL,
      UNIQUE(user_id,slot,source)
    );
  `);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('fulfillment_versions') WHERE name='uploaded_at'").get()) {
    db.exec('ALTER TABLE fulfillment_versions ADD COLUMN uploaded_at TEXT');
  }
  initializeProjects(db);
}

export function readFiles(db, dashboard = false) {
  const result = {};
  const active = db.prepare('SELECT slot,version FROM fulfillment_active').all();
  const read = db.prepare('SELECT rows_json FROM fulfillment_versions WHERE id=?');
  const dimensions = new Set(SLOTS.filter(s => s.dimension).map(s => s.id));
  const hasOrders = active.some(v => v.slot === 'orders' || v.slot === 'parts');
  for (const {slot, version} of active) {
    if (dashboard && dimensions.has(slot)) {
      if (!hasOrders || !['category', 'buyers', 'domestic', 'lingxing'].includes(slot)) continue;
      // Read the small lookup projection only. Keep full source columns in version history.
      result[slot] = db.prepare(`SELECT value->>'$.code' code, value->>'$.sku' sku,
        value->>'$.brand' brand, value->>'$.supplier' supplier, value->>'$.buyer' buyer
        FROM json_each((SELECT rows_json FROM fulfillment_versions WHERE id=?))`).all(version);
    } else result[slot] = JSON.parse(read.get(version).rows_json);
  }
  readProjects(db, result);
  return result;
}

function activate(db, slot, version) {
  db.prepare(`INSERT INTO fulfillment_active(slot,version,revision) VALUES (?,?,1)
    ON CONFLICT(slot) DO UPDATE SET version=excluded.version, revision=revision+1`).run(slot, version);
}
function save(db, { slot, source, filename, content, rows_json, count }, author, day, plan) {
  const stamp = slot === 'parts' && source === '上传'
    ? new Date().toLocaleString('sv-SE', { timeZone:'Asia/Shanghai', hour12:false }) : null;
  const version = db.prepare(`INSERT INTO fulfillment_versions
    (slot,source,filename,content,rows_json,count,author,day,uploaded_at) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(slot, source, filename, content, rows_json, count ?? JSON.parse(rows_json).length, author,
      stamp ? stamp.slice(0,10) : day, stamp).lastInsertRowid;
  if (plan) saveProject(db, plan, version);
  else activate(db, slot, version);
  return version;
}
export function seedFiles(db, files, today = beijingDate()) {
  initializeFiles(db);
  for (const { id, label } of SLOTS) {
    if (!files[id]?.length || db.prepare('SELECT 1 FROM fulfillment_active WHERE slot=?').get(id)) continue;
    save(db, { slot: id, source: '模拟', filename: label + '（示例）', content: null, rows_json: JSON.stringify(files[id]) }, '模拟数据', today);
  }
}

// Only populate previously empty dimension slots at first installation.
export function importInitialDimension(db, slot, rows) {
  const entry = SLOTS.find(item => item.id === slot && item.dimension);
  if (!entry || !Array.isArray(rows) || !rows.length || current(db, slot).id ||
      rows.some(r => !r || !Object.values(r).some(v => String(v ?? '').trim()))) return false;
  const day = beijingDate();
  return transaction(db, () => {
    if (current(db, slot).id) return false;
    const version = save(db, { slot, source: '同步', filename: entry.label + '（采购跟单进度）',
      content: null, rows_json: JSON.stringify(rows), count: rows.length }, '系统初始化', day);
    db.prepare('UPDATE ff_settings SET revision=revision+1').run();
    db.prepare('INSERT INTO ff_log(day,actor,action,detail) VALUES (?,?,?,?)')
      .run(day, '系统初始化', '首次同步维度表', entry.label + ' V' + version + ' · ' + rows.length + ' 行');
    return true;
  });
}

const versionSummary = 'v.id, v.day, v.filename, v.author, v.count, v.source, (v.content IS NOT NULL) AS original';
// Count successful uploads in insertion order. A restore changes only the active pointer.
function partsHistory(db) {
  return db.prepare(`SELECT ${versionSummary}, v.uploaded_at AS uploadedAt FROM fulfillment_versions v
    WHERE v.slot='parts' AND v.source='上传' ORDER BY v.id DESC LIMIT ?`).all(PARTS_HISTORY_LIMIT);
}
function expiringParts(db) {
  return db.prepare(`SELECT id, filename FROM fulfillment_versions WHERE slot='parts' AND source='上传'
    ORDER BY id DESC LIMIT -1 OFFSET ?`).all(PARTS_HISTORY_LIMIT - 1);
}
function checkExpiry(db, confirmed = []) {
  const ids = expiringParts(db).map(v => v.id);
  if (!Array.isArray(confirmed) || confirmed.length !== ids.length || ids.some((id, i) => confirmed[i] !== id)) {
    throw fail(409, '请重新预览并核对将移除的配件总表版本');
  }
  return ids;
}
const permitted = (user, slot, action) => canManageFile(user, slot) &&
  (user.role === 'admin' || user.grants?.[action]?.includes(slot.id)) && supportsFileAction(slot, action);
function check(viewer, slotId, action) {
  const slot = SLOTS.find(s => s.id === slotId);
  if (!slot || !permitted(viewer, slot, action)) throw fail(403, '缺少文件操作权限或完整业务范围');
  return slot;
}
function current(db, slot) {
  const stamp = slot === 'parts' ? ', v.uploaded_at AS uploadedAt' : '';
  return db.prepare(`SELECT a.revision, ${versionSummary}${stamp} FROM fulfillment_active a
    JOIN fulfillment_versions v ON a.version=v.id WHERE a.slot=?`).get(slot) || { revision: 0, count: 0 };
}
function log(db, req, action, slot, version) {
  audit(db, { actor: req.viewer, kind: 'operation', action, target: slot, outcome: 'success',
    details: { version }, status: 200, path: req.originalUrl.split('?')[0], method: req.method, ip: req.ip });
}
function stage(db, user, slot, rows, source, filename, content = null, plan) {
  const token = randomUUID();
  const previous = plan?.previous || current(db, slot);
  // Give each project's preview its own draft, even in two tabs of the same account.
  const draftSource = plan ? '上传:' + progressProjectKey(plan.project) : source;
  const payload = plan ? { project:plan.project, fileId:plan.fileId, replacing:plan.replacing, rows } : rows;
  db.prepare('DELETE FROM fulfillment_drafts WHERE expires <= ?').run(Date.now());
  db.prepare(`INSERT OR REPLACE INTO fulfillment_drafts
    (token,user_id,slot,revision,source,filename,content,rows_json,expires) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(token, user.id, slot, previous.revision, draftSource, filename, content, JSON.stringify(payload), Date.now() + 30 * 60 * 1000);
  return { token, slot, filename, previous, count: rows.length };
}

// Show coverage even if new rows make the total increase while old orders disappear.
function compareCoverage(db, previous, rows) {
  const old = previous.id ? JSON.parse(db.prepare('SELECT rows_json FROM fulfillment_versions WHERE id=?').get(previous.id).rows_json) : [];
  const dates = data => {
    let first = '', last = '';
    for (const r of data) {
      const day = r.date || r.due || r.expected;
      if (!day) continue;
      if (!first || day < first) first = day;
      if (day > last) last = day;
    }
    return first === last ? first : first + ' 至 ' + last;
  };
  const documents = data => new Set(data.filter(r => !r.borrow).map(r => r.doc || r.po).filter(Boolean));
  const next = documents(rows);
  const missing = [...documents(old)].filter(id => !next.has(id));
  return { previousDates: dates(old), dates: dates(rows), missing: missing.slice(0, 20), missingCount: missing.length };
}

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 0 } }).single('file');
const projectUpload = multer({ storage: multer.memoryStorage(), limits: {
  fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 4, fieldSize: 1024,
} }).single('file');

export function createFileRouter(db, { onChange, getViewer, syncSource, previewImpact, overrides = () => [] } = {}) {
  initializeFiles(db);
  const router = Router();
  const refresh = req => { req.viewer = getViewer(req.viewer.id); };
  router.get('/', (req, res) => {
    const slots = SLOTS.flatMap(slot => {
      const actions = Object.keys(FILE_ACTIONS).filter(a => permitted(req.viewer, slot, a));
      if (!actions.length) return [];
      const item = { ...slot, actions, current: current(db, slot.id) };
      if (slot.id === 'b2b') item.projects = projectFiles(db);
      if (slot.id === 'parts' && (actions.includes('download') || actions.includes('restore'))) {
        item.versions = partsHistory(db);
      }
      return [item];
    });
    res.json({ slots, syncAvailable: Boolean(syncSource) });
  });

  router.post('/:slot/preview', (req, res, next) => {
    check(req.viewer, req.params.slot, 'upload');
    (req.params.slot === 'b2b' ? projectUpload : upload)(req, res, next);
  }, async (req, res) => {
    if (!req.file) throw fail(422, '请先选择一个 Excel 文件');
    const { slot } = req.params;
    const original = req.file.originalname;
    const decoded = Buffer.from(original, 'latin1').toString('utf8');
    const filename = (decoded.includes('�') ? original : decoded).replace(/[\\/\x00-\x1f]/g, '_');
    if (!/\.xlsx?$/i.test(filename) || filename.length > 250) throw fail(422, '请上传文件名不超过 250 字的 .xls 或 .xlsx 文件');
    const { rows, ...details } = await parseUpload(slot, req.file.buffer);
    refresh(req);
    const definition = check(req.viewer, slot, 'upload');
    const { dimension } = definition;
    if (slot === 'parts') {
      const showNames = ['download','restore'].some(action => permitted(req.viewer, definition, action));
      details.expiring = expiringParts(db).map(v => showNames ? v : { id:v.id });
    }
    const plan = slot === 'b2b' ? planProject(db, rows, req.body, overrides()) : null;
    const impact = dimension || plan ? null : previewImpact?.(slot, rows, req.viewer);
    const draft = stage(db, req.viewer, slot, rows, '上传', filename, req.file.buffer, plan);
    const coverage = dimension ? {} : compareCoverage(db, draft.previous, rows);
    res.json({ ...draft, ...details, ...coverage, ...plan, impact });
  });

  router.post('/sync', async (req, res) => {
    const slots = SLOTS.filter(s => permitted(req.viewer, s, 'sync'));
    if (!slots.length) throw fail(403, '缺少维度表同步权限或完整数据范围');
    if (!syncSource) throw fail(503, '尚未接入采购跟单进度系统的维度表明细');
    const items = [];
    for (const slot of slots) {
      const id = slot.id;
      const report = {};
      let rows;
      try { rows = await syncSource(id, report); }
      catch (err) {
        const known = ['维度表内容无法解析','维度表含无效记录','维度表含空白或无效记录'];
        const reason = known.includes(err?.message) ? err.message : '读取失败';
        items.push({ slot: id, status: reason + '，保留原版本' });
        continue;
      }
      refresh(req);
      check(req.viewer, id, 'sync');
      if (!Array.isArray(rows) || !rows.length ||
          rows.some(r => !r || typeof r !== 'object' || Array.isArray(r) || !Object.values(r).some(v => String(v ?? '').trim()))) {
        items.push({ slot: id, status: (report.status || '来源无有效数据') + '，保留原版本' });
        continue;
      }
      const previous = current(db, id);
      const previousRows = previous.id ? db.prepare('SELECT value FROM json_each((SELECT rows_json FROM fulfillment_versions WHERE id=?))').iterate(previous.id) : [];
      const diff = dimensionDiff(previousRows, rows);
      if (!diff.added && !diff.removed) {
        items.push({ slot: id, status: '内容相同，已跳过', bytes:report.bytes });
        continue;
      }
      const conflict = previous.source === '上传';
      items.push({ ...stage(db, req.viewer, id, rows, '同步', slot.label + '（采购跟单进度）'),
        conflict, diff, bytes:report.bytes, status: conflict ? '与手动上传版本不同' : '待同步' });
    }
    refresh(req);
    for (const item of items) check(req.viewer, item.slot, 'sync');
    res.json({ items });
  });

  function commit(req, tokens, singleSlot) {
    if (!Array.isArray(tokens) || !tokens.length || tokens.length > SLOTS.length || tokens.some(t => typeof t !== 'string')) {
      throw fail(400, '请重新预览后确认');
    }
    return transaction(db, () => {
      refresh(req);
      const changed = [];
      let action = singleSlot ? '全量替换文件' : '同步维度表';
      for (const token of tokens) {
        const draft = db.prepare('SELECT * FROM fulfillment_drafts WHERE token=? AND user_id=? AND expires>?')
          .get(token, req.viewer.id, Date.now());
        const projectDraft = singleSlot === 'b2b' && draft?.source.startsWith('上传:');
        if (!draft || (singleSlot ? draft.slot !== singleSlot || (!projectDraft && draft.source !== '上传') : draft.source !== '同步')) {
          throw fail(409, '预览已失效，请重新预览');
        }
        check(req.viewer, draft.slot, singleSlot ? 'upload' : 'sync');
        let plan;
        if (draft.slot === 'b2b') {
          if (!projectDraft) throw fail(409, '请按项目重新预览进度表');
          const { project, fileId, replacing, rows } = JSON.parse(draft.rows_json);
          plan = planProject(db, rows, replacing ? { fileId, revision:draft.revision } : project, overrides());
          if (plan.previous.revision !== draft.revision || plan.fileId !== fileId ||
              progressProjectKey(plan.project) !== progressProjectKey(project)) throw fail(409, '项目已变化，请重新预览');
          draft.rows_json = JSON.stringify(rows);
          draft.source = '上传';
          action = replacing ? '替换项目文件' : '新增项目文件';
        } else if (current(db, draft.slot).revision !== draft.revision) throw fail(409, '文件版本已变化，请重新预览');
        const expired = draft.slot === 'parts' ? checkExpiry(db, req.body?.expireIds) : [];
        const versionId = save(db, draft, req.viewer.username, beijingDate(), plan);
        // Switch the active pointer first. A failed refresh or audit rolls back the whole upload.
        if (expired.length) {
          const remove = db.prepare("DELETE FROM fulfillment_versions WHERE slot='parts' AND source='上传' AND id=?");
          for (const id of expired) {
            remove.run(id);
            log(db, req, '移除超出保留次数的配件总表', 'parts', id);
          }
        }
        const item = { slot: draft.slot, versionId };
        if (plan) Object.assign(item, { fileId: plan.fileId || versionId, project:plan.project });
        changed.push(item);
        db.prepare('DELETE FROM fulfillment_drafts WHERE token=?').run(token);
        log(db, req, plan ? action : singleSlot ? '履约文件全量更新' : '履约维度表同步', draft.slot, versionId);
      }
      onChange(req, changed, action);
      return changed;
    });
  }
  router.post('/sync/apply', (req, res) => res.json({ changed: commit(req, req.body?.tokens) }));
  router.post('/:slot/apply', (req, res) => res.json(commit(req, [req.body?.token], req.params.slot)[0]));

  router.get('/:slot/history', (req, res) => {
    const slot = SLOTS.find(s => s.id === req.params.slot);
    if (!slot || !['restore', 'download'].some(a => permitted(req.viewer, slot, a))) throw fail(403, '无权查看该文件的历史版本');
    if (slot.id === 'parts') return res.json({ versions: partsHistory(db), current: current(db, slot.id) });
    if (slot.id === 'b2b' && req.query.fileId !== undefined) {
      return res.json(projectHistory(db, Number(req.query.fileId), versionSummary));
    }
    const versions = db.prepare(`SELECT ${versionSummary} FROM fulfillment_versions v WHERE slot=?
      AND NOT EXISTS(SELECT 1 FROM ff_project_versions p WHERE p.version=v.id) ORDER BY v.id DESC`).all(slot.id);
    res.json({ versions, current: current(db, slot.id) });
  });
  for (const action of ['delete', 'restore']) {
    router.post('/b2b/' + action, (req, res) => {
      const remove = action === 'delete';
      const current = transaction(db, () => {
        refresh(req);
        check(req.viewer, 'b2b', action);
        const item = changeProjectVersion(db, req.body || {}, remove);
        const label = remove ? '删除项目文件' : '恢复项目文件';
        log(db, req, label, 'b2b', item.versionId);
        onChange(req, [item], label);
        return projectFiles(db).find(p => p.fileId === item.fileId).current;
      });
      res.json({ current });
    });
  }
  router.post('/:slot/restore', (req, res) => {
    const { slot } = req.params;
    const { versionId, revision } = req.body || {};
    transaction(db, () => {
      refresh(req);
      check(req.viewer, slot, 'restore');
      if (slot === 'b2b') throw fail(409, '请从项目文件历史中恢复');
      if (current(db, slot).revision !== revision) throw fail(409, '版本已变化，请刷新后重试');
      if (!Number.isSafeInteger(versionId) || (slot === 'parts' ? !partsHistory(db).some(v => v.id === versionId)
        : !db.prepare('SELECT 1 FROM fulfillment_versions WHERE id=? AND slot=?').get(versionId, slot))) {
        throw fail(404, '该版本不存在');
      }
      activate(db, slot, versionId);
      log(db, req, '履约文件版本恢复', slot, versionId);
      onChange(req, [{ slot, versionId }], '恢复文件版本');
    });
    res.json({ current: current(db, slot) });
  });
  router.get('/:slot/:version/download', (req, res) => {
    const { slot, version } = req.params;
    check(req.viewer, slot, 'download');
    if (slot === 'parts' && !partsHistory(db).some(v => v.id === Number(version)) && current(db, slot).id !== Number(version)) {
      throw fail(404, '该配件总表版本不在保留范围内');
    }
    const row = db.prepare('SELECT id,filename,content FROM fulfillment_versions WHERE id=? AND slot=?').get(version, slot);
    if (!row?.content) throw fail(404, '未保存该版本的原始文件');
    log(db, req, '下载履约原始文件', slot, row.id);
    res.attachment(row.filename).send(Buffer.from(row.content));
  });
  return router;
}

// A reordered dimension file has identical content. Keep duplicate row counts.
function dimensionDiff(previous, next) {
  const key = row => createHash('sha256').update(JSON.stringify(Object.entries(row)
    .filter(([k, v]) => !['sourceSheet', 'sourceRow'].includes(k) && v !== '' && v != null)
    .sort(([a], [b]) => a.localeCompare(b)))).digest('base64');
  const counts = new Map();
  let previousCount = 0;
  for (const {value} of previous) {
    const k = key(JSON.parse(value));
    counts.set(k, (counts.get(k) || 0) + 1);
    previousCount++;
  }
  let added = 0;
  for (const row of next) {
    const k = key(row);
    if (counts.get(k)) counts.set(k, counts.get(k) - 1);
    else added++;
  }
  return { added, removed: previousCount - next.length + added };
}
