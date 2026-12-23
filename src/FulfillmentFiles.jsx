import React, { useState } from 'react';
import { api, download, useResource } from '../../../src/api.js';
import { Empty, ErrorNotice, Loading, Modal, Notice } from '../../../src/components.jsx';
import { PARTS_HISTORY_LIMIT, SCENES, SLOTS } from '../shared/fulfillment.js';
import './fulfillment-files.css';

const base = '/fulfillment/files';
const titleOf = id => SLOTS.find(s => s.id === id)?.label;
const isDimension = item => item.dimension || item.id === 'assignments';
const projectText = project => [project.projectName, project.projectId].filter(Boolean).join(' · ');
const versionName = data => data?.id ? 'V' + data.id + ' · ' + data.count + ' 行' : '尚未导入';
const impacts = { added: '新增', removed: '移出', transferred: '转交', unassigned: '待分配', conflicts: '分工冲突' };

function Preview({ data, submit, busy }) {
  const { previous, sheets, slot, impact, count, project, replacing, token } = data;
  const expiring = slot === 'parts' && data.expiring?.length ? data.expiring : null;
  const oa = impact?.parts;
  const action = project ? (replacing ? '替换项目文件' : '新增项目文件') : '全量替换';
  return <>
    {project && <strong>项目　{projectText(project)}</strong>}
    <div className="fff-meta">{data.filename}<br/>读取工作表　{sheets.join('、')}</div>
    <div className="fff-comparison">
      <div>{project ? '当前项目文件' : '生效版本'}<strong>{versionName(previous)}</strong>{data.previousDates}</div>
      <div>本次{action}<strong>{count} 行</strong>{data.dates}</div>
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
    {project ? <div className="fff-meta">{replacing ? '确认后将替换本项目的完整进度表，旧版保留在历史版本中。' : '确认后将为本项目单独保存一份进度表。'}其他项目不受影响。</div>
      : <div className="fff-meta">确认后只替换「{titleOf(slot)}」，未包含的旧记录将不再计入本版。{oa ? '跟单员按表内姓名匹配已授权账号。' : '人工指派单独保留。'}</div>}
    {expiring && <Notice type="error">
      <strong>仅保留最近 {PARTS_HISTORY_LIMIT} 次上传。确认更新后，以下最早版本将被移除，无法再下载原件或恢复。</strong>
      {expiring.map(v => <div key={v.id}>V{v.id}{v.filename && ' · ' + v.filename}</div>)}
    </Notice>}
    <div className="fff-actions"><button disabled={busy} className="primary"
      onClick={() => submit(expiring ? { token, expireIds: expiring.map(v => v.id) } : { token })}>
      {busy ? '正在保存…' : expiring ? '确认更新并移除最早版本' : '确认' + action}
    </button></div>
  </>;
}

function VersionList({ data, restore, save, busy, legacy }) {
  const [confirm, setConfirm] = useState(null);
  return <div>
    {data.versions.map(v => <div key={v.id} className="fff-version">
      <div><b>{versionName(v)}</b>　{v.id === data.current.id && <span className="fff-chip">{legacy ? '旧版总表' : '当前生效'}</span>}
        <div>{v.filename}</div><small>{data.id === 'parts' && v.source === '上传'
          ? `上传人 ${v.author} · ${v.uploadedAt || v.day}` : `${v.day} · ${v.source} · ${v.author}`}</small></div>
      <div className="fff-actions">
        {save && !!v.original && <button disabled={busy} onClick={() => save(v)}>下载原件</button>}
        {restore && v.id !== data.current.id && <button disabled={busy} onClick={() => setConfirm(v)}>恢复版本</button>}
      </div>
    </div>)}
    {confirm && restore && <div className="fff-confirm">
      <p>恢复到 V{confirm.id} 后，此文件将按历史版本的 {confirm.count} 行重新计算。其他文件不受影响。</p>
      <div className="fff-actions"><button disabled={busy} onClick={() => setConfirm(null)}>取消</button>
        <button className="primary" disabled={busy} onClick={() => restore(confirm)}>确认恢复 V{confirm.id}</button></div>
    </div>}
  </div>;
}

