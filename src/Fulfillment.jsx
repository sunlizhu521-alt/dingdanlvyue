import { useEffect, useMemo, useState } from 'react';
import { FILE_ACTIONS, PARTS_DETAIL_COLUMNS, PARTS_LIST_COLUMNS, partsDuplicateGroups, partsListValue, ROLES, SCENES } from '../shared/fulfillment.js';
import { matchesFilters, PARTS_FILTERS } from '../shared/fulfillment-filter.js';
import { api, download, queryString, useResource } from '../../../src/api.js';
import { Empty, ErrorNotice, Loading, Modal, Notice, Pager } from '../../../src/components.jsx';
import FulfillmentFiles from './FulfillmentFiles.jsx';
import FulfillmentAdmin from './FulfillmentAdmin.jsx';
import PartsReminders from './PartsReminders.jsx';
import './fulfillment.css';

const pages = { board: '履约总览', tasks: '跟进清单', ...SCENES, exceptions: '异常管理', files: '文件管理', admin: '账号与权限', reminders: '钉钉提醒' };
const batches = { arrange: '未安排', prepare: '已安排未备好' };
const alerts = [
  ['已逾期', 'late', 'red'], ['7天内到期', 'calendar', 'gold'], ['预计延期', 'risk', 'orange'],
  ['待入库', 'inbound', 'teal'], ['待核对', 'review', 'purple'],
];
const reviewLabels = { assign: '待分配', conflict: '分工冲突', project: '项目待核对', assess: '考核待补计', source: '数据核对' };
const sceneColors = { stock: 'teal', electric: 'blue', b2b: 'purple', parts: 'gold' };
const icons = {
  reminders: 'M5 10a7 7 0 0 1 14 0c0 4 2 5 2 7H3c0-2 2-3 2-7M10 20a2.5 2.5 0 0 0 4 0',
  board: 'M3 3h7v8H3zM14 3h7v5h-7zM3 15h7v6H3zM14 12h7v9h-7z',
  tasks: 'M4 5l1.5 1.5L8 3.7M11 5h10M4 12l1.5 1.5L8 10.7M11 12h10M4 19l1.5 1.5L8 17.7M11 19h10',
  stock: 'M3 7l9-5 9 5v10l-9 5-9-5zM3 7l9 5 9-5M12 12v10M7.5 4.5l9 5v4',
  electric: 'M5 5h14v14H5zM9 9h6v6H9zM9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3M19 9h3m-3 6h3',
  b2b: 'M3 7h18v13H3zM8 7V4h8v3M3 12q9 3 18 0M10 12v3h4v-3',
  parts: 'M3 4h7v7H3zM14 4h7v7h-7zM3 15h7v6H3zM14 18h7m-3.5-3.5v7',
  exceptions: 'M12 3l10 17H2zM12 9v4.5M12 17h.01',
  files: 'M3 8V4h7l2 3h9v13H3zM3 10h18',
  admin: 'M15 21a6.5 6.5 0 00-13 0M12 7a3.5 3.5 0 11-7 0 3.5 3.5 0 017 0M16 4a3.5 3.5 0 010 6.8M17 14.5a6.5 6.5 0 015 6.5',
  late: 'M21 12a9 9 0 11-18 0 9 9 0 0118 0M12 6.5V12l3.5 2',
  calendar: 'M3 5h18v16H3zM3 10h18M8 3v4m8-4v4M8 14h1m3 0h1m3 0h1M8 17h1m3 0h1',
  risk: 'M3 18l6-6 4 4 8-10m-7 0h7v7',
  inbound: 'M3 20V9l9-6 9 6v11H3zM12 9v7m-3-3 3 3 3-3',
  review: 'M17 10a7 7 0 11-14 0 7 7 0 0114 0M15 15l6 6M7 10l2 2 4-4',
  arrow: 'M5 12h14m-5-5 5 5-5 5',
  next: 'M9 5l7 7-7 7',
  refresh: 'M20 4v6h-6M4 20v-6h6M5 9a8 8 0 0115-1M4 16a8 8 0 0015-1',
  search: 'M17 10a7 7 0 11-14 0 7 7 0 0114 0M15 15l6 6',
  download: 'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
  menu: 'M3 6h18M3 12h18M3 18h18',
  logout: 'M10 4H4v16h6M9 12h12m-5-5 5 5-5 5',
};

function Icon({ name, size = 18 }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round"><path d={icons[name]} /></svg>;
}
const num = n => Number.isFinite(n) ? n.toLocaleString('zh-CN', { maximumFractionDigits: 6 }) : '—';
const qty = (n, unit) => Number.isFinite(n) ? num(n) + (unit ? ' ' + unit : '') : '—';
const pct = (n, total) => total > 0 && Number.isFinite(n) ? num(Math.round(n / total * 1000) / 10) + '%' : '暂无数据';
const field = value => value === '' || value == null ? '—' : value;
const searchMatch = (r, q) => matchesFilters(r, { q });
const followUpName = r => r.owner || (r.isPartsOA && r.sourceOwner) || '待分配';
const projectText = p => [p.projectName, p.projectId].filter(Boolean).join(' · ') || '项目待核对';
const pending = r => !r.ambiguous && ['stock', 'b2b'].includes(r.scene);
const visibleTask = t => t.tags.length > 0;

function reviews({ rows, issues = [] }) {
  const result = { assign: [], conflict: [], project: [], assess: [], source: [] };
  const orders = new Set();
  for (const r of rows) {
    const byOrder = r.scene === 'b2b';
    if (!byOrder || !orders.has(r.poKey)) {
      if (pending(r) && r.unassigned) result.assign.push(r);
      if (pending(r) && r.conflict) result.conflict.push(r);
      if (byOrder && !r.ambiguous && r.projectPending) result.project.push(r);
      if (byOrder) orders.add(r.poKey);
    }
    if (!r.ambiguous && r.assessmentPending) result.assess.push(r);
    if (r.issue || r.ambiguous || (r.unassigned && !pending(r))) result.source.push(r);
  }
  result.source.push(...issues);
  return result;
}

