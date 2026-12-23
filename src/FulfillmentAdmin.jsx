import { useState } from 'react';
import { api, useResource } from '../../../src/api.js';
import { ErrorNotice, Loading, Modal, Notice, Empty } from '../../../src/components.jsx';
import { SCENES, ROLES, SLOTS, FILE_ACTIONS, canManageFile, supportsFileAction } from '../shared/fulfillment.js';
import './fulfillment-admin.css';

const toggle = (arr, value) => arr.includes(value) ? arr.filter(x => x !== value) : [...arr, value];

function AccountEditor({ person, close, save, busy }) {
  const [values, set] = useState({ ...person, role: person.role || 'staff', enabled: person.enabled ?? true, scenes: person.scenes || [], grants: person.grants || {} });
  const [error, setError] = useState(null);
  const patch = changes => set(v => ({ ...v, ...changes }));
  const grant = values.grants;
  function submit(e) {
    e.preventDefault();
    const { id, username, displayName, password, enabled, role, scenes } = values;
    const grants = { export: !!grant.export };
    for (const action of Object.keys(FILE_ACTIONS)) {
      grants[action] = SLOTS.filter(slot => canManageFile(values, slot) && supportsFileAction(slot, action) &&
        grant[action]?.includes(slot.id)).map(s => s.id);
    }
    save('accounts', { id, username, displayName, password, enabled, role, scenes, grants }).catch(setError);
  }
  return <Modal title={person.id ? '配置履约权限' : '新建履约专用账号'} onClose={close} wide>
    <form onSubmit={submit} className="fa-form">
      {person.id ? <div className="fa-who"><strong>{person.displayName}</strong>　{person.username}
        <label><input type="checkbox" checked={values.enabled} onChange={e => patch({ enabled: e.target.checked })}/> 开通履约访问</label></div>
        : <div className="fa-fields">{[['username','登录账号'],['displayName','跟单人姓名'],['password','初始密码']].map(([key, name]) =>
          <label key={key}>{name}<input required maxLength={key === 'username' ? 64 : 100} type={key === 'password' ? 'password' : 'text'} value={values[key] || ''}
            autoComplete={key === 'password' ? 'new-password' : 'off'} onChange={e => patch({ [key]: e.target.value })}/></label>)}</div>}
      {!person.id && <small>使用字母和数字组成的密码，至少 6 位。首次登录需修改密码。此账号不开放财务数据。</small>}
      {values.enabled ? <>
        <fieldset><legend>业务角色</legend>
          {['staff','manager'].map(role => <label key={role}><input type="radio" name="role" checked={values.role === role} onChange={() => patch({ role })}/>{ROLES[role]}</label>)}
        </fieldset>
        <fieldset><legend>{values.role === 'staff' ? '可参与分工的场景 · 仅查看本人负责的记录' : '可查看的业务场景'}</legend>
          {Object.entries(SCENES).map(([id, name]) => <label key={id}><input type="checkbox" checked={values.scenes.includes(id)} onChange={() => patch({ scenes: toggle(values.scenes, id) })}/>{name}</label>)}
        </fieldset>
        <label><input type="checkbox" checked={!!grant.export} onChange={() => patch({grants: {...grant, export: !grant.export}})}/>允许导出可见业务明细</label>
        {values.role === 'manager' && <>
          <small>只有能查看文件涉及的全部场景，才能勾选相应权限。缩小范围会同时移除不再适用的文件权限。</small>
          <div className="fa-table"><table><thead><tr><th>文件类型</th>{Object.values(FILE_ACTIONS).map(name => <th key={name}>{name}</th>)}</tr></thead>
            <tbody>{SLOTS.map(slot => <tr key={slot.id}><td>{slot.label}</td>
              {Object.entries(FILE_ACTIONS).map(([action, name]) => {
                const allowed = canManageFile(values,slot);
                return <td key={action}>{!supportsFileAction(slot, action) ? '—' : <input type="checkbox" disabled={!allowed}
                  title={allowed ? name : '需查看' + slot.scenes.map(s => SCENES[s]).join('、')} aria-label={slot.label + name}
                  checked={allowed && !!grant[action]?.includes(slot.id)}
                  onChange={() => patch({grants: {...grant,[action]:toggle(grant[action] || [],slot.id)}})}/>}</td>;
              })}</tr>)}</tbody></table></div>
        </>}
      </> : <Notice>保存后会撤销本人的履约访问权限。已有资金台账权限不受影响。</Notice>}
      <ErrorNotice error={error}/>
      <div className="fa-bottom"><button type="button" onClick={close}>取消</button>
        <button className="primary" disabled={busy || (values.enabled && !values.scenes.length)}>{busy?'正在保存…':values.enabled?'保存授权':'撤销履约访问'}</button></div>
    </form>
  </Modal>;
}