function FileUpload({ slot, busy, preview }) {
  const inputId = 'fff-upload-' + slot.id;
  const parts = slot.id === 'parts';
  return <>
    <input id={inputId} hidden type="file" aria-label={'上传' + slot.label} accept=".xlsx,.xls" disabled={busy} onChange={e => {
      const file = e.target.files[0]; e.target.value = '';
      if (!file) return;
      const form = new FormData();
      form.set('file', file);
      preview(slot, form);
    }}/>
    <button disabled={busy} className={parts ? 'primary' : 'fff-upload'} onClick={() => document.getElementById(inputId).click()}>
      {parts ? '上传总表' : slot.current.id ? '上传替换' : '上传文件'}</button>
  </>;
}

function PartsFiles({ slot, busy, save, apply }) {
  const { actions, current } = slot;
  if (!current.id) return <Empty title="尚未上传配件需求总表"/>;
  const history = (actions.includes('restore') || actions.includes('download')) && slot.versions?.length;
  return <section className="ff-card fff-parts">
    <h2>{history ? '最近上传' : '当前总表'}</h2>
    <VersionList data={history ? slot : { ...slot, versions: [current] }} busy={busy}
      restore={actions.includes('restore') && (v => apply('/parts/restore',
        { versionId: v.id, revision: current.revision }, slot.label + '已恢复至 V' + v.id))}
      save={actions.includes('download') && (v => save(slot, v))}/>
  </section>;
}

function ProjectUpload({ project, busy, submit }) {
  return <form className="fff-project-upload" onSubmit={event => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    if (project) {
      form.set('fileId', project.fileId);
      form.set('revision', project.current.revision);
    } else {
      for (const field of ['projectId', 'projectName']) {
        const value = form.get(field).trim();
        if (value) form.set(field, value);
        else form.delete(field);
      }
    }
    submit(form);
  }}>
    {project ? <div className="fff-meta">将替换「{project.current.filename}」。请选择该项目完整的进度表。</div>
      : <>
        <div className="fff-meta">系统会根据进度表和采购订单识别项目。无法识别时，请至少填写项目编号或项目名称。</div>
        <div className="fff-project-fields">
          <label>项目编号<input name="projectId" placeholder="选填" maxLength={160} disabled={busy}/></label>
          <label>项目名称<input name="projectName" placeholder="选填" maxLength={160} disabled={busy}/></label>
        </div>
      </>}
    <label>2B 订单进度表<input type="file" name="file" accept=".xlsx,.xls" required disabled={busy}/></label>
    <div className="fff-actions"><button className="primary" disabled={busy}>{busy ? '正在检查…' : '预览文件'}</button></div>
  </form>;
}

