import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { appFixture, ADMIN_PASSWORD, USER_PASSWORD, CHANGED_PASSWORD, assertTableBorders } from '../../../test/helpers.js';
import { seedDemo } from '../scripts/fulfillment-samples.js';
import { fulfillmentExport } from '../server/fulfillment-export.js';
import { excel } from './fulfillment-fixtures.js';
import { parseFulfillment } from '../server/fulfillment-parse.js';
import { buildFulfillment, viewFulfillment } from '../server/fulfillment-engine.js';

const today = () => '2026-12-22';
const partsColumns = ['需求部门','需求提出人','入库仓','备货OA','物料编码（数字）-必填','系统SKU-必填','中文名称',
  '希望发货时间','备货数量','备注','采购跟单员','供应商','供应商标准交期（天数）','预估交付时间','是否安排',
  '大包数量','长（单箱规格）','宽（单箱规格）','高（单箱规格）','重量','采购订单号不需要创建用/'];
const part = ['仓储','申请甲','一号仓','OA01','0003','SK-01','配件甲',new Date('2026-12-29'),7,'备注','林悦','供应甲',
  0,new Date('2026-12-30'),'',2,10,12,8,0.625,'/'];
const oaFile = (...rows) => excel(['仓储-品牌市场',['配件需求汇总'],partsColumns,...rows]);

test('备货 OA 只以是否安排判定完成，保留缺码行、原始 SKU 和包装数值，按希望发货日提醒', async () => {
  const {rows} = await parseFulfillment('parts', await oaFile(
    part, part.with(14,'是11.2'), part.with(14,'已安排'), part.with(14,'是否需要安排'),
    part.with(7,'2026-12-21').with(13,null).with(14,'否'), part.with(7,null).with(8,0).with(4,null).with(5,null),
    part.with(7,'2026-12-30').with(13,'2026-12-30'), part.with(7,'2026-02-30').with(8,-1)
  ));
  const all = buildFulfillment({files:{parts:rows,category:[{code:'0003',sku:'OTHER'}]},today:today()});
  assert.equal(new Set(all.map(r=>r.key)).size,8);
  const r = all[0];
  assert.deepEqual([r.sourceRow,r.po,r.code,r.sku,r.due,r.expected,r.qty,r.leadDays,r.weight,r.purchaseRef],
    [3,'OA01','0003','SK-01','2026-12-29','2026-12-30',7,0,0.625,'/']);
  assert.deepEqual(all.slice(0,5).map(x=>x.status),['待安排','已完成','已完成','待核对','待安排']);
  assert.equal(all[1].sourceStatus,'是11.2');
  const sheet = (await new ExcelJS.Workbook().xlsx.load(await fulfillmentExport(all))).worksheets[0];
  assert.equal(sheet.getCell('J2').value,'林悦');
  assert.equal(sheet.getCell('Y2').value,null);
  assert.deepEqual([2,3,4,5,6].map(i=>sheet.getCell('M'+i).value),['否','是','是','待核对','否']);
  assert.deepEqual([2,3,4,5,6].map(i=>sheet.getCell('Q'+i).value),[null,'是11.2','已安排','是否需要安排','否']);
  assert.equal(sheet.getCell('L6').value,null);
  assert.deepEqual([all[5].qty,all[7].qty,all[7].due],[0,null,'']);
  assert.match(all[5].issue,/物料编码/);
  const {tasks} = viewFulfillment(all,{role:'manager',scenes:['parts']},today());
  const tags = i => tasks.find(t=>t.key===all[i].key && t.type==='配件跟进')?.tags;
  assert.deepEqual([0,1,2,3,4,5,6,7].map(tags),[['7天内到期','预计延期'],undefined,undefined,undefined,['已逾期'],[],[],[]]);
  await assert.rejects(parseFulfillment('parts',await excel(['无状态',['备货OA','需求部门','采购跟单员'],['A','仓储','甲']])),/是否安排/);
  await assert.rejects(parseFulfillment('parts',await excel(['原模板',['需求单号','需求部门','跟单人','是否安排'],['A','仓储','甲','是']])),/完成状态/);
});

