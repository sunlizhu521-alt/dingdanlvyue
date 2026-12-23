import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appFixture, USER_PASSWORD } from '../../../test/helpers.js';
import { createPartsReminders } from '../server/parts-reminders.js';
import { seedFiles } from '../server/fulfillment-files.js';
import { seedDemo } from '../scripts/fulfillment-samples.js';

const path = '/fulfillment/admin/parts-reminders';
const account = {id:'demo-admin',displayName:'演示管理员'};
const bindInfo = { group:'仓储&品牌市场配件-需求消息群',
  webhook:'https://oapi.dingtalk.com/robot/send?access_token=mock_parts_token', secret:'SEC_mock_parts_key' };
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(),'ff-parts-test-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file = join(dir,'parts-robot.json');
  let afterSend;
  let time = new Date('2026-12-23T00:59:59Z'), fail = false;
  const calls = [];
  const options = { file, now:()=>time, async send(_robot,text,ids) {
    calls.push({ text, ids });
    afterSend?.();
    if (fail) throw Error('simulated timeout');
  }};
  const app = await appFixture(t,{ fulfillmentOptions:{ adminUserId:account.id, partsReminderOptions:options } });
  await seedDemo(app.db,USER_PASSWORD,'2026-12-23');
  const clear = ()=>app.db.prepare("DELETE FROM fulfillment_active WHERE slot='parts'").run();
  clear();
  seedFiles(app.db, { parts: ['否','是11.2'].map((arrangement,i)=>({
    isPartsOA:true, po:'OA-'+i, arrangement, qty:2, sourceRow:3+i, owner:'林悦', department:'仓储', due:'2026-12-22'
  })) },'2026-12-23');
  const login = name=>app.login('demo-'+name,USER_PASSWORD);
  const admin = await login('admin');
  const service = ()=>createPartsReminders(app.db,options);
  const post = (action,body={},session=admin,csrf=true)=>{
    const {revision,version,day} = service().preview();
    return app.request(path,{method:'POST',session,csrf,body:{revision,version,day,action,...body}});
  };
  const code = ()=>calls.at(-1).text.match(/\d{6}/)[0];
  async function bind() {
    assert.equal((await post('verify',bindInfo)).status,200);
    assert.equal((await post('bind',{code:code()})).status,200);
    calls.length = 0;
  }
  return {app,admin,login,file,service,calls,code,post,bind,clear,after:cb=>{afterSend=cb;},at:iso=>{time=new Date(iso);},fail:()=>{fail=true;}};
}

function replaceParts(f,day) {
  f.clear();
  seedFiles(f.app.db,{parts:[{isPartsOA:true,po:'OA-NEW',arrangement:'否',qty:1,sourceRow:3}]},day);
  return f.service().preview();
}

test('仅履约超级管理员可查看或配置配件提醒，绑定限时限次，不回显凭据', async t=>{
  const f=await fixture(t);
  const {app,post,login,calls,service}=f;
  assert.equal((await app.request(path)).status,401);
  for(const user of ['lin','manager']){
    const session=await login(user);
    assert.equal((await app.request(path,{session})).status,403);
    assert.equal((await post('verify',bindInfo,session)).status,403);
    assert.equal((await post('sendNow',{group:bindInfo.group},session)).status,403);
  }
  assert.equal((await post('verify',bindInfo,f.admin,false)).status,403);
  assert.equal((await post('sendNow',{group:bindInfo.group},f.admin,false)).status,403);
  assert.equal((await post('verify',{...bindInfo,webhook:'https://example.org/'})).status,400);
  assert.equal((await post('verify',{...bindInfo,group:'其他群'})).status,400);
  assert.equal((await post('resume')).status,400);
  assert.equal(calls.length,0);
  assert.equal((await post('verify',bindInfo)).status,200);
  assert.equal((await post('verify',bindInfo)).status,429);
  assert.equal(service().preview().configured,false);
  assert.equal(calls.length,1);
  assert.doesNotMatch(calls[0].text,/逾期|需求总表|跟单|付款/);
  for(let i=0;i<5;i++) assert.equal((await post('bind',{code:'bad'})).status,400);
  assert.equal((await post('bind',{code:f.code()})).status,400);
  f.at('2026-12-23T01:01:00Z');
  assert.equal((await post('verify',bindInfo)).status,200);
  f.at('2026-12-23T01:12:00Z');
  assert.equal((await post('bind',{code:f.code()})).status,400);
  await f.bind();
  assert.equal((await stat(f.file)).mode & 0o777,0o600);
  for (const op of ['send','mentions','schedule']) assert.equal((await post(op)).status,400);
  const response=await app.request(path,{session:f.admin});
  assert.equal(response.status,200);
  assert.equal(response.data.enabled,true);
  assert.equal(response.data.group,bindInfo.group);
  assert.doesNotMatch(response.bytes.toString()+JSON.stringify(app.db.prepare('SELECT * FROM audit_logs').all()),/mock_parts|access_token|SEC_/);
  assert.equal(calls.length,0);
});