export default function Fulfillment({ user, onLogout, onPassword, loggingOut, sessionError }) {
  const [version, setVersion] = useState(0);
  const [location, setLocation] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    const initialSlot = params.get('files');
    if (['b2b','parts'].includes(initialSlot)) return { page:'files', initialSlot };
    const batch = params.get('parts');
    return Object.hasOwn(batches, batch) ? { page: 'parts', batch } : {};
  });
  const [expanded, setExpanded] = useState(false);
  const { data, loading, error } = useResource('/fulfillment/dashboard', version);
  const exceptions = useMemo(() => data && reviews(data), [data]);
  const reload = () => setVersion(v => v + 1);
  const navigate = (page, options = {}) => {
    setLocation({ page, ...options });
    setExpanded(false);
    window.scrollTo(0, 0);
    document.getElementById('ff-main')?.focus({ preventScroll: true });
  };
  const viewer = !error && data?.viewer;
  const personal = viewer?.role === 'staff';
  const files = Object.keys(FILE_ACTIONS).some(g => viewer?.grants[g]?.length);
  const groups = viewer ? [
    ['工作台', ['board', 'tasks']],
    ['业务场景', Object.keys(SCENES).filter(k => viewer.scenes.includes(k))],
    ['管理', [!personal && 'exceptions', files && 'files', viewer.role === 'admin' && 'reminders', viewer.role === 'admin' && 'admin'].filter(Boolean)],
  ] : [];
  const page = groups.some(([, keys]) => keys.includes(location.page)) ? location.page : personal ? 'tasks' : 'board';
  const isBusiness = Object.hasOwn(SCENES, page);
  const name = user.displayName || user.username;
  const counts = viewer && { tasks: data.tasks.filter(visibleTask).length, exceptions: Object.values(exceptions).reduce((s, items) => s + items.length, 0) };
  return <div className="fulfill ff-shell">
    <a href="#ff-main" className="skip-link">跳至主要内容</a>
    <aside className="ff-rail">
      <div className="ff-brand">
        <svg aria-hidden="true" width="35" height="35" viewBox="0 0 36 36">
          <rect width="36" height="36" rx="10" fill="#28c4bb" />
          <path d="M9 10h18M9 17h10M9 24h5m5-2 3 3 6-7" stroke="#fff" strokeWidth="2.7" fill="none" strokeLinecap="round" strokeLinejoin="round"/>
        </svg>
        <strong>履约订单跟进</strong>
        <button aria-label="切换导航" aria-expanded={expanded} aria-controls="ff-links" onClick={() => setExpanded(!expanded)}><Icon name="menu" size={22} /></button>
      </div>
      <div id="ff-links" className={expanded || !viewer ? 'ff-show' : ''}>
        <nav aria-label="履约导航">{groups.map(([label, keys]) => keys.length > 0 && <div key={label}>
          <small>{label}</small>
          {keys.map(k => <button key={k} aria-current={k === page ? 'page' : undefined} onClick={() => navigate(k)}>
            <Icon name={k}/>{k === 'parts' ? '配件需求' : pages[k]}{counts[k] > 0 && <b>{num(counts[k])}</b>}
          </button>)}
        </div>)}</nav>
        <div className="ff-profile">
          <div><span>{name.slice(0, 1)}</span><strong>{name}</strong><small>{ROLES[viewer?.role]}</small></div>
          <div><button onClick={() => { setExpanded(false); onPassword(); }}>修改密码</button>
            <button onClick={onLogout} disabled={loggingOut}><Icon name="logout" size={15}/>{loggingOut ? '正在退出' : '退出登录'}</button></div>
        </div>
      </div>
    </aside>
    <main id="ff-main" className={isBusiness ? 'ff-business' : undefined} tabIndex={-1}>
      <ErrorNotice error={sessionError}/>
      {!viewer ? loading ? <Loading/> : <div className="panel"><ErrorNotice error={error}/><button onClick={reload}>重新加载</button></div> :
        <>
          <header className="ff-heading">
            <div><h1>{pages[page]}</h1>{data.demo && <span className="ff-tag ff-gold">模拟数据</span>}</div>
            <div><span className="ff-date"><Icon name="calendar" size={16}/>统计日 {data.today}</span>
              <button onClick={reload} disabled={loading} title="刷新数据" aria-label="刷新数据"><Icon name="refresh"/></button>
            </div>
          </header>
          {page === 'board' && <Board data={data} navigate={navigate}/>}
          {page === 'tasks' && <Tasks data={data} location={location}/>}
          {isBusiness && <Business key={page} scene={page} data={data} navigate={navigate} batch={location.batch} reload={reload}/>}
          {page === 'exceptions' && <Exceptions data={data} items={exceptions} reload={reload} loading={loading}/>}
          {page === 'admin' && <FulfillmentAdmin viewer={viewer} onChange={reload}/>}
          {page === 'reminders' && <PartsReminders revision={data.revision}/>}
          {page === 'files' && <FulfillmentFiles initialSlot={location.initialSlot} onChange={reload} refreshKey={version}/>}
        </>}
    </main>
  </div>;
}

function AlertTiles({ tasks, tag, onFilter }) {
  return <div className="ff-tiles">{alerts.map(([label, icon, color]) =>
    <button key={label} className={'ff-' + color} onClick={() => onFilter(label === tag ? '' : label)}
      aria-pressed={tag == null ? undefined : label === tag}>
      <span><Icon name={icon} size={21}/></span><span>{label}<strong>{num(tasks.filter(t => t.tags.includes(label)).length)}</strong></span>
    </button>)}</div>;
}

function Metric({ count, total, title, bar }) {
  return <span className="ff-metric" title={title}>
    <strong>{pct(count, total)}</strong>
    {bar && <span className="ff-track"><i style={{ width: total > 0 ? pct(count, total) : 0 }} /></span>}
    {total > 0 && <small>{num(count)} / {num(total)}</small>}
  </span>;
}

function Rates({ metrics, scene }) {
  const [selected, setSelected] = useState(0);
  const { lines, orders, quantities } = metrics;
  const amount = quantities[selected] || quantities[0] || { total: 0, received: 0, stored: 0 };
  return <div className="ff-rates">
    <span>统计口径</span><span>按期收料率</span><span>按期入库率</span>
    {[['订单明细行', lines], ['整张采购订单', orders], ['同物料数量', amount]].map(([text, row], i) =>
      <div className={i === 0 ? 'ff-rate-main' : ''} key={text}>
        <span>{text}{i === 2 && quantities.length > 0 &&
          <select value={quantities.indexOf(amount)} aria-label={pages[scene] + '统计物料与单位'} onChange={e => setSelected(Number(e.target.value))}>
            {quantities.map((q, k) => <option key={k} value={k}>{q.code} · {q.unit || '单位待核对'}</option>)}
          </select>}
        </span>
        <Metric title="交期内收齐 / 到期" count={row.received} total={row.receivedTotal ?? row.total} bar={i === 0} />
        <Metric title="交期内入齐 / 到期" count={row.stored} total={row.storedTotal ?? row.total} bar={i === 0} />
      </div>)}
  </div>;
}