test('备货 OA 的带单位表头、部分尺寸及非正值按行判断，已安排未备好的日期风险与汇总一致', async ()=>{
  const columns = partsColumns.map(x=>x.replace(/^(长|宽|高)/,'$1cm').replace('重量','重量（kg）'));
  const arranged = part.with(14,'是11.2');
  const {rows} = await parseFulfillment('parts',await excel(['仓储',columns,part,arranged,arranged.with(17,null),
    arranged.with(16,0),arranged.with(18,-1),arranged.with(18,'待定'),arranged.with(14,'未知')]));
  const all = buildFulfillment({files:{parts:rows},today:today()});
  assert.deepEqual(all.map(r=>r.reminderBatch),['arrange','','prepare','prepare','prepare','prepare','']);
  assert.deepEqual([all[0].boxLength, all[0].boxWidth, all[0].boxHeight,all[0].weight],[10,12,8,0.625]);
  const waiting = viewFulfillment(all,{role:'manager',scenes:['parts']},today()).tasks.filter(t=>t.type==='已安排未备好');
  assert.equal(waiting.length,4);
  assert.deepEqual(waiting[0].tags,['7天内到期','预计延期']);
  assert.deepEqual(waiting[0].tags,all[2].reminderTags);
});

test('备货 OA 全量预览和重启保留多行，疑似重复不合并，按跟单员隔离权限及导出', async t=>{
  const {f,get,post,admin,board,login} = await fixture(t);
  const form = new FormData();
  const raw = await oaFile(part,part,part.with(8,8).with(10,'徐宁').with(14,'是11.2').with(16,null),
    part.with(10,null).with(3,'OA02'),part.with(10,'未授权人员').with(4,null));
  form.append('file',new Blob([raw]),'配件需求_V2.xlsx');
  const preview = await f.request('/fulfillment/files/parts/preview',{session:admin,method:'POST',form});
  assert.equal(preview.status,200,preview.data?.error);
  assert.deepEqual(preview.data.impact.parts,{documents:2,done:1,waiting:4,check:0,duplicate:2,blankOwner:1,unmatched:1});
  assert.equal(preview.data.impact.added,5);
  assert.equal((await board(admin)).rows.some(r=>r.isPartsOA),false);
  const applied = await post('files/parts/apply',admin,{token:preview.data.token});
  assert.equal(applied.status,200);
  assert.deepEqual((await get('files/parts/'+applied.data.versionId+'/download',admin)).bytes,raw);
  await f.restart();
  const manager=await login('admin'), lin=await login('lin');
  const parts = async session => (await board(session)).rows.filter(r=>r.scene==='parts');
  const rows = await parts(manager);
  assert.deepEqual(rows.map(r=>r.sourceRow),[3,4,5,6,7]);
  assert.equal(new Set(rows.map(r=>r.key)).size,5);
  assert.deepEqual(rows.filter(r=>r.duplicate).map(r=>r.sourceRow),[3,4]);
  assert.deepEqual((await parts(lin)).map(r=>r.sourceRow),[3,4]);
  assert.deepEqual((await parts(await login('xu'))).map(r=>r.sourceRow),[5]);
  assert.equal((await parts(await login('manager'))).length,0);
  assert.equal((await get('export?scene=parts&po=OA02',lin)).status,422);
  assert.equal((await get('export?scene=parts&reminderBatch=prepare',lin)).status,422);
  const personal = await get('export?scene=parts',lin);
  const ownSheet = (await new ExcelJS.Workbook().xlsx.load(personal.bytes)).worksheets[0];
  assert.equal(ownSheet.rowCount,3);
  assert.equal(ownSheet.getCell('J2').value,'林悦');
  const second = await get('export?scene=parts&reminderBatch=prepare',manager);
  const readySheet = (await new ExcelJS.Workbook().xlsx.load(second.bytes)).worksheets[0];
  assert.equal(readySheet.rowCount,2);
  assert.deepEqual(readySheet.getRow(2).values.slice(10,15),['徐宁','供应甲',part[13],'是','否']);
  assert.equal(readySheet.getCell('Q2').value,'是11.2');
  const params = new URLSearchParams({scene:'parts',department:'仓储',po:'OA01',sourceOwner:'林悦',
    arrangement:'__empty__',status:'待安排',q:'一号仓',duplicate:'1',reminderBatch:'arrange',readiness:'已备好'});
  const exported = await get('export?'+params,manager);
  assert.equal(exported.status,200,exported.data?.error);
  const book = await new ExcelJS.Workbook().xlsx.load(exported.bytes);
  const sheet = book.worksheets[0];
  assertTableBorders(book);
  assert.equal(sheet.rowCount,3);
  assert.deepEqual(sheet.getRow(1).values.slice(1),[...partsColumns.slice(0,9),
    '采购跟单员','供应商','预估交付时间','是否安排','是否备好','备注','供应商标准交期（天数）',
    '原表安排记录',...partsColumns.slice(15,20),'采购订单号','履约状态','系统跟单人','原工作表','原表行号','核对事项']);
  assert.deepEqual(sheet.getRow(2).values.slice(1,17),[...part.slice(0,9),'林悦','供应甲',part[13],'否','是','备注',0]);
  assert.equal(sheet.autoFilter,'A1:AB3');
  assert.equal(sheet.getTables().length,0);
  assert.equal(sheet.getCell('H2').numFmt,'yyyy-mm-dd');
  assert.equal(sheet.getCell('L2').numFmt,'yyyy-mm-dd');
  for(const address of ['I2','P2','R2','S2','T2','U2','V2']) assert.equal(sheet.getCell(address).numFmt,'0.00');
  assert.equal(sheet.getCell('Q2').value,null);
  assert.deepEqual(sheet.getRow(2).values.slice(18,27),[2,10,12,8,0.625,'/','待安排','林悦','仓储-品牌市场']);
  assert.match(sheet.getCell('AB2').value,/疑似重复/);
  assert.equal(sheet.getCell('A4').border,undefined);
  assert.equal(sheet.getCell('AC2').border,undefined);
});
async function fixture(t) {
  const f = await appFixture(t, { fulfillmentOptions:{adminUserId:'demo-admin',today} });
  await seedDemo(f.db,USER_PASSWORD,today());
  const login = name=>f.login('demo-'+name, USER_PASSWORD);
  const get = (path,session)=>f.request('/fulfillment/'+path,{session});
  const post = (path,session,body)=>f.request('/fulfillment/'+path,{session,method:'POST',body});
  const board = async session => {
    const r=await get('dashboard',session);
    assert.equal(r.status,200,r.data?.error);
    return r.data;
  };
  return {f,get,post,board,login,admin:await login('admin')};
}

