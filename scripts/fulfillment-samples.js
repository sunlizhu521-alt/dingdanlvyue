// Isolated, entirely synthetic, also used in the local integration checks.
import { hashPassword } from '../../auth.js';
import { buildFulfillment } from '../server/fulfillment-engine.js';
import { initializeAccess, saveAccess, fulfillmentAccounts } from '../server/fulfillment-access.js';
import { seedFiles } from '../server/fulfillment-files.js';
import { SCENES, SLOTS } from '../shared/fulfillment.js';

export const personas = [
  ['demo-admin','演示管理员','admin'], ['demo-manager','陆青','manager'], ['demo-lin','林悦','staff'],
  ['demo-xu','徐宁','staff'], ['demo-zhou','周川','staff'],
];
export function sampleFiles(today) {
  const day = n => new Date(Date.parse(today) + n * 86400000).toISOString().slice(0,10);
  const files = Object.fromEntries(SLOTS.map(s => [s.id, []]));
  const materials = ['抽屉式收纳盒','铝合金支架','防滑脚垫','折叠置物架','不锈钢挂钩','侧板组件','连接件','防尘保护套','控制板','开关电源','信号线束','电机组件'];
  const suppliers = ['青舟家居','松庭金属','源川塑业','景禾实业','新越五金','明澈电子','和光机电'];
  const base = { org:'示例采购中心', buyer:'陈澄' };
  function order(scene, no, line, material, qty, offset, received, stored, owner, options={}) {
    const po = 'PO-' + no;
    const code = 'WL-' + (1001 + material);
    const unit = ['件','套','个'][material % 3];
    const ref = { org:base.org, po, line:String(line), code };
    const supplier = suppliers[scene === 'electric' ? 5 + material%2 : material % 5];
    files.orders.push({ ...base, ...ref, supplier, unit, name:materials[material], qty, due:day(offset),
      department: {stock:'常规备货',electric:'电控生产部',b2b:'2B项目部'}[scene],
      closed:!!options.closed, projectId:options.id || '',projectName:options.name || '' });
    const event = (slot, n, prefix, shift) => {
      if (!n) return;
      files[slot].push({ ...ref, doc:prefix + '-' + no, docLine:ref.line, unit, qty:n,
        date:day(Math.min(0, offset + shift)) });
    };
    event('receipts',received,'SL',options.receiptDelay ?? -1);
    event('inbound',stored,'RK',options.storageDelay ?? 0);
    if (scene === 'b2b' && owner && line === 1) files.assignments.push({ po,org:base.org,owner });
    if (owner || scene !== 'stock') files[scene].push({ ...ref, owner:scene==='stock'?owner:'',
      production:received === qty ? '生产完成' : received > 0 ? '分批交付' : '排产中',
      shipped:received === 0 ? 0 : Math.min(qty, received + 20),
      expected:day(options.eta ?? offset), reason:options.reason || '', note:options.note || '' });
  }
  order('stock',1260,1,0,100,-2,80,60,'林悦',{reason:'尾批待发运',eta:2,note:'核实剩余 20 件到货安排'});
  order('stock',1260,2,1,60,4,30,30,'徐宁');
  files.stock.push({borrow:true,org:base.org,po:'PO-1260',line:'1',code:'WL-1001',qty:20,owner:'林悦',note:'展厅临时借入'});
  order('stock',1261,1,4,50,15,0,0,'林悦',{eta:18,reason:'供应商产线调整'});
  order('stock',1262,1,3,140,5,60,60,'');
  order('stock',1263,1,2,180,0,0,0,'徐宁');
  order('stock',1264,1,5,200,7,120,120,'林悦');
  order('stock',1265,1,4,90,12,0,0,'林悦');
  order('electric',4520,1,8,200,1,140,140,'',{eta:3,reason:'等待测试报告'});
  order('electric',4521,1,10,100,-1,100,80,'');
  order('electric',4522,1,9,350,6,100,100,'');
  order('electric',4523,1,11,60,20,0,0,'');
  for(let i=0;i<10;i++) {
    order('stock',1200+i,1,i%8,100,-18+i,100,100,i%2?'徐宁':'林悦',{receiptDelay:i===2?1:-1,storageDelay:i===2||i===4?2:0});
    order('electric',4500+i,1,8+i%4,80,-20+i,80,80,'',{receiptDelay:i===4?1:-1,storageDelay:i===4?2:0});
  }
  const projects = [['P01','海岳'],['P02','云舟'],['P03','星桥'],['P04','林间'],['P05','云舟']];
  for (const [i,[id,name]] of projects.entries()) {
    const opt = {id,name};
    const no = 2301 + i*10;
    order('b2b',no,1,1,100,-6,100,i===1 ? 80 : 100,'林悦',opt);
    order('b2b',no+1,1,6,50,-5,50,50,'徐宁',opt);
    if (i===0) order('b2b',no+2,1,1,60,-3,40,40,'徐宁',{...opt,eta:1});
    if (i===2) order('b2b',no+2,1,7,100,-2,80,80,'林悦',{...opt,closed:true});
    if (i===3) order('b2b',no+2,1,3,50,6,0,0,'',opt);
  }
  order('b2b',2399,1,6,60,9,0,0,'林悦',{name:'云舟'});
  for(let i=0;i<9;i++) {
    files.parts.push({ po:'SQ-0'+(25+i), line:'1', code:'PJ-0'+(i+1), name:['展示架','包装袋','防撞条'][i%3],
      owner:i%2?'徐宁':'林悦', unit:'个',qty:100+i*5,department:i%2?'仓库':'品牌市场部',
      applicant:i%2?'秦青':'赵新',due:day(i===0?5:i===1?4:-i),status:i===0||i===2?'进行中':i===1?'':'已完成' });
  }
  const products = [...new Map([...files.orders,...files.parts].map(r=>[r.code,r])).values()];
  files.category = products.map(r=>({code:r.code,sku:'SKU-'+r.code,brand:'青川',物料编码:r.code,品牌:'青川',SKU:'SKU-'+r.code}));
  files.buyers = products.filter(r=>r.supplier).map(r=>({code:r.code,buyer:base.buyer,supplier:r.supplier,物料编码:r.code,供应商名称:r.supplier,采购员:base.buyer}));
  return files;
}

