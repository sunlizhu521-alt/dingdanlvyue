import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import { excel } from './fulfillment-fixtures.js';
import { openDatabase } from '../../db.js';
import { createFileRouter, readFiles, seedFiles } from '../server/fulfillment-files.js';
import { parseFulfillment } from '../server/fulfillment-parse.js';
import { buildFulfillment } from '../server/fulfillment-engine.js';
import { SCENES, SLOTS } from '../shared/fulfillment.js';

test('履约文件解析保留单号、源单行和收料引用，区分零、空值及无效日期', async () => {
  const orders = await parseFulfillment('orders', await excel(['采购订单',
    ['单据编号', '分录行号', '物料编码', '采购数量', '交货日期', '部门', '采购下单人', '关闭状态', '项目编号'],
    ['PO1', '001', 'A', 100, new Date('2026-12-10'), '国内业务', '采购甲', '已关闭', 'P-2'],
    ['PO1', '002', 'A', { formula: '1-1', result: 0 }, '2026-02-30', '国内业务', '', '未关闭'],
    ['PO1', '003', 'B', null, '2026-12-11', '电控生产部'],
  ]));
  const [first, zero, missing] = orders.rows;
  assert.deepEqual([first.po, first.line, first.due, first.buyer, first.closed, first.projectId],
    ['PO1', '001', '2026-12-10', '采购甲', true, 'P-2']);
  assert.deepEqual([zero.qty, zero.due, zero.closed, missing.qty, orders.issueCount], [0, '', false, null, 2]);
  for (const slot of ['receipts', 'inbound']) {
    const result = await parseFulfillment(slot, await excel(['仓库',
      ['单据编号', '分录行号', '源单单号', '源单行号', '物料编码', '数量', '日期'],
      ['D', '8', 'S', '6', 'A', '1,500.25', '2026-12-10'],
    ]));
    const row = result.rows[0];
    assert.deepEqual([row.docLine, row.po, row.line, row.qty], ['8', 'S', '6', 1500.25]);
    if (slot === 'inbound') assert.deepEqual([row.receipt, row.receiptLine], ['S', '6']);
  }
});

test('常规备货分开读取借调，进度和分工不混用，配件按原表保留状态', async () => {
  const progress = ['采购总览', ['采购订单号', '物料编码', '跟单人员', '在产品', '已发货数量', '预计交付日期', '采购下单人'],
    ['PO1', 'A', '', 10, 60, '2026/12/27', '采购甲']];
  const result = await parseFulfillment('stock', await excel(progress,
    ['借调明细', ['采购订单号', '物料编码', '借调数量'], ['PO1', 'A', 20]]));
  assert.equal(result.rows[0].owner, '');
  assert.equal(result.rows[0].production, '生产中 10');
  assert.equal(result.rows[1].borrow, true);
  assert.equal(result.rows[1].qty, 20);
  for (const slot of ['b2b', 'electric']) {
    const { rows } = await parseFulfillment(slot, await excel(progress));
    assert.deepEqual([rows[0].shipped, rows[0].expected, rows[0].owner], [60, '2026-12-27', undefined]);
  }
  const parts = await parseFulfillment('parts', await excel(['OA',
    ['OA流程号', '申请部门', '跟单人', '完成状态'], ['A1', '仓库', '甲', '进行中'], ['A2', '品牌市场部', '乙', '']]));
  assert.deepEqual(parts.rows.map(r => r.status), ['进行中', '']);
  await assert.rejects(parseFulfillment('stock', await excel(['采购总览', ['采购订单号', '物料编码', '采购下单人'], ['PO1', 'A', '甲']])), /跟单人/);
  await assert.rejects(parseFulfillment('assignments', await excel(['空表', ['采购订单号', '跟单人']])), /没有可用/);
  await assert.rejects(parseFulfillment('assignments', Buffer.from('invalid')), /Excel/);
  await assert.rejects(parseFulfillment('assignments', await excel(['重复', ['采购订单号', '跟单人', '跟单人'], ['PO1', '甲', '乙']])), /表头重复/);
});

test('跟单人重名、借调缺少采购分录时不得猜测归属', async () => {
  const { rows: stock } = await parseFulfillment('stock', await excel(
    ['采购总览', ['采购订单号', '采购订单行号', '物料编码', '跟单人'], ['PO1', '1', 'A', '同名'], ['PO1', '2', 'A', 'owner2']],
    ['借调记录', ['采购订单号', '物料编码', '借调数量'], ['PO1', 'A', 10], ['PO1', 'B', 3], ['', 'C', 6]]));
  const orders = ['A', 'A', 'B'].map((code, i) => ({
    po: 'PO1', line: String(i + 1), code, department: '常规备货', due: '2026-12-26', qty: 30,
  }));
  const users = ['owner1', 'owner2'].map(id => ({ id, username: id, displayName: '同名', role: 'staff', scenes: ['stock'] }));
  const items = buildFulfillment({ files: { orders, stock }, users, today: '2026-12-22' });
  assert.equal(items[0].unassigned, true);
  assert.equal(items[1].ownerId, 'owner2');
  assert.deepEqual(items.map(r => r.borrowed), [0, 0, 3]);
  assert.deepEqual(items.issues.filter(e => e.source === '借调明细').map(e => e.qty), [10, 6]);
});