test('配件疑似重复按版本分组核对和撤回，同一文件重新导入再提示，恢复旧版保留原确认',async t=>{
  const {f,get,post,board,login,admin}=await fixture(t);
  const manager=await login('manager'), lin=await login('lin');
  const a=part.with(4,null), b=part.with(14,'是11.2').with(16,null);
  const raw=await oaFile(a,b,a,b);
  const upload=async ()=>{
    const form=new FormData();
    form.append('file',new Blob([raw]),'配件需求.xlsx');
    const draft=await f.request('/fulfillment/files/parts/preview',{session:admin,method:'POST',form});
    assert.equal(draft.status,200,draft.data?.error);
    assert.equal(draft.data.impact.parts.duplicate,4);
    const result=await post('files/parts/apply',admin,{token:draft.data.token});
    assert.equal(result.status,200,result.data?.error);
    return result.data.versionId;
  };
  const parts=async ()=>(await board(admin)).rows.filter(r=>r.isPartsOA);
  const groups=rows=>rows.map(r=>r.duplicateGroup);
  const business=rows=>rows.map(r=>[r.key,r.qty,r.status,r.reminderBatch,r.reminderTags]);
  const versionId=await upload();
  const original=await parts(), [first,second]=groups(original);
  assert.ok(original.every(r=>r.duplicate && typeof r.duplicateGroup==='string' && r.duplicateGroup));
  assert.notEqual(first,second);
  assert.deepEqual(groups(original),[first,second,first,second]);
  const accept={action:'acceptDuplicate',keys:[first,second],revision:(await board(admin)).revision};
  assert.equal((await post('resolve',lin,accept)).status,403);
  assert.equal((await post('resolve',manager,accept)).status,403);
  for(const keys of [['forged'],[first,original[1].key]]) {
    assert.equal((await post('resolve',admin,{...accept,keys})).status,409);
  }
  assert.ok((await parts()).every(r=>r.duplicate));
  const grant={id:'demo-manager',enabled:true,role:'manager',scenes:['parts'],grants:{},revision:accept.revision};
  assert.equal((await post('admin/accounts',admin,grant)).status,200);
  assert.equal((await post('resolve',admin,accept)).status,409);
  assert.equal((await post('resolve',manager,{...accept,revision:(await board(manager)).revision})).status,200);
  await f.restart();
  const marked=await parts();
  assert.deepEqual(business(marked),business(original));
  assert.deepEqual(groups(marked),groups(original));
  assert.ok(marked.every(r=>r.duplicate===false && r.duplicateAccepted===true && !/疑似重复/.test(r.issue)));
  assert.match(marked[0].issue,/物料编码/);
  const {count,messages}=(await get('admin/parts-reminders',admin)).data;
  assert.deepEqual([count,messages.length],[4,2]);
  assert.equal((await get('export?scene=parts&duplicate=1',admin)).status,422);
  const resolve=async action=>post('resolve',admin,{action,keys:[first],revision:(await board(admin)).revision});
  assert.equal((await resolve('acceptDuplicate')).status,409);
  assert.equal((await resolve('restoreDuplicate')).status,200);
  assert.deepEqual((await parts()).map(r=>r.duplicate),[true,false,true,false]);
  assert.equal((await resolve('acceptDuplicate')).status,200);
  assert.notEqual(await upload(),versionId);
  const changed=await parts();
  assert.deepEqual(business(changed),business(original));
  assert.ok(groups(changed).every(id=>id && !accept.keys.includes(id)));
  assert.ok(changed.every(r=>r.duplicate && !r.duplicateAccepted && /疑似重复/.test(r.issue)));
  assert.equal((await resolve('acceptDuplicate')).status,409);
  const {current}=(await get('files/parts/history',admin)).data;
  assert.equal((await post('files/parts/restore',admin,{versionId,revision:current.revision})).status,200);
  const restored=await parts();
  assert.deepEqual(groups(restored),groups(original));
  assert.ok(restored.every(r=>r.duplicateAccepted && !r.duplicate));
});