export async function seedDemo(db, password, today) {
  initializeAccess(db);
  const hash=await hashPassword(password);
  const now=new Date().toISOString();
  for(const [id,displayName,role] of personas) {
    db.prepare('INSERT INTO users(id,username,display_name,password_hash,created_at,updated_at) VALUES(?,?,?,?,?,?)')
      .run(id,id,displayName,hash,now,now);
    if (role !== 'admin') saveAccess(db,'demo-admin',{id,role,enabled:true,
      scenes:role==='manager'?['b2b']:Object.keys(SCENES),
      grants:{export:true,upload:role==='manager'?['b2b','assignments']:[]} });
  }
  db.prepare("UPDATE ff_settings SET electric_id='demo-zhou'").run();
  const files=sampleFiles(today);
  seedFiles(db,files,today);
  const rows=buildFulfillment({files,users:fulfillmentAccounts(db,'demo-admin'),electricId:'demo-zhou',today});
  const record=db.prepare("INSERT INTO ff_history(line_key,day,owner) VALUES(?,?,?)");
  const past=new Date(Date.parse(today)-86400000*60).toISOString().slice(0,10);
  for (const r of rows) if(r.ownerId && r.po!=='PO-1209') record.run(r.key,past,r.ownerId);
  const conflict=rows.find(r=>r.po==='PO-1264');
  db.prepare("INSERT INTO ff_decisions(line_key,value) VALUES(?,?)").run(conflict.key,JSON.stringify({ownerId:'demo-xu'}));
  db.prepare("INSERT INTO ff_log(day,actor,action,detail) VALUES (?,?,?,?)").run(today,'演示管理员','导入模拟数据','四个场景的示例订单与分工');
  return files;
}
