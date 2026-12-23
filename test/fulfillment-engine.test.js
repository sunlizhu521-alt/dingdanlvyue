import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFulfillment, progressProjectKey, resolveProgressProject, viewFulfillment } from '../server/fulfillment-engine.js';

const today = '2026-12-22';
const scenes = ['stock', 'electric', 'b2b', 'parts'];
const manager = { id: 'M', role: 'manager', scenes };
const users = ['甲', '乙', '丙'].map((displayName, index) =>
  ({ id: String(index + 1), username: 'u' + (index + 1), displayName, role: 'staff', scenes }));
const [a, b, c] = users;
const order = (extra = {}) => ({ po: 'PO1', line: '1', code: 'A', supplier: '供方', qty: 100,
  unit: '件', due: today, department: '常规备货', ...extra });
const event = (qty, extra = {}) => ({ po: 'PO1', line: '1', code: 'A', doc: 'D1', qty, date: today, ...extra });
const progress = (extra = {}) => ({ po: 'PO1', line: '1', code: 'A', owner: '甲', ...extra });
const build = (input = {}, options = {}) => buildFulfillment({ files: {
  orders: [order()], stock: [progress()], receipts: [], inbound: [], ...input
}, today, users, ...options });
const view = (rows, viewer = manager, day = today) => viewFulfillment(rows, viewer, day);
const tasks = rows => view(rows).tasks.map(t => [t.type, t.qty]);

test('同一明细可同时催收料与入库，发货与借调不抵扣，两项独立关闭', () => {
  const stock = [progress({ shipped: 100 }), progress({ borrow: true, qty: 20, note: '调拨' })];
  const source = { stock, receipts: [event(80)], inbound: [event(60)] };
  const rows = build(source);
  assert.deepEqual(tasks(rows), [['待收料', 20], ['已收待入库', 20]]);
  assert.equal(rows[0].borrowed, 20);
  assert.equal(rows[0].shipped, 100);
  assert.deepEqual(tasks(build({ ...source, inbound: [event(80)] })), [['待收料', 20]]);
  const more = { ...source, receipts: [event(80), event(20, { doc: 'D2' })] };
  assert.deepEqual(tasks(build(more)), [['已收待入库', 40]]);
  assert.deepEqual(tasks(build({ ...more, inbound: [event(100)] })), []);
});

test('同单同料分录按稳定行号追溯分批和经收料入库，重排行序不串人，三种考核可复算', () => {
  const orders = [order({ qty: 60 }), order({ line: '2', qty: 40 })];
  const source = { orders, stock: [progress(), progress({ line: '2', owner: 'u1' })],
    receipts: [event(30, { docLine: '1' }), event(30, { docLine: '2' }), event(30, { line: '2', docLine: '3' })],
    inbound: [event(50, { po: '', line: '', receipt: 'D1', receiptLine: '2' }), event(20, { line: '2', doc: 'D2' })] };
  const rows = build(source);
  const reversed = build({ ...source, orders: [...orders].reverse() });
  assert.deepEqual(rows, reversed.reverse());
  const kpi = view(rows, a).metrics.stock;
  const counts = x => [x.total, x.received, x.stored];
  assert.deepEqual([counts(kpi.lines), counts(kpi.orders), counts(kpi.quantities[0])], [[2, 1, 0], [1, 0, 0], [100, 90, 70]]);
  const mixed = build({ ...source, stock: [progress(), progress({ line: '2', owner: '乙', note: '仅乙可见' })] });
  assert.deepEqual(view(mixed, a).rows.map(r => r.line), ['1']);
  assert.doesNotMatch(JSON.stringify(view(mixed, a)), /仅乙可见/);
  assert.equal(view(mixed, a).metrics.stock.orders.total, 0);
  assert.equal(view(mixed, b).metrics.stock.orders.total, 0);
  assert.equal(view(mixed).metrics.stock.orders.total, 1);
});