test('履约入口独立授权，旧账号开通和撤销不改变原权限，专用账号无资金权限',async t=>{
  const {f,get,post,login,admin,board} = await fixture(t);
  const original=await f.login('admin',ADMIN_PASSWORD);
  assert.equal((await get('dashboard')).status,401);
  assert.equal((await get('dashboard',original)).status,403);
  assert.equal((await get('admin',await login('manager'))).status,403);
  assert.equal((await get('admin',await login('lin'))).status,403);
  const fund=await f.newUser(original,'funds-read',['dashboard']);
  const p={id:fund.user.id,role:'manager',enabled:true,scenes:['b2b'],grants:{export:false}};
  const update = async body=>post('admin/accounts',admin,{revision:(await board(admin)).revision,...body});
  assert.equal((await update({...p,grants:{upload:['orders']}})).status,422);
  assert.equal((await update(p)).status,200);
  assert.deepEqual((await board(fund.session)).viewer.scenes,['b2b']);
  assert.equal((await get('export',fund.session)).status,403);
  assert.equal((await update({...p,enabled:false})).status,200);
  assert.equal((await get('dashboard',fund.session)).status,403);
  assert.equal((await f.request('/dashboard',{session:fund.session})).status,200);
  assert.equal((await update({role:'staff',scenes:['stock'],enabled:true,grants:{},username:'new-person',displayName:'测试跟单',password:USER_PASSWORD})).status,200);
  const initial=await f.login('new-person',USER_PASSWORD);
  assert.equal((await get('dashboard',initial)).status,403);
  const session=await f.request('/auth/password',{session:initial,method:'POST',body:{currentPassword:USER_PASSWORD,newPassword:CHANGED_PASSWORD}});
  assert.equal(session.status,200);
  assert.equal((await board(session)).rows.length,0);
  for (const path of ['/files','/dashboard','/users','/delivery/dashboard']) assert.equal((await f.request(path,{session})).status,403);
  assert.equal((await update({...p,id:'demo-admin'})).status,422);
});

