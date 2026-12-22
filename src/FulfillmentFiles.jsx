import React, { useState } from 'react';
import { api, download, useResource } from '../../../src/api.js';
import { Empty, ErrorNotice, Loading, Modal, Notice } from '../../../src/components.jsx';
import { SCENES, SLOTS } from '../shared/fulfillment.js';
import './fulfillment-files.css';

const base = '/fulfillment/files';
const titleOf = id => SLOTS.find(s => s.id === id)?.label;
const isDimension = item => item.dimension || item.id === 'assignments';
const versionName = data => data?.id ? 'V' + data.id + ' · ' + data.count + ' 行' : '尚未导入';
const impacts = { added: '新增', removed: '移出', transferred: '转交', unassigned: '待分配', conflicts: '分工冲突' };

function Preview({ data, submit, busy }) {
  const { previous, sheets, slot, impact, count } = data;
  const oa = impact?.parts;
  return <>
    <div className="fff-meta">{data.filename}<br/>读取工作表　{sheets.join('、')}</div>
    <div className="fff-comparison">
      <div>生效版本<strong>{versionName(previous)}</strong>{data.previousDates}</div>
      <div>本次全量替换<strong>{count} 行</strong>{data.dates}</div>
    </div>
    {count < previous.count && <Notice type="error">记录总数减少 {previous.count - count} 行，请检查是否上传了完整文件。</Notice>}
    {!!data.missingCount && <Notice type="error">新版未包含原来的 {data.missingCount} 张单据，请核对范围。
      <div>{data.missing.join('、')}{data.missingCount > data.missing.length && '…'}</div>
    </Notice>}
    {impact && <div className="fff-counts">{Object.entries(impacts).map(([key, name]) =>
      !(oa && ['unassigned','conflicts'].includes(key)) && <span key={key}>{name} <b>{impact[key] ?? 0}</b></span>)}</div>}
    {oa && <>
      <div className="fff-counts">
        <span>备货 OA <b>{oa.documents}</b> 张</span><span>已完成 <b>{oa.done}</b> 行</span>
        <span>待安排 <b>{oa.waiting}</b> 行</span><span>状态待核对 <b>{oa.check}</b> 行</span>
      </div>
      <div className="fff-meta">疑似重复 {oa.duplicate} 行，按原表逐行保留。未填采购跟单员 {oa.blankOwner} 行，已填但未匹配账号 {oa.unmatched} 行。</div>
    </>}
    {!!data.issueCount && <details open={!oa}><summary>有 {data.issueCount} 项需核对</summary>
      <ul>{data.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>
      {data.issueCount > data.warnings.length && <small>仅显示前 {data.warnings.length} 项</small>}
    </details>}
    <div className="fff-meta">确认后只替换「{titleOf(slot)}」，未包含的旧记录将不再计入本版。{oa ? '跟单员按表内姓名匹配已授权账号。' : '人工指派单独保留。'}</div>
    <div className="fff-actions"><button disabled={busy} className="primary" onClick={submit}>{busy ? '正在保存…' : '确认全量替换'}</button></div>
  </>;
}

function VersionList({ data, restore, save, busy }) {
  const [confirm, setConfirm] = useState(null);
  return <div>
    {data.versions.map(v => <div key={v.id} className="fff-version">
      <div><b>{versionName(v)}</b>　{v.id === data.current.id && <span className="fff-chip">当前生效</span>}
        <div>{v.filename}</div><small>{v.day} · {v.source} · {v.author}</small></div>
      <div className="fff-actions">
        {save && !!v.original && <button disabled={busy} onClick={() => save(v)}>下载原件</button>}
        {restore && v.id !== data.current.id && <button disabled={busy} onClick={() => setConfirm(v)}>恢复版本</button>}
      </div>
    </div>)}
    {confirm && <div className="fff-confirm">
      <p>恢复到 V{confirm.id} 后，此文件将按历史版本的 {confirm.count} 行重新计算。其他文件不受影响。</p>
      <div className="fff-actions"><button disabled={busy} onClick={() => setConfirm(null)}>取消</button>
        <button className="primary" disabled={busy} onClick={() => restore(confirm)}>确认恢复 V{confirm.id}</button></div>
    </div>}
  </div>;
}

function SyncList({ items, apply, busy }) {
  const [checked, setChecked] = useState(items.filter(item => item.token && !item.conflict).map(item => item.token));
  return <>
    <div className="fff-meta">仅从采购跟单进度同步到本系统。与手动上传版本有差异的表，需勾选后才会覆盖。</div>
    {items.map(item => <label key={item.slot} className="fff-sync">
      <input type="checkbox" disabled={busy || !item.token} checked={checked.includes(item.token)}
        onChange={e => setChecked(e.target.checked ? [...checked, item.token] : checked.filter(t => t !== item.token))} />
      <span>{titleOf(item.slot)}{item.bytes > 0 && <small>源表数据 {(item.bytes / 1048576).toFixed(2)} MiB</small>}
        {item.diff && <small>当前 {item.previous.count} 行 → 来源 {item.count} 行　新增 {item.diff.added} · 移出 {item.diff.removed}</small>}</span>
      <span className={item.conflict ? 'fff-attention' : ''}>{item.status}</span>
    </label>)}
    <div className="fff-actions"><button className="primary" disabled={busy || !checked.length} onClick={() => apply(checked)}>确认同步 {checked.length} 张表</button></div>
  </>;
}

export default function FulfillmentFiles({ viewer, onChange }) {
  const [refresh, setRefresh] = useState(0);
  const { data, error, loading } = useResource(base, refresh);
  const [tab, setTab] = useState(null);
  const [dialog, setDialog] = useState(null);
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState('');
  const [failure, setFailure] = useState(null);
  async function run(title, action) {
    setBusy(title);
    setMessage('');
    setFailure(null);
    try { await action(); }
    catch (e) { setFailure(e); }
    finally { setBusy(''); }
  }
  async function apply(url, body, result) {
    return run('正在更新数据…', async () => {
      await api(base + url, { method: 'POST', body });
      setDialog(null);
      setMessage(result);
      setRefresh(r => r + 1);
      onChange();
    });
  }
  function preview(slot, file) {
    if (!file) return;
    return run('正在检查 ' + file.name, async () => {
      const form = new FormData();
      form.append('file', file);
      const result = await api(base + '/' + slot.id + '/preview', { method: 'POST', body: form });
      setDialog({ title: slot.label + ' · 替换预览', kind: 'file', slot, result });
    });
  }
  function versions(slot) {
    return run('正在读取历史版本…', async () => {
      const result = await api(base + '/' + slot.id + '/history');
      setDialog({ title: slot.label + ' · 历史版本', kind: 'versions', slot, result });
    });
  }
  function sync() {
    return run('正在比对维度表…', async () => {
      const result = await api(base + '/sync', { method: 'POST', body: {} });
      setDialog({ title: '维度表同步预览', kind: 'sync', result });
    });
  }
  function save(slot, version) {
    return run('正在下载…', () => download(base + '/' + slot.id + '/' + version.id + '/download', version.filename));
  }
  if (error) return <ErrorNotice error={error}/>;
  if (!data) return <Loading/>;
  const groups = [data.slots.filter(item => !isDimension(item)), data.slots.filter(isDimension)];
  const active = tab ?? (groups[0].length ? 0 : 1);
  const slots = groups[active];
  const canSync = slots.some(item => item.actions.includes('sync'));
  const block = !!busy || loading;
  if (!data.slots.length) return <Empty title="当前账号没有可管理的文件"/>;
  return <section className="fff-files" aria-label="履约文件">
    <div className="fff-bar">
      <div className="fff-tabs">{['事实表', '维度表'].map((title, i) => <button key={title} aria-pressed={active === i}
        disabled={!groups[i].length} onClick={() => setTab(i)}>{title} <b>{groups[i].length}</b></button>)}</div>
      {canSync && <button className="primary" onClick={sync} disabled={block || !data.syncAvailable}>一键同步维度表</button>}
    </div>
    <div className="fff-meta">{active === 0 ? '各类文件独立全量更新，上传前请准备完整总表。支持 .xlsx 和 .xls，单个文件不超过 20 MB。'
      : '2B 订单跟单分工表由履约系统独立维护。其余维度表可按授权手动上传或同步。'}
      {canSync && !data.syncAvailable && ' 暂未接入维度表明细来源。'}</div>
    {!dialog && <><Notice>{busy || message}</Notice><ErrorNotice error={failure}/></>}
    <div className="fff-grid">
      {slots.map(slot => {
        const v = slot.current;
        const can = action => slot.actions.includes(action);
        const inputId = 'fff-upload-' + slot.id;
        return <article key={slot.id}>
          <div className="fff-top">
            <h3>{slot.label}</h3>
            <span className={v.id ? 'fff-chip' : 'fff-chip blank'}>{v.id ? v.source : '未上传'}</span>
          </div>
          <small>{slot.dimension ? '通用维度表' : slot.scenes.map(s => SCENES[s]).join(' · ')}</small>
          <div className="fff-info">
            <strong>{versionName(v)}</strong>
            {v.id && <span>{v.day} · {v.author}</span>}
          </div>
          <p className="fff-filename" title={v.filename}>{v.filename || '等待首份完整文件'}</p>
          <div className="fff-actions">
            {v.id && (can('restore') || can('download')) && <button disabled={block} onClick={() => versions(slot)}>历史版本</button>}
            {v.id && !!v.original && can('download') && <button disabled={block} onClick={() => save(slot, v)}>下载原件</button>}
            {can('upload') && <>
              <input id={inputId} hidden type="file" aria-label={'上传' + slot.label} accept=".xlsx,.xls" onChange={e => {
                const file = e.target.files[0]; e.target.value = ''; preview(slot, file);
              }}/>
              <button disabled={block} className="fff-upload" onClick={() => document.getElementById(inputId).click()}>
                {v.id ? '上传替换' : '上传文件'}</button>
            </>}
          </div>
        </article>;
      })}
    </div>
    {dialog && <Modal title={dialog.title} onClose={() => { if (!busy) { setDialog(null); setFailure(null); } }}>
      <div className="fff-dialog">
        <ErrorNotice error={failure}/>
        {dialog.kind === 'file' && <Preview busy={block} data={dialog.result} submit={() => apply('/' + dialog.slot.id + '/apply',
          { token: dialog.result.token }, dialog.slot.label + '已全量更新')}/>}
        {dialog.kind === 'versions' && <VersionList data={dialog.result} busy={block}
          restore={dialog.slot.actions.includes('restore') && (v => apply('/' + dialog.slot.id + '/restore',
            { versionId: v.id, revision: dialog.result.current.revision }, dialog.slot.label + '已恢复至 V' + v.id))}
          save={dialog.slot.actions.includes('download') && (v => save(dialog.slot, v))}/>}
        {dialog.kind === 'sync' && <SyncList busy={block} items={dialog.result.items}
          apply={tokens => apply('/sync/apply', { tokens }, '已同步 ' + tokens.length + ' 张维度表')}/>}
      </div>
    </Modal>}
  </section>;
}