test('收料重复、单位冲突、空值、零值、归属不明不冒充已交，缺文件的分母单独排除', () => {
  for (const receipts of [[event(null)], [event(-1)], [event(30), event(30)], [event(20, { unit: '套' })],
    [event(12, { date: '2026-02-30' })], [event(10, { date: '2026-12-23' })], undefined]) {
    const rows = build({ receipts });
    assert.equal(rows[0].received, null);
    assert.equal(rows[0].toReceive, null);
    assert.equal(view(rows).metrics.stock.lines.receivedTotal, 0);
    assert.equal(view(rows).metrics.stock.lines.storedTotal, 1);
    assert.ok(rows[0].issue);
  }
  assert.equal(build({ receipts: [event(0)] })[0].received, 0);
  for (const qty of [0, null]) assert.equal(view(build({ orders: [order({ qty })] })).metrics.stock.lines.total, 0);
  const ambiguous = build({ orders: [order(), order({ line: '2' })], receipts: [event(33, { line: '' })],
    stock: [progress({ line: '' }), progress({ borrow: true, po: 'PO2', qty: 5 })] });
  assert.ok(ambiguous.every(r => r.unassigned && r.received === null));
  assert.equal(view(ambiguous, a).rows.length, 0);
  assert.equal(view(ambiguous).issues.length, 3);
  assert.equal(view(ambiguous, { ...manager, scenes: ['stock'] }).issues.length, 2);
});

test('按行漏报、人工指派和冲突不开放同单其他行，停用授权立即生效', () => {
  const orders = [order({ buyer: '乙' }), order({ line: '2' })];
  const initial = build({ orders });
  assert.ok(initial[1].unassigned);
  assert.equal(view(initial, b).rows.length, 0);
  const m = { key: initial[1].key, ownerId: c.id, acceptedOwner: '' };
  const source = { orders, stock: [progress(), progress({ line: '2', owner: '乙', production: '完工' })] };
  const assigned = build(source, { overrides: [m] });
  assert.ok(assigned[1].conflict);
  assert.equal(assigned[1].sourceOwnerId, b.id);
  assert.equal(view(assigned, c).rows[0].production, '完工');
  assert.equal(view(assigned, b).rows.length, 0);
  assert.equal(build(source, { overrides: [{ ...m, acceptedOwner: '乙' }] })[1].conflict, false);
  assert.ok(build(source, { overrides: [m], users: [a, b] })[1].unassigned);
  assert.ok(build(source, { users: [a, { ...b, scenes: ['parts'] }] })[1].unassigned);
  assert.ok(build(source, { users: [a, b, { ...c, displayName: '乙' }] })[1].unassigned);
  assert.equal(view(assigned, { ...manager, scenes: ['electric'] }).rows.length, 0);
  assert.equal(view(assigned, { ...a, scenes: [] }).rows.length, 0);
});

test('交期当天计按期，交接改变当前权限，历史分工和补计不泄露订单明细', () => {
  const due = '2026-12-10';
  const orders = [order({ due }), order({ line: '2', due: '2026-12-20' })];
  const files = { orders, stock: [progress({ owner: '乙' }), progress({ line: '2', owner: '乙' })],
    receipts: [event(100, { date: due })], inbound: [event(100, { date: '2026-12-11' })] };
  const initial = build(files);
  const [first, second] = initial;
  assert.ok(first.assessmentPending && second.assessmentPending);
  const history = [{ key: first.key, ownerId: a.id, date: due }, { key: first.key, ownerId: b.id, date: '2026-12-15' }];
  const withHistory = build(files, { history });
  assert.equal(withHistory[0].receiptOnTime, true);
  assert.equal(withHistory[0].storageOnTime, false);
  assert.ok(withHistory[1].assessmentPending);
  assert.equal(view(withHistory).metrics.stock.lines.total, 2);
  assert.equal(view(withHistory, a).metrics.stock.lines.total, 1);
  assert.equal(view(withHistory, a).metrics.stock.orders.total, 0);
  assert.equal(view(withHistory, b).metrics.stock.lines.total, 0);
  const overrides = [{ key: second.key, assessedId: a.id, assessedDue: second.due }];
  const resolved = build(files, { history, overrides });
  assert.equal(view(resolved, a).metrics.stock.orders.total, 1);
  assert.equal(view(resolved, a).metrics.stock.orders.received, 0);
  assert.equal(view(resolved, b).rows.length, 2);
  assert.doesNotMatch(JSON.stringify(view(resolved, a)), /PO1/);
  assert.equal(view(resolved, b).tasks.length, 1);
  assert.ok(build(files, { history, overrides: [{ ...overrides[0], assessedDue: due }] })[1].assessmentPending);
  const monthEnd = build({ ...files, orders: [orders[0], order({ line: '2', due: '2027-01-01' })] }, { history });
  assert.equal(view(monthEnd).metrics.stock.orders.total, 0);
});