test('同单可见范围、分工冲突、跨场景批量拒绝、补计及重启后保存',async t=>{
  const {f,post,board,login,admin}=await fixture(t);
  const lin=await login('lin'), xu=await login('xu'), manager=await login('manager');
  let data=await board(admin);
  assert.equal(data.rows.filter(r=>r.po==='PO-1260').length,2);
  const first=(await board(lin)).rows.filter(r=>r.po==='PO-1260');
  assert.deepEqual(first.map(r=>r.line),['1']);
  assert.deepEqual([first[0].toReceive,first[0].toStore,first[0].borrowed],[20,20,20]);
  assert.deepEqual((await board(xu)).rows.filter(r=>r.po==='PO-1260').map(r=>r.line),['2']);
  const key=po=>data.rows.find(r=>r.po===po).key;
  const assign={revision:data.revision,keys:[key('PO-1262')],action:'assign',ownerId:'demo-lin'};
  assert.equal((await post('resolve',lin,assign)).status,403);
  assert.equal((await post('resolve',manager,{...assign,keys:[key('PO-2333'),...assign.keys]})).status,403);
  assert.equal((await board(manager)).rows.find(r=>r.po==='PO-2333').unassigned,true);
  assert.equal((await post('resolve',admin,assign)).status,200);
  assert.equal((await post('resolve',admin,assign)).status,409);
  data=await board(admin);
  assert.equal(data.rows.find(r=>r.po==='PO-1264').conflict,true);
  assert.equal((await post('resolve',admin,{revision:data.revision,action:'adopt',keys:[key('PO-1264')]})).status,200);
  data=await board(admin);
  const originalOwner = data.rows.find(r=>r.po==='PO-1209').ownerId;
  assert.equal(originalOwner,'demo-xu');
  assert.equal(data.rows.find(r=>r.po==='PO-1209').assessmentPending,true);
  assert.equal((await post('resolve',admin,{revision:data.revision,action:'assess',keys:[key('PO-1209')],ownerId:'demo-lin'})).status,200);
  await f.restart();
  data=await board(await login('admin'));
  const find=po=>data.rows.find(r=>r.po===po);
  assert.equal(find('PO-1262').ownerId,'demo-lin');
  assert.equal(find('PO-1264').ownerId,'demo-lin');
  assert.equal(find('PO-1209').assessedId,'demo-lin');
  assert.equal(find('PO-1209').ownerId,originalOwner);
  assert.equal(find('PO-1209').assessmentPending,false);
});

test('全量上传常规履约总表、处理冲突并恢复，分工预览只统计常规行',async t=>{
  const {f,get,post,admin,board}=await fixture(t);
  const before=await board(admin);
  const find=data=>data.rows.find(r=>r.po==='PO-1262');
  const assign={revision:before.revision,action:'assign',keys:[find(before).key],ownerId:'demo-lin'};
  assert.equal((await post('resolve',admin,assign)).status,200);
  const form=new FormData();
  const progress=await excel(['采购总览',['采购订单号','行号','物料编码','跟单人','已发货数量'],
    ['PO-1262','1','WL-1004','徐宁',86]]);
  form.append('file',new Blob([progress]),'订单履约总表_V1.xlsx');
  const preview=await f.request('/fulfillment/files/stock/preview',{session:admin,method:'POST',form});
  assert.equal(preview.status,200,preview.data?.error);
  assert.ok(preview.data.missing.includes('PO-1260'));
  assert.equal(find(await board(admin)).reported,false);
  const apply=()=>post('files/stock/apply',admin,{token:preview.data.token});
  assert.equal((await apply()).status,200);
  assert.equal((await apply()).status,409);
  const after=await board(admin);
  const row=find(after);
  assert.deepEqual([row.ownerId,row.conflict,row.shipped,row.received,row.stored],['demo-lin',true,86,60,60]);
  assert.equal(preview.data.impact.unassigned,after.rows.filter(r=>r.scene==='stock' && r.unassigned).length);
  assert.deepEqual(after.projects,before.projects);
  assert.equal((await post('resolve',admin,{revision:after.revision,action:'keep',keys:[row.key]})).status,200);
  assert.equal(find(await board(admin)).conflict,false);
  const {current}= (await get('files/stock/history',admin)).data;
  const restore=await post('files/stock/restore',admin,{versionId:preview.data.previous.id,revision:current.revision});
  assert.equal(restore.status,200);
  const restored=await board(admin);
  assert.deepEqual([find(restored).ownerId,find(restored).reported],['demo-lin',false]);
  assert.equal(restored.rows.find(r=>r.po==='PO-1260').borrowed,20);
  const logs=(await get('admin',admin)).data.logs;
  assert.equal(logs[0].action,'恢复文件版本');
  assert.match(logs[0].detail,/订单履约总表 V/);
  assert.match(logs[1].detail,/林悦/);
});