function partsStatuses(rows) {
  const oa = rows.some(r => r.isPartsOA);
  return ['已完成', ...(oa ? ['待安排'] : []), ...(!oa || rows.some(r => r.status === '进行中') ? ['进行中'] : []), '待核对'];
}

function Breakdown({ scene, projects, parts }) {
  const byProject = scene === 'b2b';
  const list = byProject ? projects : parts;
  const labels = byProject ? ['采购完成', '采购进行中', '已结案，未收齐'] : partsStatuses(parts);
  const counts = labels.map(s => list.filter(r => r.status === s).length);
  const colors = ['#149c99', '#4c84c9', ...(labels.length > 3 ? ['#8064b0'] : []), '#e69d40'];
  const segments = [];
  let start = 0;
  counts.forEach((n, i) => {
    if (!n) return;
    const end = start + (n / list.length) * 100;
    segments.push(colors[i] + ' ' + start + '% ' + end + '%');
    start = end;
  });
  return <div className="ff-breakdown">
    <div className="ff-chart" style={{ background: segments.length ? 'conic-gradient(' + segments.join(',') + ')' : '#e6edf1' }}>
      <div><strong>{num(list.length)}</strong><span>{byProject ? '项目数' : '需求明细'}</span></div>
    </div>
    <div>{labels.map((label, i) => <div key={label}><i style={{ background: colors[i] }}/><span>{label}</span>
      <strong>{num(counts[i])}</strong><small>{list.length ? pct(counts[i], list.length) : '—'}</small></div>)}</div>
  </div>;
}

function Board({ data, navigate }) {
  const { viewer, rows, tasks, projects, metrics } = data;
  return <div className="ff-stack">
    <AlertTiles tasks={tasks} onFilter={tag => navigate('tasks', { tag })}/>
    <div className="ff-section">
      <h2>{viewer.role === 'staff' ? '个人履约情况' : '各场景履约情况'}</h2>
      <button className="ff-link" onClick={() => navigate('tasks', { all: true })}>查看全部待办 <Icon name="arrow" size={16}/></button>
    </div>
    <div className="ff-cards">{Object.keys(SCENES).filter(s => viewer.scenes.includes(s)).map(scene => {
      const items = rows.filter(r => r.scene === scene);
      const activeKeys = new Set(items.map(r => r.key));
      const work = tasks.filter(t => activeKeys.has(t.key) && visibleTask(t));
      const late = work.filter(t => t.tags.includes('已逾期')).length;
      const waiting = work.filter(t => t.tags.includes('待入库')).length;
      return <section key={scene} className="ff-card ff-scene">
        <div className="ff-section">
          <button className="ff-scene-link" onClick={() => navigate(scene)}>
            <span className={'ff-symbol ff-' + sceneColors[scene]}><Icon name={scene}/></span>
            {pages[scene]}<Icon name="next" size={14}/>
          </button>
          {metrics[scene] && <small>{num(metrics[scene].lines.total)} 行到期</small>}
          {viewer.role === 'staff' && scene === 'b2b' && <small>仅本人订单</small>}
        </div>
        {metrics[scene] ? <Rates metrics={metrics[scene]} scene={scene}/> : <Breakdown scene={scene} projects={projects} parts={items}/>}
        <footer>
          <span>{late > 0 && <b>{late} 项逾期</b>}{waiting > 0 && <span>{waiting} 项待入库</span>}
            {!late && !waiting && (work.length ? work.length + ' 项需跟进' : '暂无提醒')}</span>
          <button className="ff-link" onClick={() => navigate('tasks', { scene })} aria-label={'查看' + pages[scene] + '待办'}>查看待办 <Icon name="arrow" size={15}/></button>
        </footer>
      </section>;
    })}</div>
  </div>;
}

function Search({ value, onChange, placeholder = '单号、物料、供应商、项目' }) {
  return <label className="ff-search"><Icon name="search" size={17}/>
    <input type="search" value={value} placeholder={placeholder} aria-label="搜索订单或需求"
      onChange={e => onChange(e.target.value)} maxLength={120}/>
  </label>;
}