test('电控仅在办整单交接，独立进度与互斥场景不受常规分工影响', () => {
  const orders = Array.from({ length: 100 }, (_, i) => order({ department: '电控生产部', po: 'E' + i }));
  const files = { orders, receipts: orders.slice(0, 75).map((o, i) => event(100, { po: o.po, doc: 'R' + i })),
    inbound: orders.slice(0, 70).map((o, i) => event(100, { po: o.po, doc: 'I' + i })),
    electric: [progress({ po: 'E71', production: '已发', owner: '丙' })], stock: [] };
  const old = build(files, { electricId: a.id });
  const history = old.map(({ key, ownerId }) => ({ key, ownerId, date: '2026-12-10' }));
  const rows = build(files, { history, electricId: b.id });
  assert.equal(view(rows, a).rows.length, 70);
  assert.equal(view(rows, b).rows.length, 30);
  assert.equal(view(rows, b).tasks.filter(t => t.type === '已收待入库').length, 5);
  assert.equal(view(rows, b).metrics.electric.lines.total, 30);
  assert.equal(view(rows, c).rows.length, 0);
  assert.equal(rows[71].production, '已发');
  const conflict = build({ orders: [order({ department: '电控生产部', projectId: 'P' })] });
  assert.equal(conflict.length, 0);
  assert.ok(view(conflict).issues.length);
});

test('2B 项目只按采购单汇总，未分配也计入，分工和项目确认相互独立', () => {
  const project = (po, projectId, extra) => order({ po, projectId, projectName: '青禾', department: '2B', ...extra });
  const orders = [project('PO1', 'P01'), project('PO2', 'P02'), project('PO3', ''), project('PO2', 'P02', { line: '2' })];
  const files = { orders, stock: [], assignments: [{ po: 'PO1', owner: '甲' }, { po: 'PO3', owner: '乙' }],
    b2b: [progress({ po: 'PO3', production: '生产中', shipped: 100 })],
    receipts: [event(100), event(100, { po: 'PO2', doc: 'R2' }), event(100, { po: 'PO2', line: '2', doc: 'R3' }),
      event(80, { po: 'PO3', doc: 'R4' })] };
  const rows = build(files);
  assert.ok(rows[2].projectPending && !rows[2].unassigned);
  assert.ok(rows[1].unassigned && rows[3].unassigned);
  assert.equal(rows[2].production, '生产中');
  assert.equal(view(rows).projects.length, 2);
  assert.ok(view(rows).projects.every(p => p.status === '采购完成' && p.total === 1));
  const overrides = [{ key: rows[2].key, projectId: 'P02', projectName: '青禾', sourceProjectId: '', sourceProjectName: '青禾' }];
  const resolved = build(files, { overrides });
  assert.deepEqual(view(resolved).projects[1], { projectId: 'P02', projectName: '青禾', status: '采购进行中',
    total: 2, received: 1, stored: 0 });
  assert.equal(view(resolved, b).projects[0].total, 1);
  assert.doesNotMatch(JSON.stringify(view(resolved, b)), /PO1|PO2|P01/);
  const closed = build({ ...files, orders: orders.map(o => o.po === 'PO3' ? { ...o, closed: true } : o) }, { overrides });
  assert.equal(view(closed).projects[1].status, '已结案，未收齐');
  assert.equal(view(closed, b).tasks.length, 1);
  assert.equal(view(closed, b).tasks[0].type, '已收待入库');
  const changed = build({ ...files, orders: orders.map(o => o.po === 'PO3' ? { ...o, projectId: 'P01' } : o) }, { overrides });
  assert.ok(changed[2].projectPending);
  assert.equal(changed[2].ownerId, b.id);
});