export default function FulfillmentAdmin({ onChange }) {
  const [revision, refresh] = useState(0);
  const {data,loading,error} = useResource('/fulfillment/admin',revision);
  const [editor, edit] = useState(null);
  const [busy,setBusy] = useState(false);
  const [query,search] = useState('');
  const [tab,select] = useState('accounts');
  const [electric,choose] = useState('');
  const [message,notify] = useState('');
  const [problem,report] = useState(null);
  async function save(action,body) {
    setBusy(true); report(null); notify('');
    try {
      await api('/fulfillment/admin/'+action,{ method:'POST',body:{ ...body, revision:data.revision } });
      edit(null); choose(''); refresh(n=>n+1); notify(action==='electric'?'在办订单已交接，历史记录保留原归属。':'履约账号设置已保存。'); onChange();
    } finally {setBusy(false);}
  }
  if (error) return <ErrorNotice error={error}/>;
  if (loading || !data) return <Loading/>;
  const fixed=data.users.find(u=>u.id===data.electricId);
  const people=data.users.filter(u=>[u.displayName,u.username].some(s=>s.toLowerCase().includes(query.toLowerCase().trim())));
  return <div className="fa-wrap">
    <div className="fa-tabs">{[['accounts','账号授权'],['electric','电控交接'],['log','操作记录']].map(([key,name])=>
      <button key={key} aria-pressed={tab===key} onClick={()=>{select(key);notify('');report(null);}}>{name}</button>)}</div>
    {message && <Notice>{message}</Notice>}<ErrorNotice error={problem}/>
    <section className="fa-card">
      {tab==='accounts' ? <>
        <div className="fa-bar"><input aria-label="搜索账号或姓名" placeholder="搜索账号或姓名" value={query} onChange={e=>search(e.target.value)}/>
          <button className="primary" onClick={()=>edit({})}>＋ 新建履约账号</button></div>
        <div className="fa-table"><table><thead><tr><th>姓名 / 账号</th><th>身份来源</th><th>业务角色</th><th>可用场景</th><th>履约状态</th><th>操作</th></tr></thead>
          <tbody>{people.map(u=><tr key={u.id}><td><strong>{u.displayName}</strong><small>{u.username}</small></td>
            <td>{u.dedicated?'履约专用':'资金台账'}</td><td>{ROLES[u.role] || '—'}</td>
            <td>{u.enabled ? u.scenes.length===4?'全部场景':u.scenes.map(s=>SCENES[s]).join('、') : '—'}</td>
            <td><span className={u.enabled?'fa-ok':'fa-off'}>{u.enabled?'已开通':u.active?'未开通':'已停用'}</span></td>
            <td>{u.role==='admin' || !u.active ? '—' : <button className="text-button" onClick={()=>edit(u)}>{u.enabled?'配置权限':'关联开通'}</button>}</td></tr>)}</tbody>
        </table>{!people.length && <Empty title="未找到匹配的账号"/>}</div>
      </> : tab==='electric' ? <div className="fa-electric"><h3>电控生产部固定跟单人</h3>
        <p>当前由 <strong>{fixed?.displayName || '待指定人员'}</strong> 跟进。交接后，新人接手新增和全部未完成订单，包括已收待入库的订单。已完成订单与历史考核归属保持不变。</p>
        <select value={electric} aria-label="选择电控跟单人" onChange={e=>choose(e.target.value)}><option value="">选择接手人员</option>
          {data.users.filter(u=>u.enabled&&u.role==='staff'&&u.scenes.includes('electric')&&u.id!==fixed?.id).map(u=>
            <option value={u.id} key={u.id}>{u.displayName} · {u.username}</option>)}</select>
        <button className="primary" disabled={busy || !electric} onClick={()=>save('electric',{id:electric}).catch(report)}>确认交接</button>
      </div> : <div className="fa-table"><table><thead><tr><th>日期</th><th>操作人</th><th>操作</th><th>详情</th></tr></thead>
        <tbody>{data.logs.map(l=><tr key={l.seq}><td>{l.day}</td><td>{l.actor}</td><td>{l.action}</td><td>{l.detail}</td></tr>)}</tbody>
      </table>{!data.logs.length && <Empty title="暂无操作记录"/>}</div>}
    </section>
    {editor && <AccountEditor person={editor} close={()=>edit(null)} save={save} busy={busy}/>}
  </div>;
}