test('试发必须绑定并启用目标群，拒绝过期预览、错群和空数据', async t=>{
  const f=await fixture(t);
  const send=(overrides={})=>f.post('sendNow',{group:bindInfo.group,...overrides});
  assert.equal((await send()).status,400);
  await f.bind();
  const {revision}=f.service().preview();
  assert.equal((await send({group:'其他群'})).status,400);
  assert.equal((await f.post('sendNow')).status,400);
  assert.equal((await send({day:'2026-12-22'})).status,409);
  assert.equal((await send({version:-1})).status,409);
  await f.post('pause');
  assert.equal((await send()).status,409);
  await f.post('resume');
  assert.equal((await send({revision})).status,409);
  f.clear();
  assert.equal((await send()).status,409);
  assert.equal(f.calls.length,0);
  assert.equal(f.service().preview().last,null);
  assert.equal(f.service().preview().lastTrial,null);
});

test('仅试发服务端预览，重复请求及重启不重复试发，当天 09:00 仍正常发送', async t=>{
  const f=await fixture(t);
  await f.bind();
  const preview=f.service().preview();
  const send=()=>f.post('sendNow',{group:bindInfo.group,messages:['客户端伪造消息']});
  const responses=await Promise.all([send(),send()]);
  assert.deepEqual(responses.map(r=>r.status).sort(),[200,409]);
  const {last,lastTrial}=responses.find(r=>r.status===200).data;
  assert.equal(last,null);
  assert.deepEqual([lastTrial.state,lastTrial.version,lastTrial.sent,lastTrial.batches],['sent',preview.version,2,2]);
  assert.deepEqual({...f.service().preview().lastTrial},lastTrial);
  assert.equal((await send()).status,409);
  assert.deepEqual(f.calls.map(c=>c.text),preview.messages);
  assert.ok(f.calls.every(c=>c.ids===undefined));
  f.at('2026-12-23T01:00:00Z');
  await f.service().tick();
  await f.service().tick();
  assert.equal((await send()).status,409);
  assert.equal(f.service().preview().last.sent,2);
  assert.deepEqual(f.calls.map(c=>c.text),[...preview.messages,...preview.messages]);
});

test('已有旧版试发回执时，新总表当天可试发一次，恢复旧版不重发，次日定时照常', async t=>{
  const f=await fixture(t);
  await f.bind();
  const send=()=>f.post('sendNow',{group:bindInfo.group});
  const old=f.service().preview();
  f.app.db.prepare("INSERT INTO ff_parts_reminder_trials(day,version,state,items,sent,batches) VALUES(?,?,'sent',2,2,2)")
    .run(old.day,old.version);
  assert.equal((await send()).status,409);
  f.at('2026-12-23T01:00:00Z');
  await f.service().tick();
  const next=replaceParts(f,old.day);
  assert.equal(next.lastTrial.version,old.version);
  const responses=await Promise.all([send(),send()]);
  assert.deepEqual(responses.map(r=>r.status).sort(),[200,409]);
  assert.equal(next.trialUsed,false);
  await f.app.restart();
  assert.equal(f.service().preview().trialUsed,true);
  assert.equal((await send()).status,409);
  const restore=version=>f.app.db.prepare("UPDATE fulfillment_active SET version=? WHERE slot='parts'").run(version);
  restore(old.version);
  assert.equal(f.service().preview().trialUsed,true);
  assert.equal(f.service().preview().lastTrial.version,next.version);
  assert.equal((await send()).status,409);
  restore(next.version);
  await f.service().tick();
  assert.deepEqual(f.calls.map(c=>c.text),[...old.messages,...next.messages]);
  f.at('2026-12-24T01:00:00Z');
  const tomorrow=f.service().preview();
  assert.equal(tomorrow.trialUsed,false);
  await f.service().tick();
  await f.service().tick();
  assert.deepEqual(f.calls.map(c=>c.text),[...old.messages,...next.messages,...tomorrow.messages]);
});