test('2B 同单跨组织、中途新增明细、分工表多人与缺失不能串单', () => {
  const po = org => order({ org, projectId: 'P1', department: '2B' });
  const orders = [po('A'), po('B')];
  const files = { orders, stock: [], assignments: [{ po: 'PO1', owner: '甲' }] };
  const ambiguous = build(files);
  assert.ok(ambiguous.every(r => r.unassigned));
  const overrides = [{ key: ambiguous[0].key, ownerId: b.id }];
  const more = build({ ...files, orders: [...orders, { ...po('A'), line: '2' }],
    assignments: [{ org: 'A', po: 'PO1', owner: '甲' }, { org: 'A', po: 'PO1', owner: '丙' }] }, { overrides });
  assert.equal(view(more, b).rows.length, 2);
  assert.ok(more[0].conflict && more[2].conflict && !more[0].sourceOwnerId);
  assert.equal(view(more, a).rows.length, 0);
  assert.equal(view(more).projects[0].total, 2);
  assert.ok(build({ ...files, assignments: [] }, { overrides }).every(r => !r.conflict));
});

test('2B 进度预览可以按采购订单、表内项目或手动填写识别，拒绝混项目、重名歧义和非 2B', () => {
  const first = { projectId: 'P01', projectName: '青禾' };
  const second = { ...first, projectId: 'P02' };
  const orders = [order(first), order({ po: 'PO2', ...second }), order({ po: 'PO3' }),
    order({ po: 'PO4', department: '电控生产部', ...first })];
  const name = { projectName: '青禾' }, unknown = progress({ po: 'PO5' });
  assert.deepEqual(resolveProgressProject(orders, [], [progress(name)]), first);
  assert.deepEqual(resolveProgressProject([orders[0]], [], [unknown], name), first);
  assert.deepEqual(resolveProgressProject(orders, [], [unknown], { projectId: 'P02' }), second);
  assert.deepEqual(resolveProgressProject([], [], [progress(first)]), first);
  assert.deepEqual(resolveProgressProject([], [], [unknown], name), { projectId: '', ...name });
  assert.deepEqual(resolveProgressProject([], [], [progress({ projectId: '000' })]), { projectId: '000', projectName: '' });
  assert.equal(progressProjectKey({ projectId: ' ｐ０１ ' }), progressProjectKey(first));
  assert.notEqual(progressProjectKey({ projectName: 'P01' }), progressProjectKey(first));
  assert.equal(progressProjectKey({ projectName: ' ' }), '');
  for (const [records, hint] of [
    [[progress(), progress({ po: 'PO2' })]], [[progress()], second], [[progress({ projectName: '其他' })]],
    [[unknown]], [[unknown], name], [[progress({ po: 'PO3' })], first], [[progress({ po: 'PO4' })], first],
    [[unknown], { projectId: 'P02', projectName: '其他' }], [[], first],
  ]) assert.throws(() => resolveProgressProject(orders, [], records, hint), { status: 422 });
  assert.throws(() => resolveProgressProject([], [], [progress(first), progress(second)]), { status: 422 });
  const conflicting = [orders[0], order({ ...first, po: 'PO2', projectName: '其他' })];
  assert.throws(() => resolveProgressProject(conflicting, [], [progress(), progress({ po: 'PO2' })]), { status: 422 });
  const limit = '青'.repeat(160);
  assert.equal(resolveProgressProject([], [], [progress({ projectName: limit })]).projectName, limit);
  assert.throws(() => resolveProgressProject([], [], [progress({ projectId: limit + '1' })]), { status: 422 });
});

