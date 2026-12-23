import { Router } from 'express';
import { audit, transaction } from '../../db.js';
import { fail } from '../../storage.js';
import { partsDuplicateGroups, SCENES, SLOTS } from '../shared/fulfillment.js';
import { buildFulfillment, viewFulfillment } from './fulfillment-engine.js';
import { createFileRouter, readFiles } from './fulfillment-files.js';
import { initializeAccess, fulfillmentAccounts, requireViewer, validateAssignment, saveAccess, newAccountHash } from './fulfillment-access.js';
import { fulfillmentExport, selectRows } from './fulfillment-export.js';

export const businessDay = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
const labels = { assign: '分配跟单人', keep: '保留人工指派', adopt: '采用表内分工', project: '确认项目', assess: '补计考核归属' };
const clean = value => typeof value === 'string' ? value.trim().slice(0, 160) : '';

function resolveDuplicates(db, { action, keys }, visible) {
  if (!Array.isArray(keys) || !keys.length || keys.length > 2000 || keys.some(k => typeof k !== 'string')) {
    throw fail(422, '请选择 1 至 2000 组配件记录');
  }
  const accept = action === 'acceptDuplicate';
  const groups = partsDuplicateGroups(visible);
  const targets = [...new Set(keys)].map(id => {
    const group = groups.get(id);
    if (!group || group.row.duplicateAccepted === accept) throw fail(409, '重复组或核对状态已变化，请刷新后重试。');
    return group;
  });
  const save = db.prepare(accept ? 'INSERT INTO ff_decisions(line_key,value) VALUES(?,?)'
    : 'DELETE FROM ff_decisions WHERE line_key=?');
  for (const { row } of targets) {
    if (accept) save.run(row.duplicateGroup, JSON.stringify({ duplicateAccepted: true }));
    else save.run(row.duplicateGroup);
  }
  const total = targets.reduce((n, g) => n + g.count, 0);
  const items = targets.map(({ row, count }) => [row.po, row.code || row.sku || row.name, count + ' 行'].join(' '));
  return targets.length + ' 组 / ' + total + ' 行 · ' + items.join('、');
}

function resolveRows(db, input, visible, users) {
  const { action, keys, ownerId } = input;
  if (!Object.hasOwn(labels, action) || !Array.isArray(keys) || !keys.length || keys.length > 2000) throw fail(422, '请选择要处理的记录');
  const byKey = new Map(visible.map(row => [row.key, row]));
  const targets = new Map(), grouped = new Set();
  for (const key of new Set(keys)) {
    const row = byKey.get(key);
    if (!row || row.ambiguous) throw fail(403, '无法处理选中的记录，请检查权限或核对原始单据');
    const ok = { assign: row.unassigned && ['stock','b2b'].includes(row.scene),
      keep: row.conflict, adopt: row.conflict, project: row.projectPending && row.scene === 'b2b',
      assess: row.assessmentPending && ['stock','electric'].includes(row.scene) };
    if (!ok[action]) throw fail(409, '分工或处理状态已变化，请刷新后重试。');
    targets.set(key, row);
    if (row.scene === 'b2b') grouped.add(row.poKey);
  }
  for (const row of visible) if (row.scene === 'b2b' && grouped.has(row.poKey)) targets.set(row.key, row);
  const get = db.prepare('SELECT value FROM ff_decisions WHERE line_key=?');
  const save = db.prepare('INSERT OR REPLACE INTO ff_decisions(line_key,value) VALUES(?,?)');
  const results = [];
  for (const row of targets.values()) {
    if (row.ambiguous) throw fail(409, '采购订单明细无法唯一定位，请先核对。');
    const value = JSON.parse(get.get(row.key)?.value || '{}');
    switch (action) {
      case 'assign':
        value.ownerId = validateAssignment(users, ownerId, row.scene).id;
        value.acceptedOwner = row.sourceOwner || '';
        break;
      case 'keep': value.acceptedOwner = row.sourceOwner || ''; break;
      case 'adopt':
        validateAssignment(users, row.sourceOwnerId, row.scene);
        delete value.ownerId;
        delete value.acceptedOwner;
        break;
      case 'assess':
        value.assessedId = validateAssignment(users, ownerId, row.scene).id;
        value.assessedDue = row.due;
        break;
      case 'project': {
        value.sourceProjectId = row.sourceProjectId || '';
        value.sourceProjectName = row.sourceProjectName || '';
        value.projectId = clean(input.projectId);
        value.projectName = clean(input.projectName);
        if (!value.projectId && !value.projectName) throw fail(422, '请先选择或填写归属项目');
        const candidates = visible.filter(r => r.scene === 'b2b' && !r.projectPending && r.projectName && r.projectName === value.projectName);
        const ids = [...new Set(candidates.map(r => r.projectId).filter(Boolean))];
        if (!value.projectId && ids.length > 1) throw fail(422, '项目重名，请填写项目编号');
        value.projectId ||= ids[0] || '';
        const same = value.projectId && visible.find(r => r.scene === 'b2b' && r.projectId === value.projectId && !r.projectPending && r.projectName);
        if (same && value.projectName && value.projectName !== same.projectName) throw fail(422, '项目编号与已知项目名称不一致');
        value.projectName ||= same?.projectName || '';
        break;
      }
    }
    save.run(row.key, JSON.stringify(value));
    const target = users.find(u => u.id === ownerId);
    const from = action === 'project' ? [row.sourceProjectId, row.sourceProjectName].filter(Boolean).join(' ')
      : action === 'assess' ? row.due : row.owner;
    const to = action === 'project' ? [value.projectId, value.projectName].filter(Boolean).join(' ')
      : action === 'keep' ? row.owner : action === 'adopt' ? row.sourceOwner : target.displayName || target.username;
    results.push({ po: row.po, line: row.line, from: from || '未指定', to });
  }
  return results;
}

