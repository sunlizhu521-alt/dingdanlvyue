import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase } from '../../db.js';
import { activateFulfillment, fulfillmentHealth } from '../server/activation.js';
import { importInitialDimension, readFiles } from '../server/fulfillment-files.js';
import { requireViewer } from '../server/fulfillment-access.js';
import { appFixture, ADMIN_PASSWORD } from '../../../test/helpers.js';

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'fulfillment-activation-'));
  const db = openDatabase(':memory:');
  const dimensionFile = join(root, 'input.sqlite');
  const source = new DatabaseSync(dimensionFile);
  t.after(() => { source.close(); db.close(); rmSync(root, { recursive: true, force: true }); });
  source.exec('CREATE TABLE dimension_files(slot_id TEXT PRIMARY KEY, rows_json TEXT, applied INTEGER)');
  const put = (id, value, active=1) => source.prepare('INSERT OR REPLACE INTO dimension_files VALUES (?,?,?)')
    .run(id, JSON.stringify(value), active);
  const add = db.prepare(`INSERT INTO users (id,username,display_name,password_hash,is_admin,active,created_at,updated_at)
    VALUES (?,?,?, 'fixture',?,?,'','')`);
  for (const [id, admin, active] of [['one',1,1],['two',1,1],['disabled',1,0],['staff',0,1]]) add.run(id,id,'测试负责人',admin,active);
  const settings = {userId:'one',expectedName:'测试负责人',dimensionFile};
  return {db, put, settings};
}

test('首次绑定只认可已核实的启用管理员，不复制密码或因重名转移权限', t => {
  const {db,settings}=setup(t);
  const before=db.prepare('SELECT * FROM users').all();
  for (const override of [{userId:''},{userId:'staff'},{userId:'disabled'},{expectedName:'其他管理员'}]) {
    assert.deepEqual(activateFulfillment(db,{...settings,...override}),{});
  }
  assert.equal(db.prepare('SELECT count(*) n FROM ff_installation').get().n,0);
  const options=activateFulfillment(db,settings);
  assert.equal(requireViewer(db,options.adminUserId,'one').role,'admin');
  assert.throws(()=>requireViewer(db,options.adminUserId,'two'),/尚未开通/);
  assert.deepEqual(activateFulfillment(db,{...settings,userId:'two'}),{});
  assert.deepEqual(db.prepare('SELECT * FROM users').all(),before);
  assert.equal(fulfillmentHealth(db,options).status,'ok');
  db.prepare("UPDATE users SET active=0 WHERE id='one'").run();
  assert.equal(fulfillmentHealth(db,options).status,'pending');
});

test('首次同步仅写入生效维度，保留历史，重启不覆盖，不产生模拟订单和分工', t => {
  const {db,put,settings}=setup(t);
  put('productCategory',[{materialCode:'001',brand:'甲',raw:{备注:'完整原表'}}]);
  put('purchaseAssignment',[{purchaseOwner:'甲'}],0);
  put('dimensionSpare',[{}]);
  put('spare2',[]);
  put('orders',[{po:'P1'}]);
  const options=activateFulfillment(db,settings);
  assert.equal(fulfillmentHealth(db,options).dimensions,'partial');
  assert.deepEqual(Object.keys(readFiles(db)),['category']);
  assert.equal(importInitialDimension(db,'orders',[{po:'P1'}]),false);
  assert.equal(importInitialDimension(db,'category',[{brand:'乙'}]),false);
  assert.equal(db.prepare('SELECT count(*) n FROM ff_access').get().n,0);
  assert.equal(db.prepare('SELECT count(*) n FROM fulfillment_versions').get().n,1);
  put('productCategory',[{materialCode:'001',brand:'乙'}]);
  const restart=activateFulfillment(db,settings);
  assert.equal(restart.syncSource('category')[0].brand,'乙');
  assert.equal(readFiles(db).category[0].brand,'甲');
  assert.deepEqual(readFiles(db,true),{});
  const id=db.prepare(`INSERT INTO fulfillment_versions (slot,source,filename,rows_json,count,author,day)
    VALUES ('orders','上传','test','[]',0,'','')`).run().lastInsertRowid;
  db.prepare("INSERT INTO fulfillment_active VALUES ('orders',?,1)").run(id);
  const projection=readFiles(db,true).category[0];
  assert.deepEqual([projection.code,projection.brand,projection.raw],['001','甲',undefined]);
  assert.equal(readFiles(db).category[0].raw.备注,'完整原表');
});

test('同步预览区分未上传、草稿、空表、损坏和新增，确认后再比对可跳过相同数据', async t=>{
  const {put,settings}=setup(t);
  const config={};
  const f=await appFixture(t,{fulfillmentOptions:config});
  const user=f.db.prepare('SELECT id,display_name FROM users WHERE is_admin=1').get();
  Object.assign(config,activateFulfillment(f.db,{...settings,userId:user.id,expectedName:user.display_name}));
  put('productCategory',[{materialCode:'0001',brand:'甲'},{materialCode:'0002',brand:'乙'}]);
  put('purchaseAssignment',[{purchaseOwner:'甲'}],0);
  put('spare1',[]);
  put('warehouseMaterialMap',[{}]);
  await f.restart();
  const session=await f.login('admin',ADMIN_PASSWORD);
  const post=async(path,body={})=>f.request('/fulfillment/files/'+path,{method:'POST',session,body});
  const preview=async()=>Object.fromEntries((await post('sync')).data.items.map(i=>[i.slot,i]));
  const items=await preview();
  assert.match(items.buyers.status,/尚未生效/);
  assert.match(items.warehouses.status,/没有明细/);
  assert.match(items.locations.status,/空白或无效/);
  assert.match(items.domestic.status,/未上传/);
  assert.ok(items.category.bytes>0);
  assert.equal(items.category.diff.added,2);
  assert.deepEqual(readFiles(f.db),{});
  assert.equal((await post('sync/apply',{tokens:[items.category.token]})).status,200);
  put('productCategory',[{materialCode:'0002',brand:'乙'},{materialCode:'0001',brand:'甲'}]);
  assert.match((await preview()).category.status,/内容相同/);
  put('productCategory',[{materialCode:'0002',brand:'乙'},{materialCode:'0002',brand:'乙'}]);
  assert.deepEqual((await preview()).category.diff,{added:1,removed:1});
  assert.equal(readFiles(f.db).category[0].code,'0001');
});

test('正式配置可沿用原登录会话，匿名仅可查看无敏感信息的发布状态', async t=>{
  const config={};
  const f=await appFixture(t,{fulfillmentOptions:config});
  const user=f.db.prepare('SELECT id,display_name FROM users WHERE is_admin=1').get();
  Object.assign(config,activateFulfillment(f.db,{userId:user.id,expectedName:user.display_name}));
  await f.restart();
  const health=await f.request('/fulfillment/health');
  assert.deepEqual(health.data,{app:'dingdanlvyue',status:'ok',release:process.env.RELEASE_SHA||'local',dimensions:'empty'});
  for (const path of ['dashboard','admin','files','export']) assert.equal((await f.request('/fulfillment/'+path)).status,401);
  const session=await f.login('admin',ADMIN_PASSWORD);
  const board=await f.request('/fulfillment/dashboard',{session});
  assert.equal(board.data.viewer.role,'admin');
  assert.equal(board.data.demo,false);
  assert.deepEqual(board.data.rows,[]);
  assert.equal((await f.request('/fulfillment/files',{session})).data.slots.length,17);
});