test('2B 先按人工确认项目匹配进度，项目待确认或转到同名其他项目时不沿用原文件', () => {
  const first = { projectId: 'P01', projectName: '青禾' };
  const second = { ...first, projectId: 'P02' };
  const orders = [order({ department: '2B' })];
  const entry = progress({ fileProject: first, production: '装配中', shipped: 0 });
  const files = { orders, stock: [], b2b: [entry], assignments: [{ po: 'PO1', owner: '甲' }] };
  const [pending] = build(files);
  assert.equal(pending.reported, false);
  assert.throws(() => resolveProgressProject(orders, [], [progress()], first), { status: 422 });
  const overrides = [{ key: pending.key, ...first, sourceProjectId: '', sourceProjectName: '' }];
  assert.deepEqual(resolveProgressProject(orders, overrides, [progress()]), first);
  const [active] = build(files, { overrides });
  assert.deepEqual([active.reported, active.production, active.shipped], [true, '装配中', 0]);
  const moved = build({ ...files, orders: [order(second)] });
  assert.deepEqual([moved[0].reported, moved[0].shipped, moved[0].owner], [false, null, '甲']);
  assert.equal(moved.issues.length, 1);
  assert.throws(() => resolveProgressProject([order(second)], overrides, [progress()], first), { status: 422 });
});

test('2B 已接替项目删除后不回退总表，其他同名项目不受影响，缺号只在名称唯一时匹配', () => {
  const first = { projectId: 'P01', projectName: '青禾' };
  const orders = [order(first), order({ po: 'PO2', ...first, projectId: 'P02' })];
  const files = { orders, stock: [] };
  const legacy = orders.map(({ po }) => progress({ po, production: '总表', excludedProjects: [first] }));
  const replacement = progress({ production: '新表', fileProject: first });
  const active = build({ ...files, b2b: [...legacy, replacement] });
  assert.deepEqual(active.map(r => r.production), ['新表', '总表']);
  assert.deepEqual(active.issues, []);
  assert.deepEqual(build({ ...files, b2b: legacy }).map(r => r.reported), [false, true]);
  const b2b = [progress({ fileProject: { projectName: '青禾' }, production: '缺号表' })];
  assert.equal(build({ ...files, b2b })[0].reported, false);
  assert.equal(build({ ...files, orders: [orders[0]], b2b })[0].production, '缺号表');
});

test('配件仅按需求表状态与跟单人处理，空日期不推算预警，状态冲突去重待核对', () => {
  const request = (po, status, owner) => ({ po, status, owner, department: '仓库' });
  const source = { receipts: [event(100)], inbound: [event(100)], parts: [
    request('PO1', '进行中', '乙'), request('SQ2', '已完成', '甲'), request('SQ3', '', '乙'),
    request('SQ4', '已完成', '甲'), request('SQ4', '进行中', '乙'),
    { ...request('SQ5', '未完成', '甲'), department: '品牌市场部', due: '2026-12-18' }] };
  const rows = build(source);
  const parts = view(rows, { ...manager, scenes: ['parts'] });
  assert.deepEqual(parts.rows.map(r => r.status), ['进行中', '已完成', '待核对', '待核对', '进行中']);
  assert.ok(parts.rows[3].unassigned);
  assert.deepEqual(parts.tasks.map(t => t.tags), [[], ['待核对'], ['待核对'], ['已逾期']]);
  assert.equal(view(rows, b).rows.length, 2);
  assert.equal(view(rows, b).tasks[0].days, null);
  const after = build({ ...source, parts: [request('PO1', '进行中', '甲')] });
  assert.equal(view(after, b).rows.length, 0);
  assert.equal(view(after, a).tasks[0].type, '配件跟进');
});