test('2B 同名进度表按项目独立保存、替换、删除和恢复，保留分工及其他项目的旧表进度',async t=>{
  const {f,get,post,board,login,admin}=await fixture(t);
  const manager=await login('manager');
  const slot=async session=>(await get('files',session)).data.slots.find(s=>s.id==='b2b');
  const legacy=(await slot(admin)).current;
  assert.ok(legacy.id);
  const upload=async (rows,projectId,projectName,target)=>{
    const raw=await excel(['进度',['采购订单号','物料编码','生产进度','已发货数量'],...rows]);
    const form=new FormData();
    form.append('file',new Blob([raw]),'进度.xlsx');
    if(target) {
      form.append('fileId',target.fileId);
      form.append('revision',target.current.revision);
    }
    const preview=await f.request('/fulfillment/files/b2b/preview',{session:manager,method:'POST',form});
    assert.equal(preview.status,200,preview.data?.error);
    const {project,replacing,token}=preview.data;
    assert.deepEqual([project?.projectId,project?.projectName,replacing],[projectId,projectName,!!target]);
    const result=await post('files/b2b/apply',manager,{token});
    assert.equal(result.status,200,result.data?.error);
    return {raw,id:result.data.versionId};
  };
  const first=await upload([['PO-2301','WL-1002','待发货',0],['PO-2302','WL-1007','首批',12]],'P01','海岳');
  const second=await upload([['PO-2311','WL-1002','分批交付',68]],'P02','云舟');
  const files=await slot(admin);
  assert.equal(files.projects.length,2);
  const a=files.projects.find(p=>p.projectId==='P01'), b=files.projects.find(p=>p.projectId==='P02');
  assert.notEqual(a.fileId,b.fileId);
  assert.deepEqual([a.current.id,b.current.id],[first.id,second.id]);
  const checkBoard=async (session,order1,order2)=>{
    const {rows}=await board(session);
    const progress=po=>{
      const r=rows.find(r=>r.po===po);
      return [r.ownerId,r.reported,r.production,r.shipped];
    };
    assert.deepEqual(progress('PO-2301'),['demo-lin',...order1]);
    assert.deepEqual(progress('PO-2302'),['demo-xu',...order2]);
    assert.deepEqual(progress('PO-2311'),['demo-lin',true,'分批交付',68]);
    // 旧表中 P05 也叫云舟，不能随 P02 一起被覆盖。
    assert.deepEqual(progress('PO-2341'),['demo-lin',true,'生产完成',100]);
  };
  const missing=[false,'本次未填报',null];
  await checkBoard(manager,[true,'待发货',0],[true,'首批',12]);
  const replacement=await upload([['PO-2301','WL-1002','已发运',83]],'P01','海岳',a);
  await checkBoard(manager,[true,'已发运',83],missing);
  const current=(await slot(admin)).projects.find(p=>p.fileId===a.fileId).current;
  assert.equal(current.id,replacement.id);
  const remove={fileId:a.fileId,revision:current.revision};
  assert.equal((await post('files/b2b/delete',manager,remove)).status,403);
  const grant=async slots=>post('admin/accounts',admin,{revision:(await board(admin)).revision,
    id:'demo-manager',role:'manager',enabled:true,scenes:['b2b'],grants:{upload:['b2b','assignments'],delete:slots,export:true}});
  assert.equal((await grant(['assignments'])).status,422);
  assert.equal((await grant(['b2b'])).status,200);
  assert.equal((await post('files/b2b/delete',manager,remove)).status,200);
  await f.restart();
  const restarted=await login('admin');
  await checkBoard(restarted,missing,missing);
  const after=await slot(restarted);
  assert.deepEqual(after.current,legacy);
  assert.deepEqual(after.projects.find(p=>p.fileId===b.fileId),b);
  const deleted=after.projects.find(p=>p.fileId===a.fileId);
  assert.ok(!deleted.current.id);
  const history=await get('files/b2b/history?fileId='+a.fileId,restarted);
  assert.deepEqual(history.data.versions.map(v=>v.id),[replacement.id,first.id]);
  for(const {id,raw} of [first,second,replacement]) {
    assert.deepEqual((await get('files/b2b/'+id+'/download',restarted)).bytes,raw);
  }
  const restored=await post('files/b2b/restore',restarted,{fileId:a.fileId,versionId:first.id,revision:deleted.current.revision});
  assert.equal(restored.status,200,restored.data?.error);
  await checkBoard(restarted,[true,'待发货',0],[true,'首批',12]);
});