function ProjectFiles({ slot, active, busy, versions, save, manage }) {
  const deleted = (slot.projects || []).filter(p => !p.current.id);
  const can = action => slot.actions.includes(action);
  const history = can('restore') || can('download');
  const legacy = slot.current;
  function card(project) {
    const v = project.current;
    return <article key={project.fileId} aria-label={projectText(project)}>
      <div className="fff-top">
        <h3>{project.projectName || '项目 ' + project.projectId}</h3>
        <span className={v.id ? 'fff-chip' : 'fff-chip blank'}>{v.id ? '当前生效' : '已删除'}</span>
      </div>
      <small>{project.projectName ? '项目编号　' + (project.projectId || '未提供') : '未提供项目名称'}</small>
      {v.id && <>
        <div className="fff-info"><strong>{versionName(v)}</strong><span>{v.day} · {v.author} 上传</span></div>
        <p className="fff-filename" title={v.filename}>{v.filename}</p>
      </>}
      <div className="fff-actions">
        {history && <button disabled={busy} onClick={() => versions(slot, project)}>历史版本</button>}
        {!!v.original && can('download') && <button disabled={busy} onClick={() => save(slot, v)}>下载原件</button>}
        {v.id && can('upload') && <button disabled={busy} className="fff-upload" onClick={() => manage('upload', project)}>替换文件</button>}
        {v.id && can('delete') && <button disabled={busy} className="fff-delete" onClick={() => manage('delete', project)}>删除</button>}
      </div>
    </article>;
  }
  return <>
    {active.length ? <div className="fff-grid">{active.map(card)}</div> : <Empty title="暂无生效的 2B 项目文件"/>}
    {legacy.id && <div className="fff-legacy">
      <strong>旧版总表 · 只读</strong>
      <div className="fff-meta">{legacy.filename} · {versionName(legacy)} · {legacy.day} · {legacy.author}<br/>
        只有从未上传独立文件的项目继续使用此表。删除项目文件后不会自动恢复使用旧版总表。</div>
      {history && <div className="fff-actions">
        <button disabled={busy} onClick={() => versions(slot)}>历史版本</button>
        {!!legacy.original && can('download') && <button disabled={busy} onClick={() => save(slot, legacy)}>下载原件</button>}
      </div>}
    </div>}
    {!!deleted.length && history && <details className="fff-deleted">
      <summary>已删除的项目文件（{deleted.length}）</summary>
      <div className="fff-grid">{deleted.map(card)}</div>
    </details>}
  </>;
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

export default function FulfillmentFiles({ refreshKey, onChange, initialSlot }) {
  const { data, error, loading } = useResource(base, refreshKey);
  const [tab, setTab] = useState(initialSlot === 'parts' ? 3 : initialSlot === 'b2b' ? 2 : null);
  const [dialog, setDialog] = useState(null);
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState('');
  const [failure, setFailure] = useState(null);
  async function run(title, action) {
    setBusy(title);
    setMessage('');
    setFailure(null);
    try { await action(); }
    catch (e) {
      setFailure(e);
      if (e.status === 409 && (dialog?.slot ?? parts)?.id === 'parts') {
        setDialog(null);
        onChange();
      }
    }
    finally { setBusy(''); }
  }
  async function apply(url, body, result) {
    return run('正在更新数据…', async () => {
      await api(base + url, { method: 'POST', body });
      setDialog(null);
      setMessage(result);
      onChange();
    });
  }
  function preview(slot, form, project) {
    const file = form.get('file');
    return run('正在检查 ' + file.name, async () => {
      const result = await api(base + '/' + slot.id + '/preview', { method: 'POST', body: form });
      const targetId = result.fileId ?? result.project?.fileId;
      if (slot.id === 'b2b' && (!result.project || result.replacing !== !!project ||
          (project && targetId != null && targetId !== project.fileId))) {
        throw new Error('未能确认项目文件，请刷新后重新上传。');
      }
      const title = slot.label + (result.project && !result.replacing ? ' · 新增预览' : ' · 替换预览');
      setDialog({ title, kind: 'file', slot, result });
    });
  }
  function versions(slot, project) {
    return run('正在读取历史版本…', async () => {
      const result = await api(base + '/' + slot.id + '/history' + (project ? '?fileId=' + project.fileId : ''));
      const legacy = slot.id === 'b2b' && !project;
      const title = (legacy ? '2B 旧版总表' : slot.label) + ' · 历史版本';
      setDialog({ title, kind: 'versions', slot, result, project, legacy });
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
  if (!data.slots.length) return <Empty title="当前账号没有可管理的文件"/>;
  const groups = [data.slots.filter(item => !['b2b', 'parts'].includes(item.id) && !isDimension(item)),
    data.slots.filter(isDimension), data.slots.filter(item => item.id === 'b2b'), data.slots.filter(item => item.id === 'parts')];
  const active = groups[tab]?.length ? tab : groups.findIndex(group => group.length);
  const slots = groups[active];
  const parts = active === 3 ? slots[0] : null;
  const b2b = groups[2][0];
  const projects = b2b?.projects?.filter(p => p.current.id) || [];
  const canAdd = active === 2 && b2b.projects && b2b.actions.includes('upload');
  const canSync = slots.some(item => item.actions.includes('sync'));
  const block = !!busy || loading;
  function manage(kind, project) {
    const title = kind === 'delete' ? '删除 2B 订单文件' : project ? '替换 2B 订单文件' : '新增 2B 订单文件';
    setMessage('');
    setFailure(null);
    setDialog({ kind, title, slot: b2b, project });
  }
  function close() {
    if (busy) return;
    setDialog(null);
    setFailure(null);
    if (failure?.status === 409) onChange();
  }
  return <section className="fff-files" aria-label="履约文件">
    <div className="fff-bar">
      <div className="fff-tabs">{['事实表', '维度表', '2B 订单文件', titleOf('parts')].map((title, i) => <button key={title} aria-pressed={active === i}
        disabled={!groups[i].length} onClick={() => setTab(i)}>{title} {i !== 3 && <b>{i === 2 ? projects.length : groups[i].length}</b>}</button>)}</div>
      {canSync && <button className="primary" onClick={sync} disabled={block || !data.syncAvailable}>一键同步维度表</button>}
      {canAdd && <button className="primary" disabled={block} onClick={() => manage('upload')}>新增项目文件</button>}
      {parts && parts.actions.includes('upload') && <FileUpload slot={parts} busy={block} preview={preview}/>}
    </div>
    <div className="fff-meta">{[
      '各类文件独立全量更新，上传前请准备完整总表。支持 .xlsx 和 .xls，单个文件不超过 20 MB。',
      '2B 订单跟单分工表由履约系统独立维护。其余维度表可按授权手动上传或同步。',
      '2B 订单进度表按项目保存，每个项目一份。' + (canAdd ? '更新已有项目时，请在对应文件上选择「替换文件」。支持 .xlsx 和 .xls，单个文件不超过 20 MB。' : ''),
      `每次上传完整总表，确认后全量更新。仅保留最近 ${PARTS_HISTORY_LIMIT} 次成功上传的文件，含当前生效版本。支持 .xlsx 和 .xls，单个文件不超过 20 MB。`
    ][active]}
      {canSync && !data.syncAvailable && ' 暂未接入维度表明细来源。'}</div>
    {!dialog && <><Notice>{busy || message}</Notice><ErrorNotice error={failure}/></>}
    {parts ? <PartsFiles key={refreshKey} slot={parts} busy={block} save={save} apply={apply}/> :
    active === 2 ? <ProjectFiles slot={b2b} active={projects} busy={block} versions={versions} save={save} manage={manage}/> :
    <div className="fff-grid">
      {slots.map(slot => {
        const v = slot.current;
        const can = action => slot.actions.includes(action);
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
            {can('upload') && <FileUpload slot={slot} busy={block} preview={preview}/>}
          </div>
        </article>;
      })}
    </div>}
    {dialog && <Modal key={dialog.kind} title={dialog.title} onClose={close}>
      <div className="fff-dialog">
        <ErrorNotice error={failure}/>
        {dialog.project && <strong>项目　{projectText(dialog.project)}</strong>}
        {dialog.kind === 'upload' && <ProjectUpload project={dialog.project} busy={block}
          submit={form => preview(dialog.slot, form, dialog.project)}/>}
        {dialog.kind === 'delete' && <>
          <div className="fff-meta">{dialog.project.current.filename}　{versionName(dialog.project.current)}</div>
          <div>删除后，系统将停止使用这份进度表，其他项目不受影响。历史版本仍可恢复。{dialog.slot.current.id && '系统不会自动恢复使用旧版总表。'}</div>
          <div className="fff-actions">
            <button disabled={block} onClick={close}>取消</button>
            <button disabled={block} className="fff-delete" onClick={() => apply('/b2b/delete',
              { fileId: dialog.project.fileId, revision: dialog.project.current.revision },
              '已删除项目文件「' + projectText(dialog.project) + '」')}>确认删除</button>
          </div>
        </>}
        {dialog.kind === 'file' && <Preview busy={block} data={dialog.result} submit={body => apply('/' + dialog.slot.id + '/apply',
          body, dialog.result.project
            ? (dialog.result.replacing ? '已替换' : '已新增') + '项目文件「' + projectText(dialog.result.project) + '」'
            : dialog.slot.label + '已全量更新')}/>}
        {dialog.kind === 'versions' && <VersionList data={dialog.result} busy={block} legacy={dialog.legacy}
          restore={!dialog.legacy && dialog.slot.actions.includes('restore') && (v => apply('/' + dialog.slot.id + '/restore',
            { fileId: dialog.project?.fileId, versionId: v.id, revision: dialog.result.current.revision },
            (dialog.project ? projectText(dialog.project) : dialog.slot.label) + '已恢复至 V' + v.id))}
          save={dialog.slot.actions.includes('download') && (v => save(dialog.slot, v))}/>}
        {dialog.kind === 'sync' && <SyncList busy={block} items={dialog.result.items}
          apply={tokens => apply('/sync/apply', { tokens }, '已同步 ' + tokens.length + ' 张维度表')}/>}
      </div>
    </Modal>}
  </section>;
}
