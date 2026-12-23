import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import { excel } from './fulfillment-fixtures.js';
import { openDatabase } from '../../db.js';
import { createFileRouter, initializeFiles, readFiles, seedFiles } from '../server/fulfillment-files.js';
import { createPartsReminders } from '../server/parts-reminders.js';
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

test('旧版配件总表升级保留原件、行数据、日期和生效版本，不虚构上传时刻', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE fulfillment_versions (
    id INTEGER PRIMARY KEY, slot TEXT NOT NULL, source TEXT NOT NULL, filename TEXT NOT NULL,
    content BLOB, rows_json TEXT NOT NULL, count INTEGER NOT NULL, author TEXT NOT NULL, day TEXT NOT NULL
  );
  INSERT INTO fulfillment_versions VALUES (6,'parts','上传','配件.xlsx',x'0102','[{"po":"OA6"}]',1,'甲','2026-12-23');`);
  initializeFiles(db);
  db.prepare("INSERT INTO fulfillment_active VALUES ('parts',6,1)").run();
  initializeFiles(db);
  const row = db.prepare('SELECT * FROM fulfillment_versions WHERE id=6').get();
  assert.deepEqual([row.day,row.uploaded_at,...row.content],['2026-12-23',null,1,2]);
  assert.deepEqual(readFiles(db).parts,[{po:'OA6'}]);
});

test('配件同名总表仅保留五次成功上传，恢复不改顺序、失败回滚、提醒只读生效版', async t => {
  const {db, send, user, state} = await fixture(t);
  const reminders = createPartsReminders(db);
  user.scenes = ['parts'];
  user.grants = { upload:['parts'], restore:['parts'], download:['parts'] };
  const files = async () => (await send('/')).slots[0];
  const preview = async n => {
    const bytes = await excel(['配件',['备货OA','需求部门','采购跟单员','是否安排','长（单箱规格）','宽（单箱规格）','高（单箱规格）'],
      ['OA'+n,'仓储','甲',n % 2 ? '' : '是',10,10,10]]);
    const form = new FormData();
    form.set('file', new Blob([bytes]), '配件总表.xlsx');
    return { ...await send('/parts/preview',form), bytes };
  };
  const upload = (draft, status, expireIds = draft.expiring.map(v=>v.id)) =>
    send('/parts/apply',{token:draft.token,expireIds},status);
  assert.deepEqual((await files()).versions,[]);
  const ids = [], originals = [];
  for (let i=1; i<=5; i++) {
    const draft = await preview(i);
    assert.deepEqual(draft.expiring,[]);
    const {versionId} = await upload(draft);
    ids.push(versionId);
    originals.push(draft.bytes);
    if (i === 2) seedFiles(db,{orders:[{po:'其他单据'}]});
    assert.equal((await files()).versions.length,i);
    assert.equal(reminders.preview().count,i%2);
  }
  const five = await files();
  assert.deepEqual(five.versions.map(v=>v.id),ids.toReversed());
  assert.ok(five.versions.every(v=>v.filename==='配件总表.xlsx' && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(v.uploadedAt)));
  const pending = await preview(6);
  assert.deepEqual(pending.expiring,[{id:ids[0],filename:'配件总表.xlsx'}]);
  assert.deepEqual(await files(),five);
  await upload(pending,409,[]);
  await upload(pending,409,[ids[1]]);
  await send('/parts/restore',{versionId:ids[0],revision:five.current.revision});
  await upload(pending,409);
  const restored = await files();
  assert.deepEqual(restored.versions,five.versions);
  assert.equal(restored.current.id,ids[0]);
  assert.equal(reminders.preview().version,ids[0]);
  const sixth = await preview(6);
  state.stop = true;
  await upload(sixth,409);
  state.stop = false;
  assert.deepEqual(await files(),restored);
  assert.deepEqual(await send('/parts/'+ids[0]+'/download'), originals[0]);
  const {versionId} = await upload(sixth);
  const after = await send('/parts/history');
  assert.deepEqual(after.versions.map(v=>v.id),[versionId,...ids.slice(1).reverse()]);
  assert.equal(db.prepare("SELECT count(*) n FROM fulfillment_versions WHERE slot='parts'").get().n,5);
  assert.deepEqual(readFiles(db).parts.map(row=>row.po),['OA6']);
  assert.deepEqual(readFiles(db).orders,[{po:'其他单据'}]);
  assert.deepEqual([reminders.preview().version,reminders.preview().count],[versionId,0]);
  await send('/parts/'+ids[0]+'/download',null,404);
  await send('/parts/restore',{revision:after.current.revision,versionId:ids[0]},404);
  assert.deepEqual(await send('/parts/'+ids[1]+'/download'), originals[1]);
  assert.deepEqual(await send('/parts/'+versionId+'/download'), sixth.bytes);
  user.grants = { upload:['parts'] };
  assert.equal((await files()).versions,undefined);
  await send('/parts/history',null,403);
  await send('/parts/'+versionId+'/download',null,403);
  await send('/parts/restore',{revision:after.current.revision,versionId:ids[1]},403);
  const seventh = await preview(7);
  assert.deepEqual(seventh.expiring,[{id:ids[1]}]);
  await upload(seventh);
  assert.equal(reminders.preview().count,1);
  assert.equal(db.prepare("SELECT count(*) n FROM fulfillment_versions WHERE slot='parts'").get().n,5);
});

test('2B 预览互不覆盖，混项目、越权、错版本和过期预览均不可改写文件', async t => {
  const { user, send, db, state } = await fixture(t);
  const preview = async (ids, fields = {}, status = 200) => {
    const bytes = await excel(['进度', ['采购订单号','物料编码','生产进度','项目编号','项目名称'],
      ...ids.map(id => ['PO'+id,'001','生产中',id,''])]);
    const form = new FormData();
    for (const [k,v] of Object.entries(fields)) form.set(k,v);
    form.set('file', new Blob([bytes]), '进度.xlsx');
    return send('/b2b/preview', form, status);
  };
  const apply = (draft,status) => send('/b2b/apply', {token:draft.token}, status);
  const list = async () => (await send('/')).slots.find(s=>s.id==='b2b');
  await preview([''], {}, 422);
  await preview(['01','02'], {}, 422);
  await preview(['01'], {projectId:'02'}, 422);
  const one = await preview(['01'], {projectName:'云舟'});
  const two = await preview(['02'], {projectName:'云舟'});
  assert.equal((await list()).projects.length,0);
  user.grants.upload = [];
  await apply(one,403);
  user.grants.upload = ['b2b'];
  const a = await apply(one);
  await apply(one,409);
  const b = await apply(two);
  assert.equal((await list()).projects.length,2);
  assert.equal((await list()).current.id,undefined);
  await preview(['01'],{},409);
  await preview([''],{projectName:'云舟'},422);
  const target = { fileId:a.fileId, revision:1 };
  await preview(['02'],target,422);
  await preview(['01'],{...target, revision:0},409);
  const pending = await preview(['01'],target);
  await send('/b2b/history?fileId='+a.fileId,null,403);
  await send('/b2b/delete',target,403);
  await send('/b2b/restore',{ ...target, versionId:a.versionId },403);
  Object.assign(user.grants,{delete:['b2b'],restore:['b2b']});
  assert.deepEqual((await send('/b2b/history')).versions,[]);
  await send('/b2b/restore',{revision:0,versionId:a.versionId},404);
  await send('/b2b/restore',{...target,versionId:b.versionId},404);
  await send('/b2b/delete',{fileId:a.fileId},409);
  state.stop = true;
  await send('/b2b/delete',target,409);
  assert.equal(readFiles(db).b2b.length,2);
  state.stop = false;
  await send('/b2b/delete',target);
  await send('/b2b/delete',target,409);
  await apply(pending,409);
  assert.deepEqual(readFiles(db).b2b.map(r=>r.po),['PO02']);
  const again = await apply(await preview(['01']));
  assert.equal(again.fileId,a.fileId);
  assert.notEqual(again.versionId,a.versionId);
  assert.deepEqual((await send('/b2b/history?fileId='+a.fileId)).versions.map(v=>v.id),[again.versionId,a.versionId]);
  await send('/b2b/restore',{...target,versionId:a.versionId},409);
  assert.equal((await list()).projects.length,2);
});

test('2B 按名称先存项目，补编号后只能显式替换，采购订单变动后须重新核对预览', async t => {
  const { send, db } = await fixture(t);
  const form = new FormData();
  const bytes = await excel(['进度',['采购订单号','物料编码','生产进度'],['PO1','001','分批交付']]);
  form.set('file', new Blob([bytes]), '进度.xlsx');
  form.set('projectName','青禾');
  const first = await send('/b2b/preview',form);
  const {fileId} = await send('/b2b/apply',{token:first.token});
  form.delete('projectName');
  form.set('fileId',fileId);
  form.set('revision',1);
  const pending = await send('/b2b/preview',form);
  seedFiles(db,{orders:[{po:'PO1',code:'001',department:'2B',projectName:'青禾',projectId:'T01'}]});
  await send('/b2b/apply',{token:pending.token},409);
  const next = await send('/b2b/preview',form);
  assert.equal(next.project.projectId,'T01');
  form.delete('fileId');
  form.delete('revision');
  await send('/b2b/preview',form,409);
  await send('/b2b/apply',{token:next.token});
  const files = (await send('/')).slots.find(s=>s.id==='b2b').projects;
  assert.deepEqual(files.map(p=>[p.fileId,p.projectId,p.current.revision]),[[fileId,'T01',2]]);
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
