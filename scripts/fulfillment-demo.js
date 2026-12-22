// Local-only disposable walkthrough. This script is never imported by the production app.
import express from 'express';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { openDatabase } from '../../db.js';
import { createApp } from '../../app.js';
import { businessDay } from '../server/fulfillment.js';
import { API_PATH } from '../../../shared/constants.js';
import { FULFILLMENT_PATH } from '../shared/fulfillment.js';
import { personas, seedDemo } from './fulfillment-samples.js';

if (process.env.NODE_ENV === 'production') throw Error('模拟环境不能用于正式服务');
if (!existsSync(new URL('../../../dist/index.html',import.meta.url))) throw Error('请先运行 npm run build');
const port = Number(process.env.FF_DEMO_PORT || 4318);
const origin = 'http://127.0.0.1:' + port;
const db = openDatabase(':memory:');
const password = 'Demo' + randomUUID();
const today = businessDay();
const files = await seedDemo(db, password, today);
const dimension = {
  category: files.category.map(r=>({...r,brand:'云禾',品牌:'云禾'})),
  buyers: files.buyers, warehouses:[{仓库名称:'杭州中转仓',仓库编码:'HZ01',组织:'示例采购中心'}],
  locations:[{仓库编码:'HZ01',物料编码:'WL-1001',事业部:'家居'}],
  lingxing:[{code:'WL-1001',sku:'SKU-WL-1001',物料编码:'WL-1001',SKU:'SKU-WL-1001'}],
  warehouseMap:[{金蝶仓库名称:'杭州中转仓',领星仓库名称:'杭州仓'}],
  domestic:[{sku:'SKU-WL-1001',SKU:'SKU-WL-1001',brand:'云禾',品牌:'云禾'}],
};
const preview = express();
preview.use((req,res,next) => {
  if (req.get('host') !== '127.0.0.1:'+port || req.get('origin') && req.get('origin') !== origin) return res.sendStatus(403);
  res.set('Cache-Control','no-store');
  res.set('X-Frame-Options','SAMEORIGIN');
  next();
});
preview.get('/', (_req,res) => res.type('html').send(`<!doctype html><html lang="zh-CN">
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>履约订单跟进 · 本地演示</title>
<style>*{box-sizing:border-box}body{margin:0;background:#f5f8fc;font:13px system-ui;color:#214954}aside{height:40px;display:flex;align-items:center;justify-content:center;gap:16px;background:#e1f1f2;color:#1d5962;border-bottom:1px solid #c4e0e3}
select{border:1px solid #bdd4d6;border-radius:6px;color:#184853;font:inherit;background:white;padding:3px 8px}
iframe{width:100%;height:calc(100dvh - 40px);display:block;border:none}#message{padding:20px;color:#94371b}
@media(max-width:660px){aside{gap:8px;font-size:12px}small{display:none}}</style>
<aside><b>本地演示</b><small>仅使用模拟数据，重启后重置</small>
<label>查看身份 <select id="role">${personas.map(([id,name,role])=>'<option value="'+id+'">'+(role==='manager'?'2B 负责人':role==='admin'?name:'跟单人 · '+name)+'</option>').join('')}</select></label></aside>
<main id="stage"></main><script>
const stage=document.getElementById('stage'), select=document.getElementById('role');
async function switchRole(){
  select.disabled=true;
  try {
    const prior=await fetch('${API_PATH}/auth/session');
    if(prior.ok){
      const {csrfToken}=await prior.json();
      await fetch('${API_PATH}/auth/logout',{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':csrfToken},body:'{}'});
    }
    const result=await fetch('${API_PATH}/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({persona:select.value})});
    if(!result.ok)throw Error('未能切换演示角色，请稍后刷新页面。');
    const frame=document.createElement('iframe');frame.title='履约订单跟进';frame.src='${FULFILLMENT_PATH}/';stage.replaceChildren(frame);
  }catch(e){stage.textContent=e.message}finally{select.disabled=false;}
}
select.onchange=switchRole; switchRole();
</script></html>`));
// Only synthetic identities in this process's in-memory database use the role picker.
preview.post(API_PATH+'/auth/login', express.json(),(req,res,next)=>{
  if(req.body?.persona && personas.some(([id])=>id===req.body.persona)) req.body = {username:req.body.persona,password};
  next();
});
preview.use(createApp({db, publicOrigin:origin, fulfillmentOptions:{
  adminUserId:'demo-admin', demo:true, today:()=>today, syncSource:async id=>dimension[id] || [],
}}));
const server=preview.listen(port,'127.0.0.1').once('listening',()=>console.log('履约订单跟进本地演示 '+ origin + '/'));
function stop(){ server.close(()=>db.close()); server.closeAllConnections(); }
process.on('SIGTERM',stop);process.on('SIGINT',stop);