async function fixture(t) {
  const db = openDatabase(':memory:');
  const app = express();
  const user = { id: 'one', username: 'test', role: 'manager', scenes: ['b2b'],
    grants: { upload: ['assignments', 'orders', 'b2b'], restore: ['assignments', 'orders'], download: ['assignments', 'orders'], sync: ['category', 'buyers', 'domestic'] } };
  const state = { user, db, changed: 0 };
  app.use(express.json());
  app.use((req, res, next) => { req.viewer = user; next(); });
  app.use(createFileRouter(db, { getViewer: () => user, onChange: () => {
    if (state.stop) throw Object.assign(new Error('停止更新'), { status: 409 });
    state.changed++;
  }, syncSource: id => {
    if (id === 'buyers') throw new Error('模拟读取失败');
    return id === 'category' ? [{ code: 'A', sku: 'S' }] : [];
  } }));
  app.use((e, req, res, next) => res.status(e.status || 500).json({ error: e.message }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); db.close(); });
  async function send(url, body, status = 200) {
    const form = body instanceof FormData;
    const response = await fetch('http://127.0.0.1:' + server.address().port + url, body ? {
      method: 'POST', body: form ? body : JSON.stringify(body), headers: form ? {} : { 'Content-Type': 'application/json' },
    } : {});
    const data = response.headers.get('content-type')?.includes('application/json') ? await response.json() : Buffer.from(await response.arrayBuffer());
    assert.equal(response.status, status, data.error || url);
    return data;
  }
  async function preview(owner, po = 'PO1') {
    const bytes = await excel(['2B分工', ['采购订单号', '跟单人'], [po, owner]]);
    const form = new FormData();
    form.set('file', new Blob([bytes]), '分工.xlsx');
    const result = await send('/assignments/preview', form);
    return { ...result, bytes };
  }
  return { ...state, state, send, preview };
}

test('履约全量覆盖、失败回滚、历史恢复、原件字节及权限撤回', async t => {
  const { state, db, send, preview, user } = await fixture(t);
  seedFiles(db, { orders: [{ po: 'A' }] });
  assert.deepEqual((await send('/')).slots.map(s => s.id), ['b2b', 'assignments']);
  await send('/orders/preview', new FormData(), 403);
  await send('/orders/history', null, 403);
  await send('/orders/1/download', null, 403);
  await send('/orders/restore', { versionId: 1, revision: 1 }, 403);
  const first = await preview('甲');
  const endpoint = '/assignments/apply';
  const saved = await send(endpoint, { token: first.token });
  await send(endpoint, { token: first.token }, 409);
  assert.deepEqual(await send('/assignments/' + saved.versionId + '/download'), first.bytes);
  const second = await preview('乙');
  assert.equal(readFiles(db).assignments[0].owner, '甲');
  user.role = 'staff';
  await send(endpoint, { token: second.token }, 403);
  user.role = 'manager';
  state.stop = true;
  await send(endpoint, { token: second.token }, 409);
  assert.equal(readFiles(db).assignments[0].owner, '甲');
  state.stop = false;
  await send(endpoint, { token: second.token });
  assert.deepEqual(readFiles(db).assignments.map(a => a.owner), ['乙']);
  const older = await preview('丙', 'PO2');
  assert.deepEqual(older.missing, ['PO1']);
  const { current, versions } = await send('/assignments/history');
  assert.equal(versions.length, 2);
  await send('/assignments/restore', { revision: current.revision, versionId: 1 }, 404);
  await send('/assignments/restore', { revision: current.revision, versionId: saved.versionId });
  await send('/assignments/restore', { revision: current.revision, versionId: versions[0].id }, 409);
  await send(endpoint, { token: older.token }, 409);
  assert.equal(readFiles(db).assignments[0].owner, '甲');
  assert.equal(readFiles(db).orders[0].po, 'A');
  assert.equal(state.changed, 3);
});

test('维度表单向同步跳过重复内容，手工版本冲突需确认，空来源与失败不覆盖', async t => {
  const { db, send, user } = await fixture(t);
  await send('/sync', {}, 403);
  user.scenes = Object.keys(SCENES);
  user.grants.upload.push('category');
  seedFiles(db, { domestic: [{ sku: 'old' }] });
  assert.equal(SLOTS.filter(s => s.dimension).length, 9);
  const form = new FormData();
  form.set('file', new Blob([await excel(['商品分类', ['物料编码', 'SKU'], ['A', 'old']])]), '分类.xlsx');
  const { token } = await send('/category/preview', form);
  await send('/category/apply', { token });
  const { items } = await send('/sync', {});
  assert.ok(items[0].conflict);
  assert.equal(items[1].status, '读取失败，保留原版本');
  assert.equal(items[2].status, '来源无有效数据，保留原版本');
  assert.equal(readFiles(db).category[0].sku, 'old');
  const tokens = [items[0].token];
  await send('/sync/apply', { tokens: [tokens[0], 'invalid'] }, 409);
  assert.equal(readFiles(db).category[0].sku, 'old');
  await send('/sync/apply', { tokens });
  assert.equal(readFiles(db).category[0].sku, 'S');
  assert.equal(readFiles(db).domestic[0].sku, 'old');
  assert.ok((await send('/sync', {})).items.every(item => !item.token));
});