export function createFulfillmentRouter(db, { adminUserId, today = businessDay, demo = false, syncSource = null, partsReminders } = {}) {
  initializeAccess(db);
  const router = Router();
  const getViewer = id => requireViewer(db, adminUserId, id);
  const accounts = () => fulfillmentAccounts(db, adminUserId);
  const settings = () => db.prepare('SELECT electric_id AS electricId,revision FROM ff_settings').get();
  const history = () => db.prepare('SELECT line_key AS key,day AS date,owner AS ownerId FROM ff_history ORDER BY day').all();
  const overrides = () => db.prepare('SELECT * FROM ff_decisions').all().map(v => ({ key: v.line_key, ...JSON.parse(v.value) }));
  const partsVersion = () => db.prepare("SELECT version FROM fulfillment_active WHERE slot='parts'").get()?.version || 0;
  function build(files = readFiles(db, true), version = partsVersion()) {
    return buildFulfillment({ files, partsVersion: version, users: accounts(), ...settings(), today: today(), history: history(), overrides: overrides() });
  }
  function checkRevision(req) {
    if (req.body.revision !== settings().revision) throw fail(409, '数据已更新，请刷新并重新确认。');
  }
  // Only current responsibility changes are dated here. Backfills do not alter live assignments.
  function changed(req, action, detail) {
    const latest = new Map(history().map(h => [h.key, h.ownerId]));
    const insert = db.prepare('INSERT OR REPLACE INTO ff_history(line_key,day,owner) VALUES (?,?,?)');
    for (const row of build()) {
      const owner = row.ownerId || '';
      if (row.ambiguous) continue;
      if (latest.get(row.key) !== owner) insert.run(row.key, today(), owner);
      latest.delete(row.key);
    }
    for (const [key, previous] of latest) if (previous) insert.run(key, today(), '');
    logChange(req, action, detail);
  }
  function logChange(req, action, detail) {
    db.prepare('UPDATE ff_settings SET revision=revision+1').run();
    db.prepare('INSERT INTO ff_log(day,actor,action,detail) VALUES (?,?,?,?)')
      .run(today(), req.viewer.displayName, action, detail);
    audit(db, { kind: 'operation', actor: req.user, action: '履约 · ' + action, outcome: 'success', details: { detail } });
  }
  function previewImpact(slot, records, viewer) {
    const files = readFiles(db, true);
    const { scenes } = SLOTS.find(s => s.id === slot);
    const relevant = rows => new Map(rows.filter(row => scenes.includes(row.scene) && viewer.scenes.includes(row.scene))
      .map(row => [slot === 'assignments' ? row.poKey : row.key, row]));
    const before = relevant(build(files));
    const counts = { added: 0, removed: 0, transferred: 0, unassigned: 0, conflicts: 0 };
    if (slot === 'parts' && records.some(r => r.isPartsOA)) {
      counts.parts = { documents: new Set(records.filter(r => r.isPartsOA).map(r => r.po)).size,
        done: 0, waiting: 0, check: 0, duplicate: 0, blankOwner: 0, unmatched: 0 };
    }
    // 新配件总表的预览没有生效版本，不能套用旧表的核对结果。
    const preview = build({ ...files, [slot]: records }, slot === 'parts' ? 0 : partsVersion());
    for (const [key, row] of relevant(preview)) {
      if (!before.has(key)) counts.added++;
      else if (row.ownerId && row.ownerId !== before.get(key).ownerId) counts.transferred++;
      if (row.unassigned) counts.unassigned++;
      if (row.conflict) counts.conflicts++;
      if (row.isPartsOA && counts.parts) {
        const stats = counts.parts;
        if (row.status === '已完成') stats.done++;
        if (row.status === '待安排') stats.waiting++;
        if (row.status === '待核对') stats.check++;
        if (row.duplicate) stats.duplicate++;
        if (!row.sourceOwner) stats.blankOwner++;
        else if (!row.sourceOwnerId) stats.unmatched++;
      }
      before.delete(key);
    }
    counts.removed = before.size;
    return counts;
  }
  router.use((req, _res, next) => { req.viewer = getViewer(req.user.id); next(); });
  router.use('/files', createFileRouter(db, { getViewer, previewImpact, syncSource, overrides, onChange: (req, versions, action) => {
    changed(req, action, versions.map(v => [SLOTS.find(s => s.id === v.slot).label, v.project?.projectId,
      v.project?.projectName, 'V' + v.versionId].filter(Boolean).join(' ')).join('、'));
  }}));
  router.get('/dashboard', (req, res) => {
    const viewer = req.viewer;
    const users = viewer.role === 'staff' ? [] : accounts().filter(u => u.role === 'staff' && u.scenes.some(s => viewer.scenes.includes(s)))
      .map(({id,displayName,username,role,scenes}) => ({id,displayName,username,role,scenes:scenes.filter(s => viewer.scenes.includes(s))}));
    const { revision, electricId } = settings();
    res.json({ ...viewFulfillment(build(), viewer, today()), viewer, today: today(), demo, revision, users,
      partsVersion: viewer.role !== 'staff' && viewer.scenes.includes('parts') ? partsVersion() : undefined,
      electricId: viewer.role !== 'staff' && viewer.scenes.includes('electric') ? electricId : undefined });
  });
  router.get('/export', async (req, res) => {
    if (!req.viewer.grants.export) throw fail(403, '未获得履约数据导出权限');
    const rows = selectRows(viewFulfillment(build(), req.viewer, today()).rows, req.query);
    const revision = settings().revision;
    const output = await fulfillmentExport(rows);
    if (!getViewer(req.user.id).grants.export || revision !== settings().revision) throw fail(409, '数据或权限已更新，请重新导出');
    const scope = Object.hasOwn(SCENES, req.query.scene) ? SCENES[req.query.scene] : '履约订单';
    audit(db, {actor:req.user,kind:'operation',action:'履约 · 导出明细',target:scope,outcome:'success',details:{rows:rows.length}});
    res.attachment(scope + '明细_' + today() + '_V1.xlsx').type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(Buffer.from(output));
  });
  router.post('/resolve', (req, res) => {
    if (req.viewer.role === 'staff') throw fail(403, '仅对应场景负责人可处理');
    transaction(db, () => {
      checkRevision(req);
      const visible = viewFulfillment(build(), req.viewer, today()).rows;
      if (req.body.action === 'acceptDuplicate' || req.body.action === 'restoreDuplicate') {
        if (!req.viewer.scenes.includes('parts')) throw fail(403, '仅配件需求负责人可核对重复组');
        const detail = resolveDuplicates(db, req.body, visible);
        logChange(req, req.body.action === 'acceptDuplicate' ? '配件重复标为正常' : '恢复配件疑似重复',
          'V' + partsVersion() + ' · ' + detail);
        return;
      }
      const results = resolveRows(db, req.body, visible, accounts());
      changed(req, labels[req.body.action], results.map(r => [r.po,r.line,r.from,'→',r.to].filter(Boolean).join(' ')).join('、'));
    });
    res.json({ ok: true });
  });
  router.use('/admin', (req, _res, next) => {
    if (req.viewer.role !== 'admin') throw fail(403, '仅履约超级管理员可以操作此功能');
    next();
  });
  router.get('/admin/parts-reminders', (_req, res) => res.json(partsReminders.preview()));
  router.post('/admin/parts-reminders', async (req, res) => {
    await partsReminders.update(req.viewer, req.body);
    res.json(partsReminders.preview());
  });
  router.get('/admin', (_req, res) => {
    const users = fulfillmentAccounts(db, adminUserId, true);
    const logs = db.prepare('SELECT * FROM ff_log ORDER BY seq DESC LIMIT 120').all();
    res.json({ users, ...settings(), logs });
  });
  router.post('/admin/accounts', async (req, res) => {
    checkRevision(req);
    const passwordHash = await newAccountHash(req.body);
    transaction(db, () => {
      checkRevision(req);
      if (getViewer(req.user.id).role !== 'admin' || !db.prepare('SELECT 1 FROM sessions WHERE token_hash=? AND expires_at>?').get(req.session.tokenHash, new Date().toISOString())) throw fail(403, '请重新登录');
      const id = saveAccess(db, adminUserId, req.body, passwordHash);
      const name = db.prepare('SELECT display_name FROM users WHERE id=?').get(id).display_name;
      const fixed = settings().electricId;
      if (fixed === id && !(req.body.enabled && req.body.role === 'staff' && req.body.scenes.includes('electric'))) {
        db.prepare("UPDATE ff_settings SET electric_id=''").run();
      }
      changed(req, !req.body.enabled ? '撤销履约授权' : passwordHash ? '新增履约账号' : '配置履约权限', name);
    });
    res.json({ ok: true });
  });
  router.post('/admin/electric', (req, res) => {
    transaction(db, () => {
      checkRevision(req);
      const person = validateAssignment(accounts(), req.body.id, 'electric');
      db.prepare('UPDATE ff_settings SET electric_id=?').run(person.id);
      changed(req, '电控在办订单交接', person.displayName);
    });
    res.json({ ok: true });
  });
  return router;
}