test('2B 项目人工确认后只计一次，电控固定人员自动交接',async t=>{
  const {post,board,login,admin}=await fixture(t);
  const manager=await login('manager');
  const data=await board(manager);
  assert.ok(data.rows.every(r=>r.scene==='b2b'));
  assert.equal(data.projects.find(p=>p.projectId==='P02').status,'采购完成');
  const pending=data.rows.find(r=>r.po==='PO-2399');
  assert.equal(pending.projectPending,true);
  const project={revision:data.revision,keys:[pending.key],action:'project',projectName:'云舟'};
  assert.equal((await post('resolve',manager,project)).status,422);
  assert.equal((await post('resolve',manager,{...project,projectId:'P02'})).status,200);
  const after=await board(manager);
  const active=after.projects.find(p=>p.projectId==='P02');
  assert.equal(active.status,'采购进行中');
  assert.equal(active.total,3);
  assert.equal((await post('admin/electric',admin,{revision:after.revision,id:'demo-xu'})).status,200);
  const shifted=await board(admin);
  assert.equal(shifted.rows.find(r=>r.po==='PO-4521').ownerId,'demo-xu');
  assert.equal(shifted.rows.find(r=>r.po==='PO-4500').ownerId,'demo-zhou');
  assert.equal(shifted.rows.find(r=>r.po==='PO-4521').assessedId,'demo-zhou');
});

test('导出按权限和筛选生效，复开检查空格边框、日期、前导零和数字精度',async t=>{
  const {get,login}=await fixture(t);
  const lin=await login('lin');
  const x=await get('export?scene=stock&q=po-1260',lin);
  assert.equal(x.status,200);
  const book=new ExcelJS.Workbook();await book.xlsx.load(x.bytes);
  const sheet=book.worksheets[0];
  assert.equal(sheet.rowCount,2);
  assertTableBorders(book);
  assert.ok(sheet.autoFilter);
  assert.equal(sheet.getCell('C2').value,'PO-1260');
  assert.equal(sheet.getCell('D2').value,'1');
  assert.equal(sheet.getCell('G2').numFmt,'yyyy-mm-dd');
  assert.equal(sheet.getCell('G2').value.toISOString().slice(0,10),'2026-12-20');
  assert.equal(sheet.getCell('K2').numFmt,'0.00');
  assert.equal(sheet.getCell('K2').value,100);
  assert.equal(sheet.getCell('K2').alignment.horizontal,'center');
  assert.equal(sheet.getCell('K2').fill.fgColor.argb,'FFFFFFFF');
  assert.equal(sheet.getCell('O2').value,null);
  assert.equal(sheet.getCell('A3').border,undefined);
  assert.equal((await get('export?scene=stock',await login('manager'))).status,422);
  const parts=await fulfillmentExport([{scene:'parts',po:'0007',code:'0012',qty:0},{scene:'parts',qty:12.345678}]);
  const check=await new ExcelJS.Workbook().xlsx.load(parts);
  assertTableBorders(check);
  assert.equal(check.worksheets[0].getCell('H2').value,'0012');
  assert.equal(check.worksheets[0].getCell('K2').value,0);
  assert.equal(check.worksheets[0].getCell('K3').value,12.345678);
});