test('自然日提醒含第七天，预计延期与临期不重复，预计发货日期不替代预计交付日期', () => {
  const dates = [today, '2026-12-29', '2026-12-30', '2027-01-06', '2026-12-21'];
  const orders = dates.map((due, i) => order({ po: 'P' + i, due }));
  const stock = orders.map(o => progress({ po: o.po, expected: ['P1', 'P3'].includes(o.po) ? '2027-01-09' : '',
    shippedDate: '2027-02-01' }));
  const result = view(build({ orders, stock }));
  assert.deepEqual(result.tasks.map(t => t.tags), [['7天内到期'], ['7天内到期', '预计延期'], [], ['预计延期'], ['已逾期']]);
  assert.equal(result.metrics.stock.lines.total, 2);
  assert.equal(result.tasks.filter(t => t.tags.length).length, 4);
});

test('数量按物料及单位分组、逐行封顶，采购分工维度不赋予跟单权限', () => {
  const orders = [order({ qty: 0.3 }), order({ line: '2', qty: 5 }), order({ line: '3', unit: '箱', qty: 2 })];
  const files = { orders, receipts: [event(0.1), event(0.2, { doc: 'S2' }), event(3, { line: '3', doc: 'S3', unit: '箱' })],
    category: [{ code: 'A', sku: 'S', brand: '示例' }], buyers: [{ code: 'A', supplier: '供方', buyer: '乙' }] };
  const rows = build(files);
  assert.equal(rows[0].buyer, '乙');
  assert.equal(rows[0].sku, 'S');
  assert.equal(rows[0].owner, '甲');
  assert.equal(view(rows, b).rows.length, 0);
  assert.equal(rows[0].toReceive, 0);
  assert.deepEqual(view(rows).metrics.stock.quantities.map(q => [q.unit, q.received, q.total]), [['件', 0.3, 5.3], ['箱', 2, 2]]);
});

test('单据缺失、跨阶段单位冲突及数量精度异常不得产生错误差额', () => {
  const missing = build({ receipts: undefined, inbound: undefined });
  assert.deepEqual(tasks(missing), [['待核对', null]]);
  assert.equal(view(missing).metrics.stock.lines.total, 0);
  const mixed = build({ orders: [order({ unit: '' })], receipts: [event(1, { unit: '箱' })],
    inbound: [event(6, { unit: '件' })] });
  assert.equal(mixed[0].toStore, null);
  assert.equal(mixed[0].status, '待核对');
  assert.equal(build({ receipts: [event(0.0000001)] })[0].received, null);
  assert.throws(() => build({ receipts: [event(8e9), event(8e9, { doc: 'D2' })] }), { status: 422 });
  const wrongLine = build({ receipts: [event(2, { docLine: '2' })],
    inbound: [event(2, { po: '', receipt: 'D1', receiptLine: '1' })] });
  assert.equal(wrongLine[0].stored, null);
  assert.ok(view(wrongLine).issues[0].issue.includes('不一致'));
});

test('归属变更按当日最后分工，停用、空分工不能落回更早的跟单人', () => {
  const files = { orders: [order({ due: '2026-12-18' })] };
  const [{ key }] = build(files);
  const history = [{ key, date: '2026-12-01', ownerId: a.id }, { key, date: '2026-12-18', ownerId: '' },
    { key, date: '2026-12-21', ownerId: c.id }];
  assert.ok(build(files, { history })[0].assessmentPending);
  assert.equal(build({}, { history })[0].assessedId, a.id);
  assert.equal(build({}, { users: [{ ...a, enabled: false }] })[0].ownerId, '');
  const manual = { key, ownerId: b.id, acceptedOwner: '甲' };
  assert.ok(build({ stock: [progress({ owner: '' })] }, { overrides: [manual] })[0].conflict);
  assert.equal(build({ stock: [] }, { overrides: [manual] })[0].ownerId, b.id);
});