function Filter({ title, options, value, onChange }) {
  return <select aria-label={title} value={value} onChange={e => onChange(e.target.value)}>
    <option value="">{title}</option>
    {options.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
  </select>;
}

function Paginated({ rows, children, empty = '暂无符合条件的记录', size = 20 }) {
  const [page, setPage] = useState(1);
  useEffect(() => { setPage(1); }, [rows]);
  if (!rows.length) return <Empty title={empty}/>;
  const first = (Math.min(page, Math.ceil(rows.length / size)) - 1) * size;
  return <>
    {children(rows.slice(first, first + size))}
    {rows.length > size && <Pager page={page} total={rows.length} size={size} onChange={setPage}/>}
  </>;
}

function Fields({ pairs }) {
  return <dl className="ff-fields">{pairs.map(([title, value]) =>
    <div key={title}><dt>{title}</dt><dd>{field(value)}</dd></div>)}</dl>;
}

function Outcome({ date, result, pending }) {
  return <>{date || pending}{result != null && <span className={'ff-result ff-' + (result ? 'teal' : 'red')}>{result ? '按期' : '逾期'}</span>}</>;
}

function partValue(row, key) {
  if (key === 'qty') return qty(row.qty, row.unit);
  const value = partsListValue(row, key);
  if ((key === 'arranged' || key === 'prepared') && value) return <Status value={value}/>;
  return field(value);
}

function PartsOAFields({ row: r }) {
  const packaging = [['大包数量', r.packQty], ['单箱长', r.boxLength], ['单箱宽', r.boxWidth], ['单箱高', r.boxHeight], ['重量', r.weight]];
  return <>
    <Fields pairs={[
      ...PARTS_DETAIL_COLUMNS.map(([key, title]) => [title, partValue(r, key)]),
      ['备注', r.note],
    ]}/>
    <h3>采购安排</h3>
    <Fields pairs={[
      ['采购跟单员', (r.sourceOwner ?? r.owner) || '未填写'], ['系统跟单人', r.owner || (r.sourceOwner ? '账号未匹配' : '待分配')], ['供应商', r.supplier],
      ['供应商标准交期（天数）', r.leadDays], ['预估交付时间', r.expected], ['采购订单号', r.purchaseRef === '/' ? '无需创建' : r.purchaseRef],
      ['是否安排', r.arrangement || '未填写'], ['履约状态', <Status value={r.status}/>], ['来源工作表', r.sourceSheet],
      ...(r.sourceStatus && r.arrangement == null ? [['原表完成状态', r.sourceStatus]] : []),
    ]}/>
    {(r.readiness || packaging.some(([, value]) => value != null && value !== '')) && <>
      <h3>包装信息</h3>
      <Fields pairs={r.readiness ? [['备货状态', r.readiness], ...packaging] : packaging}/>
    </>}
  </>;
}

function RowDetail({ row, onClose }) {
  const r = row;
  const parts = r.scene === 'parts';
  const amount = n => qty(n, r.unit);
  const line = !r.isPartsOA && r.line && '第 ' + r.line + ' 行';
  return <Modal title={[pages[r.scene], r.po, line].filter(Boolean).join(' · ')} wide onClose={onClose}>
    <div className="ff-stack ff-detail">
      {(r.issue || r.projectPending) && <Notice type="warning">{r.issue || '该订单的项目归属待负责人确认。'}</Notice>}
      {r.isPartsOA ? <PartsOAFields row={r}/> : <Fields pairs={[
        ['物料', [r.name, r.code].filter(Boolean).join(' · ')], ['跟单人', r.owner || '待分配'], ['需求部门', r.department],
        ...(r.scene === 'b2b' ? [['项目', projectText(r)]] : []),
        ...(parts ? [['申请人', r.applicant], ['需求数量', amount(r.qty)], ['要求交付日', r.due], ['表单状态', r.sourceStatus || r.status], ['备注', r.note]]
          : [['供应商', r.supplier], ['采购下单人', r.buyer], ['采购交期', r.due], ['采购组织', r.org], ['SKU', r.sku], ['品牌', r.brand]]),
      ]}/>}
      {!parts && <>
        <h3>交付进度</h3>
        <Fields pairs={[
          ['订购数量', amount(r.qty)], ['累计收料', amount(r.received)], ['累计入库', amount(r.stored)],
          ['订单状态', r.status], ['待收料', amount(r.toReceive)], ['已收待入库', amount(r.toStore)],
          ['预计交付', r.expected], ['收齐日期', <Outcome date={r.receivedDate} result={r.receiptOnTime} pending={r.received == null ? '待核对' : '未收齐'}/>],
          ['入齐日期', <Outcome date={r.storedDate} result={r.storageOnTime} pending={r.stored == null ? '待核对' : '未入齐'}/>],
          ['生产进度', r.production], ['已发货', amount(r.shipped)], ['未履约原因', r.reason], ['备注', r.note],
        ]}/>
        {[['收料通知单', r.receiptEvents], ['采购入库单', r.storageEvents], ['借调明细', r.borrowEvents]].map(([title, events]) =>
          events?.length > 0 && <section key={title}>
            <h3>{title}</h3>
            <div className="ff-table"><table aria-label={title}>
              <thead><tr>{title === '借调明细' ? <><th>数量</th><th>备注</th></> :
                <><th>单据编号</th><th>行号</th><th>日期</th><th>数量</th><th>关联收料单</th></>}</tr></thead>
              <tbody>{events.map((e, i) => <tr key={i}>{title === '借调明细'
                ? <><td>{amount(e.qty)}</td><td>{field(e.note)}</td></>
                : <><td>{field(e.doc)}</td><td>{field(e.docLine)}</td><td>{field(e.date)}</td><td>{amount(e.qty)}</td><td>{field(e.receipt)}</td></>}
              </tr>)}</tbody>
            </table></div>
          </section>)}
      </>}
    </div>
  </Modal>;
}

function TaskTag({ task, row, label }) {
  let text = label;
  if (label === '已逾期' && task.days < 0) text = '逾期 ' + (-task.days) + ' 天';
  if (label === '7天内到期') text = task.days === 0 ? '今天到期' : task.days === 1 ? '明天到期' : task.days + ' 天后到期';
  if (label === '预计延期' && row.expected > row.due) text = '预计晚 ' + Math.round((Date.parse(row.expected) - Date.parse(row.due)) / 86400000) + ' 天';
  const color = alerts.find(([name]) => name === label)?.[2] || 'blue';
  return <span className={'ff-tag ff-' + color}>{text}</span>;
}

function Tasks({ data, location }) {
  const [tag, setTag] = useState(location.tag || '');
  const [scene, setScene] = useState(location.scene || '');
  const [q, setQ] = useState('');
  const [all, setAll] = useState(Boolean(location.all));
  const [selected, setSelected] = useState('');
  const rows = useMemo(() => new Map(data.rows.map(r => [r.key, r])), [data.rows]);
  const tasks = useMemo(() => data.tasks.filter(t => {
    const row = rows.get(t.key);
    return row && (!scene || row.scene === scene) && searchMatch(row, q.trim());
  }).sort((a, b) => (a.days ?? Infinity) - (b.days ?? Infinity)), [data.tasks, rows, scene, q]);
  const shown = useMemo(() => tasks.filter(t => tag ? t.tags.includes(tag) : all || visibleTask(t)), [tasks, tag, all]);
  return <div className="ff-stack">
    <AlertTiles tasks={tasks} tag={tag} onFilter={value => { setTag(value); setAll(false); }}/>
    <section className="ff-card">
      <div className="ff-toolbar">
        <div className="ff-toggle">
          <button aria-pressed={!all} onClick={() => { setTag(''); setAll(false); }}>今日提醒</button>
          <button aria-pressed={all} onClick={() => { setTag(''); setAll(true); }}>全部待办</button>
        </div>
        <Search value={q} onChange={setQ}/>
        <Filter title="全部场景" options={data.viewer.scenes.map(id => [id, pages[id]])} value={scene} onChange={setScene}/>
        <button className="ff-link" onClick={() => { setTag(''); setScene(''); setAll(false); setQ(''); }}>重置</button>
      </div>
      <div className="ff-subhead"><strong>{tag || (all ? '全部待办' : '今日提醒')} · {num(shown.length)} 项</strong><span>同一待办命中多项提醒只计一次</span></div>
      <Paginated rows={shown} empty={tag || q || scene ? '当前筛选下暂无待办' : '暂无待跟进事项'}>{items => <div className="ff-task-list">
        {items.map(t => {
          const r = rows.get(t.key);
          const type = r.isPartsOA && t.type === '配件跟进' && r.status === '待安排' ? '待安排' : t.type;
          return <button key={r.key + ':' + t.type} className="ff-task" onClick={() => setSelected(r.key)}>
            <span className="ff-task-labels">{t.tags.length ? t.tags.map(label => <TaskTag key={label} task={t} row={r} label={label}/>) :
              <span className="ff-tag ff-blue">待跟进</span>}</span>
            <span><strong>{r.po}</strong><small>{r.scene === 'b2b' ? projectText(r) : pages[r.scene]}</small></span>
            <span><strong>{type} {t.qty != null && qty(t.qty, r.unit)}</strong><small>{[r.name || r.code,
              t.type === '待核对' ? r.issue || '核对源表' : t.type === '已收待入库' ? '向仓库核对入库进度' : r.supplier || r.department].filter(Boolean).join(' · ')}</small></span>
            <span><strong>{r.due || '交期待核对'}</strong>{r.isPartsOA && r.expected && <small>预估交付 {r.expected}</small>}
              <small>{followUpName(r)}</small></span>
            <Icon name="next" size={16}/>
          </button>;
        })}
      </div>}</Paginated>
    </section>
    {rows.has(selected) && <RowDetail row={rows.get(selected)} onClose={() => setSelected('')}/>}
  </div>;
}

const statusTone = status => {
  if (['已入库', '已完成', '采购完成', '已备好', '已安排', '是'].includes(status)) return 'teal';
  if (['已关闭', '已结案，未收齐', '待核对', '未备好', '否'].includes(status)) return 'gold';
  return 'blue';
};
function Status({ value }) {
  return <span className={'ff-tag ff-' + statusTone(value)}>{field(value)}</span>;
}

function ProjectList({ projects, personal, onChoose, active }) {
  return <section className="ff-card">
    <div className="ff-section"><h2>项目进度 <small>{projects.length} 个项目</small></h2>
      {personal && <small>仅统计本人负责的采购订单</small>}
      {active && <button className="ff-link" onClick={() => onChoose(null)}>显示全部项目</button>}
    </div>
    <Paginated rows={projects} size={5} empty="暂无已归集的项目">{items =>
      <div className="ff-projects">{items.map((p, i) =>
        <button key={i} aria-pressed={active === p} onClick={() => onChoose(active === p ? null : p)}>
          <strong>{projectText(p)}</strong><Status value={p.status}/>
          <span>收齐 {p.received} / {p.total} 单</span><span>入齐 {p.stored} / {p.total} 单</span><Icon name="next" size={15}/>
        </button>)}</div>}
    </Paginated>
  </section>;
}

function PartsSummary({ rows }) {
  const departments = [...new Set(rows.map(r => r.department))];
  return departments.length > 0 && <div className="ff-cards">
    {departments.map(dept => {
      const items = rows.filter(r => r.department === dept);
      const done = items.filter(r => r.status === '已完成').length;
      const oa = items.every(r => r.isPartsOA);
      return <section key={dept} className="ff-card">
        <div className="ff-section"><h2>{dept || '部门待核对'}</h2><small>
          {oa && num(new Set(items.map(r => r.po)).size) + ' 份备货 OA · '}{num(items.length)} 条需求
        </small></div>
        <div className="ff-dept">
          <strong>{pct(done, items.length)}</strong><span>{oa && items.every(r => r.readiness) ? '已安排' : '已完成'} {done} 条</span>
          {partsStatuses(items).slice(1).map(label => <span key={label}>{label} {num(items.filter(r => r.status === label).length)}</span>)}
          {items.some(r => r.readiness) && <span>已安排未备好 {num(items.filter(r => r.reminderBatch === 'prepare').length)} 条</span>}
        </div>
      </section>;
    })}
  </div>;
}

function PartsFilters({ rows, filters, setFilters, personal }) {
  const titles = { department: '全部需求部门', po: '全部备货 OA', sourceOwner: '全部采购跟单员', arrangement: '全部安排记录', readiness: '全部备货状态', reminderBatch: '全部提醒批次' };
  const blanks = { department: '未填部门', po: '未填单号', sourceOwner: '未填跟单员', arrangement: '未填安排', readiness: '无备货状态' };
  return PARTS_FILTERS.map(key => {
    if (personal && key === 'sourceOwner') return null;
    const values = new Set(rows.map(r => r[key] || ''));
    const options = key === 'reminderBatch' ? Object.entries(batches) : [...values].map(v => [v || '__empty__', v || blanks[key]]);
    return <Filter key={key} title={titles[key]} value={filters[key] || ''} options={options}
      onChange={value => setFilters({ ...filters, [key]: value })}/>;
  });
}

function PartsOATable({ items, onSelect }) {
  return <div className="ff-table ff-parts-table"><table aria-label="配件需求明细">
    <thead><tr>{PARTS_LIST_COLUMNS.map(([key, title]) =>
      <th key={key} scope="col">{title}</th>)}</tr></thead>
    <tbody>{items.map(r => <tr key={r.key}>
      {PARTS_LIST_COLUMNS.map(([key, title]) => <td key={key} data-label={title}>
        {key === 'po' ? <>
          <button className="ff-link" onClick={() => onSelect(r.key)}
            aria-label={['查看', r.po, r.name, r.code].filter(Boolean).join(' ')}>{r.po || '查看明细'}</button>
          {(r.duplicate || r.issue) && <small>
            {r.duplicate && <span className="ff-tag ff-gold">疑似重复</span>}
            {r.issue && <button className="ff-link ff-parts-issue" title={r.issue} onClick={() => onSelect(r.key)}>核对原因</button>}
          </small>}
        </> : partValue(r, key)}
      </td>)}
    </tr>)}</tbody>
  </table></div>;
}

function DuplicateReview({ rows, version, revision, onClose, onSaved }) {
  const groups = useMemo(() => [...partsDuplicateGroups(rows).values()], [rows]);
  const pending = groups.filter(g => g.row.duplicate).length;
  const [accepted, setAccepted] = useState(!pending && groups.length > 0);
  const [selected, setSelected] = useState(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const visible = groups.filter(g => g.row.duplicateAccepted === accepted);
  const total = visible.reduce((n, g) => n + (selected.has(g.row.duplicateGroup) ? g.count : 0), 0);
  const summary = selected.size + ' 组，合计 ' + total + ' 行';
  function toggle(id, checked) {
    const next = new Set(selected);
    if (checked) next.add(id);
    else next.delete(id);
    setSelected(next);
  }
  async function save() {
    setBusy(true);
    setError(null);
    try {
      await api('/fulfillment/resolve', { method: 'POST', body: {
        action: accepted ? 'restoreDuplicate' : 'acceptDuplicate', keys: [...selected], revision,
      } });
      onSaved('V' + version + ' 已' + (accepted ? '恢复疑似重复提示' : '标为正常') + '（' + summary + '）。原始明细已保留。');
    } catch (err) { setError(err); setBusy(false); }
  }
  return <Modal title="配件重复核对" wide onClose={() => !busy && onClose()}>
    <div className="ff-tabs">
      {['待核对', '已标正常'].map((label, i) => <button key={label} disabled={busy} aria-pressed={accepted === Boolean(i)}
        onClick={() => { setAccepted(Boolean(i)); setSelected(new Set()); setError(null); }}>
        {label}<span>{i ? groups.length - pending : pending} 组</span></button>)}
    </div>
    <Notice>核对范围为 V{version} 整张配件需求总表。标为正常只取消本版的重复提示，保留每行需求、数量和钉钉提醒。重新上传时会再次检查。</Notice>
    {!visible.length ? <Empty title={accepted ? '本版暂无已标正常的重复组' : '本版没有待核对的重复组'}/> : <>
      <div className="ff-table ff-duplicate-table"><table aria-label="配件重复组">
        <thead><tr><th><label className="ff-parts-duplicates"><input type="checkbox" disabled={busy}
          checked={selected.size === visible.length} onChange={e => setSelected(new Set(e.target.checked ? visible.map(g => g.row.duplicateGroup) : []))}/>全选</label></th>
          <th>备货 OA / 需求部门</th><th>物料编码 / 系统 SKU</th><th>中文名称</th><th>希望发货时间</th><th>每行数量</th><th>行数</th></tr></thead>
        <tbody>{visible.map(({row: r, count}) => <tr key={r.duplicateGroup}>
          <td><input type="checkbox" aria-label={'选择 ' + r.po + ' ' + (r.code || r.sku || r.name)}
            checked={selected.has(r.duplicateGroup)} disabled={busy} onChange={e => toggle(r.duplicateGroup, e.target.checked)}/></td>
          <td>{r.po}<small>{r.department} · {r.warehouse}</small></td>
          <td>{field(r.code)}<small>{r.sku}</small></td><td>{field(r.name)}</td><td>{field(r.due)}</td>
          <td>{qty(r.qty, r.unit)}</td><td>{count} 行</td></tr>)}</tbody>
      </table></div>
      <ErrorNotice error={error}/>
      <div className="modal-actions ff-duplicate-actions">
        <span aria-live="polite">已选 {summary}</span>
        <button disabled={busy} onClick={onClose}>取消</button>
        <button className="primary" disabled={!selected.size || busy} onClick={save}>
          {busy ? '正在保存…' : accepted ? '恢复为疑似重复' : '标为正常'}</button>
      </div>
    </>}
  </Modal>;
}

function Business({ scene, data, navigate, batch, reload }) {
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const [ownerId, setOwnerId] = useState('');
  const [partFilters, setPartFilters] = useState(batch ? { reminderBatch: batch } : {});
  const [reviewing, setReviewing] = useState(false);
  const [reviewNotice, setReviewNotice] = useState('');
  const [project, setProject] = useState(null);
  const [selected, setSelected] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const parts = scene === 'parts', b2b = scene === 'b2b';
  const rows = useMemo(() => data.rows.filter(r => r.scene === scene), [data.rows, scene]);
  const oa = parts && rows.some(r => r.isPartsOA);
  const pendingProjects = b2b && new Set(rows.filter(r => r.projectPending).map(r => r.poKey)).size;
  const borrowed = useMemo(() => rows.flatMap(r => (r.borrowEvents || []).map(e => ({ row: r, ...e }))), [rows]);
  const detail = rows.find(r => r.key === selected);
  const filters = useMemo(() => ({
    scene, q: q.trim(), status, ownerId, projectId: project?.projectId, projectName: project?.projectId ? '' : project?.projectName,
    ...(parts && partFilters),
  }), [scene, q, status, ownerId, project, parts, partFilters]);
  const filtered = useMemo(() => rows.filter(r => matchesFilters(r, filters)), [rows, filters]);
  const owners = [...new Map(rows.filter(r => r.ownerId).map(r => [r.ownerId, r.owner]))];
  const states = [...new Set(rows.map(r => r.status))].map(s => [s, s]);
  const reset = (target = null) => { setStatus(''); setQ(''); setOwnerId(''); setPartFilters({}); setProject(target); setError(null); };
  const exportRows = async () => {
    setBusy(true);
    setError(null);
    try {
      const query = queryString(filters);
      await download('/fulfillment/export?' + query, pages[scene] + '明细_' + data.today + '_V1.xlsx');
    } catch (err) { setError(err); } finally { setBusy(false); }
  };
  return <div className="ff-stack">
    {pendingProjects > 0 && <Notice type="warning">{pendingProjects} 张订单的项目归属待核对，暂未计入下方项目进度。订单仍可在明细中查看。</Notice>}
    {b2b && <ProjectList projects={data.projects} personal={data.viewer.role === 'staff'} onChoose={reset} active={project}/>}
    {parts && <PartsSummary rows={rows}/>}
    <section className="ff-card">
      <div className="ff-section">
        <h2>{project ? projectText(project) : parts ? batches[partFilters.reminderBatch] || '配件需求明细' : '采购订单明细'} <small>{num(filtered.length)} 行</small></h2>
        {oa && <div className="ff-duplicate-tools"><label className="ff-parts-duplicates">
          <input type="checkbox" checked={partFilters.duplicate === '1'}
            onChange={e => setPartFilters({ ...partFilters, duplicate: e.target.checked ? '1' : '' })}/>
          仅看疑似重复（{num(rows.filter(r => r.duplicate).length)} 行）
        </label>
          {data.viewer.role !== 'staff' && <button className="ff-link" onClick={() => { setReviewNotice(''); setReviewing(true); }}>重复核对</button>}
        </div>}
        {parts && data.viewer.role === 'admin' && <button className="ff-link" onClick={() => navigate('reminders')}>钉钉提醒</button>}
        <button className="ff-link" onClick={() => navigate('tasks', { scene })}>查看待办 <Icon name="arrow" size={16}/></button>
      </div>
      <div className="ff-toolbar">
        <Search value={q} onChange={setQ} placeholder={oa ? '备货 OA、配件、SKU、仓库' : undefined}/>
        {oa && <PartsFilters rows={rows} filters={partFilters} setFilters={setPartFilters} personal={data.viewer.role === 'staff'}/>}
        <Filter title="全部状态" options={states} value={status} onChange={setStatus}/>
        {!oa && data.viewer.role !== 'staff' && <Filter title="全部跟单人" value={ownerId} onChange={setOwnerId} options={owners}/>}
        <button className="ff-link" onClick={() => reset()}>重置</button>
        {data.viewer.grants.export && <button className="primary" disabled={!filtered.length || busy} onClick={exportRows}>
          <Icon name="download" size={16}/>{busy ? '正在导出' : '导出明细'}</button>}
      </div>
      {reviewNotice && <Notice type="success">{reviewNotice}</Notice>}
      <ErrorNotice error={error}/>
      <Paginated rows={filtered}>{items => oa ? <PartsOATable items={items} onSelect={setSelected}/> : <div className="ff-table"><table aria-label={pages[scene] + '明细'}>
        <thead><tr>
          <th>{parts ? '需求单号' : '采购订单'}</th><th>{parts ? '配件' : '物料'}</th><th>{parts ? '需求部门' : '供应商'}</th><th>跟单人</th>
          <th>{parts ? '要求交付日' : '采购交期'}</th><th>{parts ? '需求数量' : '订购数量'}</th>
          {!parts && <><th>收料 / 入库</th><th>待收 / 待入库</th></>}<th>状态</th>
        </tr></thead>
        <tbody>{items.map(r => <tr key={r.key}>
          <td><button className="ff-link" onClick={() => setSelected(r.key)}>{r.po}</button>
            <small>{b2b ? r.projectPending ? '项目待核对' : projectText(r) : r.line ? '第 ' + r.line + ' 行' : r.org}</small></td>
          <td>{field(r.name)}<small>{r.code}</small></td>
          <td>{field(parts ? r.department : r.supplier)}<small>{parts ? r.applicant : r.department}</small></td>
          <td>{r.owner || '待分配'}<small>{r.manual ? '人工指派' : null}</small></td>
          <td>{field(r.due)}{!parts && r.expected && <small>预计 {r.expected}</small>}</td>
          <td>{qty(r.qty, r.unit)}</td>
          {!parts && <><td>{num(r.received)} / {num(r.stored)}</td><td>{num(r.toReceive)} / {num(r.toStore)}</td></>}
          <td><Status value={r.status}/>{r.issue && <small>{r.issue}</small>}</td>
        </tr>)}</tbody>
      </table></div>}</Paginated>
    </section>
    {scene === 'stock' && <section className="ff-card">
      <div className="ff-section"><h2>借调明细 <small>{borrowed.length} 条</small></h2><small>单独展示，不抵扣采购欠交</small></div>
      <Paginated rows={borrowed} size={10} empty="暂无借调记录">{items => <div className="ff-table"><table aria-label="全部借调明细">
        <thead><tr><th>采购订单</th><th>物料</th><th>跟单人</th><th>借调数量</th><th>备注</th></tr></thead>
        <tbody>{items.map(({ row, qty: amount, note }, i) => <tr key={i}>
          <td><button className="ff-link" onClick={() => setSelected(row.key)}>{row.po}</button></td><td>{row.name || row.code}</td>
          <td>{row.owner || '待分配'}</td><td>{qty(amount, row.unit)}</td><td>{field(note)}</td></tr>)}</tbody>
      </table></div>}</Paginated>
    </section>}
    {oa && reviewing && data.viewer.role !== 'staff' && <DuplicateReview key={data.revision} rows={rows}
      version={data.partsVersion} revision={data.revision} onClose={() => setReviewing(false)} onSaved={message => {
        setReviewing(false);
        setReviewNotice(message);
        setPartFilters(old => ({ ...old, duplicate: '' }));
        reload();
      }}/>}
    {detail && <RowDetail row={detail} onClose={() => setSelected('')}/>}
  </div>;
}

function ReviewModal({ action, rows, data, onClose, onSave }) {
  const [choice, setChoice] = useState('');
  const [projectId, setProjectId] = useState('');
  const [projectName, setProjectName] = useState('');
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const staff = data.users.filter(u => u.role === 'staff' && rows.every(r => u.scenes.includes(r.scene)));
  const first = rows[0];
  const conflict = action === 'conflict';
  const project = action === 'project';
  const valid = project ? projectId.trim() || projectName.trim() : choice;
  async function save(event) {
    event.preventDefault();
    if (busy || !valid) return;
    setBusy(true); setError(null);
    try {
      await api('/fulfillment/resolve', { method: 'POST', body: {
        revision: data.revision, action: conflict ? choice : action, keys: rows.map(r => r.key),
        ownerId: choice, projectId: projectId.trim(), projectName: projectName.trim(),
      } });
      onSave();
    } catch (err) { setError(err); setBusy(false); }
  }
  return <Modal title={reviewLabels[action]} onClose={() => !busy && onClose()}>
    <form className="ff-stack ff-review" onSubmit={save}>
      <div><strong>{rows.length > 1 ? '已选择 ' + rows.length + ' 项' : first.po}</strong>
        <p>{rows.slice(0, 5).map(r => [rows.length > 1 && r.po, r.scene === 'b2b' ? '2B 整单' :
          [r.line && '第 ' + r.line + ' 行', r.name || r.code].filter(Boolean).join(' · '), r.due].filter(Boolean).join(' · ')).join('、')}{rows.length > 5 && '…'}</p></div>
      {conflict ? <>
        <Notice type="warning">负责人已指派给{first.owner || '原跟单人'}。表内跟单人是{first.sourceOwner || '空白'}。</Notice>
        <label>处理方式<select value={choice} onChange={e => setChoice(e.target.value)}>
          <option value="">请选择处理方式</option><option value="keep">保留人工指派</option>
          <option value="adopt" disabled={!first.sourceOwnerId}>采用表内分工{!first.sourceOwnerId && '（账号未匹配）'}</option>
        </select></label>
      </> : project ? <>
        <p>原表项目　{[first.sourceProjectName, first.sourceProjectId].filter(Boolean).join(' · ') || '未填写'}</p>
        <label>选择已有项目<select value={choice} onChange={e => {
          const id = e.target.value, item = data.projects[id];
          setChoice(id); setProjectId(item?.projectId || ''); setProjectName(item?.projectName || '');
        }}><option value="">手动填写编号或名称</option>
          {data.projects.map((p, i) => <option key={i} value={i}>{projectText(p)}</option>)}</select></label>
        <label>项目编号<input maxLength={160} value={projectId} onChange={e => { setChoice(''); setProjectId(e.target.value); }}/></label>
        <label>项目名称<input maxLength={160} value={projectName} onChange={e => { setChoice(''); setProjectName(e.target.value); }}/></label>
      </> : <>
        {action === 'assess' && <Notice>按采购交期当天的分工补计，保留当前待办和查看权限。</Notice>}
        <label>{action === 'assess' ? '交期当天的跟单人' : '分配给'}<select value={choice} onChange={e => setChoice(e.target.value)}>
          <option value="">请选择跟单人</option>
          {staff.map(u => <option key={u.id} value={u.id}>{u.displayName}（{u.username}）</option>)}
        </select></label>
        {!staff.length && <Notice type="warning">没有可负责所选场景的跟单账号。请按场景分别选择，或联系管理员核对权限。</Notice>}
      </>}
      <ErrorNotice error={error}/>
      <div className="ff-dialog-actions">
        <button type="button" onClick={onClose} disabled={busy}>取消</button>
        <button className="primary" disabled={busy || !valid}>{busy ? '正在保存' : '确认保存'}</button>
      </div>
    </form>
  </Modal>;
}

function Exceptions({ data, items, reload, loading }) {
  const [action, setAction] = useState(() => Object.keys(items).find(k => items[k].length) || 'assign');
  const [scene, setScene] = useState('');
  const [q, setQ] = useState('');
  const [selected, setSelected] = useState([]);
  const [modal, setModal] = useState(null);
  const [message, setMessage] = useState('');
  const rows = useMemo(() => items[action].filter(r => (!scene || scene === r.scene) && searchMatch(r, q.trim())), [items, action, scene, q]);
  const assign = action === 'assign';
  const source = action === 'source';
  useEffect(() => { setSelected([]); setModal(null); }, [data.revision, action, scene, q]);
  function choose(records, checked) {
    const set = new Set(selected);
    records.forEach(r => checked ? set.add(r.key) : set.delete(r.key));
    setSelected([...set]);
  }
  function saved() {
    setSelected([]);
    setModal(null);
    setMessage('已保存，待办和统计已更新。');
    reload();
  }
  return <div className="ff-stack">
    <section className="ff-card">
      <div className="ff-tabs">{Object.keys(items).map(k =>
        <button key={k} aria-pressed={action === k} onClick={() => { setAction(k); setMessage(''); }}>{reviewLabels[k]} <span>{items[k].length}</span></button>)}</div>
      <div className="ff-toolbar">
        <Search value={q} onChange={setQ}/>
        <Filter title="全部场景" options={data.viewer.scenes.map(id => [id, pages[id]])} value={scene} onChange={setScene}/>
        {assign && <button className="primary" onClick={() => setModal(rows.filter(r => selected.includes(r.key)))}
          disabled={!selected.length || loading}>批量分配{selected.length ? '（' + selected.length + '）' : ''}</button>}
      </div>
      {message && <Notice type="success">{message}</Notice>}
      {source && <Notice>请核对来源文件并重新上传完整表。电控跟单人由超级管理员在账号与权限中指定。</Notice>}
      <Paginated rows={rows}>{list => <div className="ff-table"><table aria-label={reviewLabels[action]}>
        <thead><tr>
          {assign && <th><input aria-label="选择本页全部" type="checkbox" checked={list.every(r => selected.includes(r.key))} onChange={e => choose(list, e.target.checked)}/></th>}
          <th>业务场景</th><th>单据 / 物料</th><th>供应商 / 部门</th><th>交期</th>
          <th>{source ? '核对原因' : action === 'project' ? '原表项目' : '分工信息'}</th>
          {assign && <th>待收 / 待入库</th>}
          {!source && <th>处理</th>}
        </tr></thead>
        <tbody>{list.map((r, i) => <tr key={r.key || i}>
          {assign && <td><input type="checkbox" checked={selected.includes(r.key)} aria-label={'选择' + r.po + ' ' + (r.line || '')} onChange={e => choose([r], e.target.checked)}/></td>}
          <td>{pages[r.scene] || r.source || '来源单据'}<small>{pages[r.scene] && r.source}</small></td>
          <td>{r.po || r.doc || '—'}<small>{r.scene === 'b2b' && !source ? '整张采购订单' : [r.line && '第 ' + r.line + ' 行', r.code].filter(Boolean).join(' · ')}</small></td>
          <td>{r.supplier || r.department || '—'}</td><td>{field(r.due)}</td>
          <td>{source ? <>{r.issue || '跟单人无法匹配'}
            <small>{[r.doc, r.sourceSheet, r.sourceRow && '第 ' + r.sourceRow + ' 行'].filter(Boolean).join(' · ')}</small>
          </> : action === 'project' ?
            [r.sourceProjectName, r.sourceProjectId].filter(Boolean).join(' · ') || '未填写' :
            <>{r.owner ? '当前 ' + r.owner : '待分配'}<small>表内 {r.sourceOwner || '未填写'}</small></>}</td>
          {assign && <td>{r.scene === 'b2b' ? '按整单分配' : num(r.toReceive) + ' / ' + num(r.toStore)}</td>}
          {!source && <td><button className="ff-link" disabled={loading} onClick={() => setModal([r])}>
            {{ assign: '分配', conflict: '核对分工', project: '确认项目', assess: '补计归属' }[action]}</button></td>}
        </tr>)}</tbody>
      </table></div>}</Paginated>
    </section>
    {modal?.length > 0 && <ReviewModal action={action} rows={modal} data={data} onSave={saved} onClose={() => setModal(null)}/>}
  </div>;
}