test('试发回执不明时停止后续批次，阻止重复试发但保留当日定时任务', async t=>{
  const f=await fixture(t);
  await f.bind();
  f.fail();
  const send=()=>f.post('sendNow',{group:bindInfo.group});
  await send();
  const {lastTrial,last}=f.service().preview();
  assert.deepEqual([lastTrial.state,lastTrial.sent,lastTrial.batches],['unconfirmed',0,2]);
  assert.equal(last,null);
  assert.equal((await send()).status,409);
  assert.equal(replaceParts(f,lastTrial.day).trialUsed,true);
  assert.equal((await send()).status,409);
  assert.equal(f.calls.length,1);
  f.at('2026-12-23T01:00:00Z');
  await f.service().tick();
  assert.equal((await send()).status,409);
  assert.equal(f.calls.length,2);
  assert.equal(f.service().preview().last.state,'unconfirmed');
});

test('仅在北京时间每天 09:00 发出非空批次，服务重启、并发检查不重复，无人员提及',async t=>{
  const f=await fixture(t);
  await f.bind();
  const task=f.service();
  await task.tick();
  assert.equal(f.calls.length,0);
  f.at('2026-12-23T01:00:00Z');
  await Promise.all([task.tick(),f.service().tick(),task.tick()]);
  const result=f.service().preview();
  assert.equal(result.last.state,'sent');
  assert.equal(result.last.sent,2);
  assert.equal(f.calls.length,2);
  assert.deepEqual(f.calls.map(c=>c.text),result.messages);
  for(const call of f.calls) {
    assert.equal(call.ids,undefined);
    assert.doesNotMatch(call.text,/付款|OA-|未付金额|@|林悦/);
  }
  assert.equal(f.app.db.prepare('SELECT COUNT(*) AS n FROM payment_reminder_runs').get().n,0);
  assert.equal((await f.post('pause')).status,200);
  f.at('2026-12-24T01:00:01Z');
  await task.tick();
  assert.equal((await f.post('resume',{revision:result.revision})).status,409);
  await f.post('resume');
  await task.tick();
  assert.equal(f.calls.length,2);
  f.at('2026-12-25T01:01:00Z');
  await task.tick();
  assert.equal(f.calls.length,2);
  f.at('2026-12-26T01:00:28Z');
  f.fail();
  await task.tick();
  await f.service().tick();
  assert.equal(task.preview().last.state,'unconfirmed');
  assert.equal(f.calls.length,3);
});

test('未绑定、空数据不发，发送途中总表更新后不再投递旧批次',async t=>{
  const f=await fixture(t);
  f.at('2026-12-23T01:00:00Z');
  await f.service().tick();
  assert.equal(f.calls.length,0);
  assert.equal(f.service().preview().last,null);
  await f.bind();
  f.after(f.clear);
  f.at('2026-12-24T01:00:00Z');
  await f.service().tick();
  assert.equal(f.service().preview().last.state,'stopped');
  assert.equal(f.service().preview().last.sent,1);
  f.at('2026-12-25T01:00:00Z');
  await f.service().tick();
  assert.equal(f.service().preview().last.state,'empty');
  assert.equal(f.calls.length,1);
});
