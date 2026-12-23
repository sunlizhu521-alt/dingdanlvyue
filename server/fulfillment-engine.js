import { createHash } from 'node:crypto';
import { SCENES } from '../shared/fulfillment.js';

const purchasing = ['stock', 'electric', 'b2b'];
const clean = value => String(value ?? '').normalize('NFKC').trim();
const norm = value => clean(value).toUpperCase();
const same = (a, b) => norm(a) === norm(b);
const compatible = (a, b) => !clean(a) || !clean(b) || same(a, b);
const key = (...parts) => createHash('sha256').update(JSON.stringify(parts.map(norm))).digest('hex');
const unique = values => [...new Set(values)];
const validDate = value => /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value))
  && new Date(value).toISOString().slice(0, 10) === value;
const daysBetween = (date, base) => validDate(date) && validDate(base) ? (Date.parse(date) - Date.parse(base)) / 86400000 : null;
const round = value => Math.round(value * 1e6) / 1e6;
const amount = value => Number.isFinite(value) && value >= 0 && Number.isSafeInteger(Math.round(value * 1e6))
  && Math.abs(value - round(value)) <= Number.EPSILON * Math.max(1, value) * 2;
function sum(values) {
  const total = values.reduce((a, b) => a + Math.round(b * 1e6), 0);
  if (!Number.isSafeInteger(total)) throw Object.assign(new Error('数量合计超出可准确计算范围，请核对原表'), { status: 422 });
  return total / 1e6;
}
const gap = (a, b) => amount(a) && amount(b) ? Math.max(0, round(a - b)) : null;
const warn = (row, message) => { row.issue = unique([...(row.issue || '').split('；'), message].filter(Boolean)).join('；'); };

function group(items, id) {
  const map = new Map();
  for (const item of items) {
    const k = id(item);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(item);
  }
  return map;
}

// Provisional labels until the source workbooks are supplied.
const departments = { electric: /电控生产/, b2b: /2B/, stock: /备货|常规|采购|事业部/ };
function sceneFor(order) {
  const department = norm(order.department);
  const project = clean(order.projectId) || clean(order.projectName) || departments.b2b.test(department);
  if (departments.electric.test(department)) return project ? '' : 'electric';
  if (project) return 'b2b';
  return departments.stock.test(department) ? 'stock' : '';
}

function prepareOrders(files, issue) {
  const orders = (files.orders || []).map(order => ({ ...order, scene: sceneFor(order) }));
  for (const lines of group(orders, o => key(o.org, o.po)).values()) {
    if (lines.some(o => o.scene === 'b2b' || o.projectId || o.projectName || departments.b2b.test(norm(o.department)))
      && lines.some(o => departments.electric.test(norm(o.department)))) {
      for (const order of lines) order.scene = '';
    }
  }
  const rows = [];
  for (const order of orders) {
    if (!order.scene || !clean(order.po)) {
      issue('', '采购订单', order, '采购单号缺失、部门未识别或项目与电控生产部冲突');
      continue;
    }
    const poKey = key(order.scene, order.org, order.po);
    rows.push({ ...order, poKey, key: key(poKey, order.line, order.code), issue: '', receiptEvents: [], storageEvents: [],
      borrowEvents: [], borrowed: 0, sourceProjectId: clean(order.projectId), sourceProjectName: clean(order.projectName) });
  }
  for (const lines of group(rows, row => key(row.poKey, row.line || '', row.line ? '' : row.code)).values()) {
    lines.forEach((row, index) => {
      if (lines.length > 1 || !clean(row.code)) {
        row.ambiguous = true;
        row.key = key(row.key, 'review', index);
        warn(row, '物料或采购分录无法唯一识别');
      }
      if (!validDate(row.due)) warn(row, '采购交期缺失或无效');
      if (!amount(row.qty) || row.qty === 0) warn(row, '订购数量缺失、无效或为零');
    });
  }
  return rows;
}

// A spreadsheet row position is never a purchase line identifier.
function orderIndex(rows) {
  const byPo = group(rows, row => norm(row.po));
  const byMaterial = group(rows, row => key(row.po, row.code));
  return (source, whole = false) => {
    const candidates = whole || !clean(source.code) ? byPo.get(norm(source.po)) : byMaterial.get(key(source.po, source.code));
    return (candidates || []).filter(row => compatible(row.org, source.org)
      && (whole || !clean(source.line) || same(source.line, row.line)));
  };
}

function deliveries(rows, files, lookup, today, issue) {
  const receipts = group(files.receipts || [], event => norm(event.doc));
  for (const stage of ['receipt', 'storage']) {
    const receiving = stage === 'receipt';
    const events = receiving ? files.receipts : files.inbound;
    const label = receiving ? '收料通知单' : '采购入库单';
    const invalid = new Set();
    const docKey = e => key(e.org, e.doc, e.docLine || '', ...(clean(e.docLine) ? [] :
      [e.po, e.line, e.receipt, e.receiptLine, e.code, e.unit, e.qty, e.date]));
    const identities = group(events || [], docKey);
    for (const event of events || []) {
      let candidates = lookup(event);
      let source = event;
      let reason = '';
      if (!receiving && (!candidates.length || (event.receipt && !same(event.receipt, event.po)))) {
        const via = clean(event.receipt || event.po);
        const available = (receipts.get(norm(via)) || []).filter(r => via && compatible(r.org, event.org) && same(r.code, event.code));
        const matches = available.filter(r => !clean(event.receiptLine) || same(r.docLine, event.receiptLine));
        if (available.length) {
          const traced = unique((matches.length ? matches : available).flatMap(r => lookup(r)));
          if (!matches.length || matches.some(r => !compatible(r.unit, event.unit) || !lookup(r).length)
              || (candidates.length && !traced.some(r => candidates.includes(r)))
              || (event.po && !same(event.po, via) && traced.some(r => !same(r.po, event.po)))) {
            reason = '入库与源收料单不一致';
          }
          candidates = unique([...candidates, ...traced]);
          source = { ...event, receipt: event.receipt || event.po };
        }
      }
      if (!candidates.length) reason = '无法关联采购单明细';
      else if (candidates.length !== 1 || candidates[0].ambiguous) reason = '采购单明细不唯一';
      else if (!clean(source.doc) || !clean(source.code)) reason = '单号或物料编码缺失';
      else if (identities.get(docKey(event)).length !== 1) reason = '存在重复单据明细';
      else if (!amount(source.qty)) reason = '数量无效';
      else if (!validDate(source.date) || source.date > today) reason = '日期无效或晚于统计日';
      else if (!compatible(source.unit, candidates[0].unit)) reason = '计量单位不一致';
      if (reason) {
        issue('', label, event, reason);
        for (const row of candidates.length ? candidates : lookup(event, true)) {
          invalid.add(row);
          warn(row, label + reason);
        }
        continue;
      }
      const { doc, docLine, qty, date, unit, receipt, receiptLine } = source;
      candidates[0][stage + 'Events'].push({ doc, docLine, qty, date, unit, receipt, receiptLine });
    }
    for (const row of rows) {
      const batch = row[stage + 'Events'].sort((a, b) => a.date.localeCompare(b.date));
      if (!events) warn(row, '未上传' + label);
      const units = unique(batch.map(e => norm(e.unit)).filter(Boolean));
      if (units.length > 1) {
        warn(row, label + '计量单位不一致');
        invalid.add(row);
      }
      const known = events && !row.ambiguous && !invalid.has(row);
      let total = 0, completed = null, onTime = 0;
      for (const event of batch) {
        total = sum([total, event.qty]);
        if (!completed && amount(row.qty) && row.qty > 0 && total >= row.qty) completed = event.date;
        if (event.date <= row.due) onTime = total;
      }
      const actual = receiving ? 'received' : 'stored';
      row[actual] = known ? total : null;
      row[actual + 'Date'] = known ? completed : null;
      row[stage + 'OnTimeQty'] = known && amount(row.qty) && row.qty > 0 && validDate(row.due) ? Math.min(row.qty, onTime) : null;
      row[stage + 'OnTime'] = row[stage + 'OnTimeQty'] == null || (!completed && row.due > today) ? null : onTime >= row.qty;
      if (known && amount(row.qty) && total > row.qty) warn(row, label + '数量超过订购量');
    }
  }
  for (const row of rows) {
    if (!row.unit) {
      const units = unique([...row.receiptEvents, ...row.storageEvents].map(e => norm(e.unit)).filter(Boolean));
      if (units.length === 1) row.unit = units[0];
      if (units.length > 1) {
        warn(row, '收料与入库计量单位不一致');
        row.received = row.stored = row.receivedDate = row.storedDate = null;
        row.receiptOnTime = row.storageOnTime = row.receiptOnTimeQty = row.storageOnTimeQty = null;
      }
    }
    row.toReceive = gap(row.qty, row.received);
    row.toStore = gap(row.received, row.stored);
    if (row.received != null && row.stored > row.received) warn(row, '入库量超过收料量');
    row.status = row.closed && row.toReceive > 0 ? '已关闭' : row.toReceive == null || !row.qty ? '待核对'
      : row.toReceive > 0 ? '待收料' : row.toStore == null ? '待核对' : row.toStore > 0 ? '已收待入库' : '已入库';
  }
}

export function progressProjectKey(project) {
  const id = norm(project?.projectId), name = norm(project?.projectName);
  return id ? 'id:' + id : name ? 'name:' + name : '';
}

// A name-only file can follow a newly supplied ID only while that name is unique.
function progressScope(rows, entries) {
  const known = rows.filter(r => r.scene === 'b2b' && !r.projectPending);
  const excluded = new Map();
  for (const entry of entries) {
    if (entry.fileProject) known.push(entry.fileProject);
    if (entry.excludedProjects?.length && !excluded.has(entry.excludedProjects)) {
      excluded.set(entry.excludedProjects, new Set());
      for (const project of entry.excludedProjects) known.push(project);
    }
  }
  const { projectsByName } = projectDirectory(known);
  const projectKey = project => {
    if (clean(project.projectId)) return progressProjectKey(project);
    const ids = projectsByName.get(norm(project.projectName));
    if (!ids) return progressProjectKey(project);
    return ids.size === 1 ? 'id:' + ids.values().next().value : '';
  };
  for (const [list, keys] of excluded) for (const project of list) keys.add(projectKey(project));
  return { projectKey, excluded };
}

function progress(rows, files, lookup, issue) {
  const byKey = new Map(), assignments = new Map();
  const scope = files.b2b?.length && progressScope(rows, files.b2b);
  for (const scene of purchasing) {
    for (const entry of files[scene] || []) {
      const matches = lookup(entry).filter(row => row.scene === scene);
      const label = entry.borrow ? '借调明细' : SCENES[scene] + '进度';
      if (matches.length !== 1 || matches[0].ambiguous || !clean(entry.po) || (!entry.borrow && !clean(entry.code))) {
        issue(scene, label, entry, '找不到本场景唯一采购明细');
        continue;
      }
      const row = matches[0];
      if (scene === 'b2b' && (entry.fileProject || entry.excludedProjects?.length)) {
        const project = scope.projectKey(row);
        if (scope.excluded.get(entry.excludedProjects)?.has(project)) continue;
        if (entry.fileProject && (row.projectPending || !project || project !== scope.projectKey(entry.fileProject))) {
          issue(scene, label, entry, '采购订单项目待确认或与进度表所属项目不一致');
          continue;
        }
      }
      if (entry.borrow) {
        if (!amount(entry.qty) || !compatible(row.unit, entry.unit)) {
          issue(scene, label, entry, '借调数量或单位待核对');
          continue;
        }
        row.borrowEvents.push({ qty: entry.qty, note: clean(entry.note) });
        row.borrowed = sum([row.borrowed, entry.qty]);
      } else {
        if (!byKey.has(row.key)) byKey.set(row.key, []);
        byKey.get(row.key).push(entry);
      }
    }
  }
  for (const entry of files.assignments || []) {
    const pos = unique(lookup(entry, true).filter(row => row.scene === 'b2b').map(row => row.poKey));
    if (pos.length !== 1) {
      issue('b2b', '2B 订单跟单分工表', entry, '无法定位唯一的 2B 采购订单，请核对采购组织');
      continue;
    }
    if (!assignments.has(pos[0])) assignments.set(pos[0], []);
    assignments.get(pos[0]).push(entry);
  }
  for (const row of rows) {
    const entries = byKey.get(row.key) || [];
    for (const field of ['production', 'shipped', 'expected', 'reason', 'note']) {
      const values = unique(entries.map(e => e[field]).filter(v => v != null && v !== ''));
      if (values.length > 1) warn(row, '同一采购行存在不同进度填报');
      row[field] = values.length === 1 ? values[0] : field === 'shipped' ? null : '';
    }
    row.reported = entries.length > 0;
    if (!row.reported) row.production = '本次未填报';
    row.owners = row.scene === 'b2b' ? assignments.get(row.poKey) || [] : row.scene === 'stock' ? entries : [];
  }
}

function partStatus(source, byArrangement) {
  if (byArrangement) {
    const value = source.replace(/\s+/g, '');
    if (['', '否', '未安排', '待安排'].includes(value)) return '待安排';
    // 允许在明确的安排标记后附日期，例如「是11.2」。不从任意备注推断完成。
    if (/^(是|已安排|已完成|完成)(?:(?:\d{4}[-./年])?\d{1,2}[-./月]\d{1,2}日?)?$/.test(value)) return '已完成';
    return '待核对';
  }
  if (['已完成', '完成', '是', '已办结', '已结束'].includes(source)) return '已完成';
  if (['进行中', '未完成', '待处理', '待跟进', '处理中', '否', '未开始', '待采购', '采购中'].includes(source)) return '进行中';
  return '待核对';
}

function deadlineTags(row, today, includeExpected) {
  const tags = [], days = daysBetween(row.due, today);
  if (days != null && days <= 7) tags.push(days < 0 ? '已逾期' : '7天内到期');
  if (includeExpected && daysBetween(row.expected, row.due) > 0) tags.push('预计延期');
  return tags;
}

function partRows(parts, issue, today, manual, version) {
  const rows = [];
  // 备货 OA 可以多次申请相同物料。表内常无行号，物料编码也可能还没创建。
  const occurrences = new Map(), identical = new Map();
  const grouped = group(parts || [], part => {
    if (!part.isPartsOA) return key('parts', part.po, part.line || part.code);
    const identity = part.line ? key('line', part.line)
      : key('item', part.department, part.warehouse, part.code, part.sku, part.name);
    const base = key('parts-oa', part.po, identity);
    const n = (occurrences.get(base) || 0) + 1;
    occurrences.set(base, n);
    return key(base, n);
  });
  for (const [id, entries] of grouped) {
    const part = entries[0];
    if (!clean(part.po)) {
      issue('parts', '配件需求总表', part, '需求单号缺失');
      continue;
    }
    const byArrangement = part.isPartsOA && Object.hasOwn(part, 'arrangement');
    const sourceStatus = byArrangement ? clean(part.arrangement) : unique(entries.map(e => clean(e.status))).join('、');
    const status = partStatus(sourceStatus, byArrangement);
    const row = { ...part, scene: 'parts', key: id, poKey: key('parts', part.po), sourceStatus, status,
      owners: entries, ambiguous: entries.length > 1, issue: '' };
    if (byArrangement) {
      const ready = [part.boxLength, part.boxWidth, part.boxHeight].every(n => Number.isFinite(n) && n > 0);
      row.readiness = ready ? '已备好' : '未备好';
      row.reminderBatch = status === '待安排' ? 'arrange' : status === '已完成' && !ready ? 'prepare' : '';
      row.reminderTags = deadlineTags(row, today, true);
    }
    if (part.isPartsOA) {
      const { sourceRow, sourceSheet, ...values } = part;
      const signature = JSON.stringify(values, Object.keys(values).sort());
      if (!identical.has(signature)) identical.set(signature, []);
      identical.get(signature).push(row);
      if (!clean(row.code)) warn(row, '物料编码为空');
      if (!clean(row.sku)) warn(row, '系统 SKU 为空');
      if (!amount(row.qty) || row.qty === 0) warn(row, '备货数量缺失、无效或为零');
    }
    if (row.ambiguous) {
      row.status = '待核对';
      warn(row, '需求单明细重复或缺少唯一分录标识');
    }
    if (status === '待核对') warn(row, byArrangement ? '无法识别是否安排，请核对原表' : '需求状态缺失、冲突或无法识别');
    rows.push(row);
  }
  // 同一版本只需核对一次。即使文件完全相同，新上传也必须重新提示。
  for (const [signature, members] of identical) {
    if (members.length < 2) continue;
    const id = 'parts-duplicate:' + version + ':' + createHash('sha256').update(signature).digest('hex');
    const accepted = version > 0 && manual.get(id)?.duplicateAccepted === true;
    for (const row of members) {
      row.duplicateGroup = id;
      row.duplicateAccepted = accepted;
      row.duplicate = !accepted;
      if (!accepted) warn(row, '疑似重复，已按原表保留');
    }
  }
  return rows;
}

function dimensions(rows, files) {
  const products = group(files.category || [], p => norm(p.code));
  const buyers = group(files.buyers || [], p => key(p.supplier, p.code));
  const domestic = group(files.domestic || [], p => norm(p.sku));
  const lingxing = group(files.lingxing || [], p => norm(p.code));
  for (const row of rows) {
    if (!row.code) continue;
    const product = products.get(norm(row.code)) || [];
    const values = (records, field) => {
      const candidates = unique((records || []).map(p => clean(p[field])).filter(Boolean));
      if (candidates.length > 1) warn(row, '维度表匹配冲突');
      return candidates.length === 1 ? candidates[0] : '';
    };
    if (!row.isPartsOA) row.sku ||= values(product, 'sku') || values(lingxing.get(norm(row.code)), 'sku');
    row.brand = values(product, 'brand') || (row.sku && values(domestic.get(norm(row.sku)), 'brand'));
    if (row.supplier) row.buyer ||= values(buyers.get(key(row.supplier, row.code)), 'buyer');
    if (files.category && !product.length) warn(row, '商品分类缺少物料');
  }
}

function projectDirectory(rows) {
  const projectsByName = new Map(), names = new Map();
  for (const { projectId, projectName } of rows) {
    if (!clean(projectId) || !clean(projectName)) continue;
    if (!projectsByName.has(norm(projectName))) projectsByName.set(norm(projectName), new Set());
    projectsByName.get(norm(projectName)).add(norm(projectId));
    names.set(norm(projectId), clean(projectName));
  }
  return { projectsByName, names };
}

function projects(rows, manual) {
  const b2b = rows.filter(r => r.scene === 'b2b');
  const { projectsByName, names } = projectDirectory(b2b);
  for (const lines of group(b2b, row => row.poKey).values()) {
    const chosen = lines.map(r => manual.get(r.key)).find(m => m?.projectId || m?.projectName);
    const ids = unique(lines.map(r => norm(r.sourceProjectId)).filter(Boolean));
    const labels = unique(lines.map(r => clean(r.sourceProjectName)).filter(Boolean));
    const candidates = [...(projectsByName.get(norm(labels[0])) || [])];
    const id = ids[0] || (candidates.length === 1 ? candidates[0] : '');
    const label = labels[0] || names.get(id) || '';
    const changed = chosen && lines.some(row => {
      const original = manual.get(row.key);
      if (original && Object.hasOwn(original, 'sourceProjectId') && same(original.sourceProjectId, row.sourceProjectId)
        && same(original.sourceProjectName, row.sourceProjectName)) return false;
      return (row.sourceProjectId && !same(row.sourceProjectId, chosen.projectId))
        || (row.sourceProjectName && chosen.projectName && !same(row.sourceProjectName, chosen.projectName));
    });
    const ambiguous = !id && (!label || candidates.length > 1);
    for (const row of lines) {
      row.projectPending = Boolean(chosen ? changed : (ids.length > 1 || labels.length > 1 || ambiguous));
      row.projectId = chosen ? clean(chosen.projectId) : id;
      row.projectName = clean(chosen?.projectName) || names.get(norm(row.projectId)) || label;
      if (changed) warn(row, '项目字段与原确认结果不一致');
    }
  }
}

export function resolveProgressProject(orders, overrides = [], records, hint = {}) {
  const invalid = message => { throw Object.assign(new Error(message), { status: 422 }); };
  if (!records?.length) invalid('进度表没有可用明细');
  const rejected = [];
  const rows = prepareOrders({ orders }, (scene, source, record) => rejected.push(record));
  const manual = new Map(overrides.map(m => [m.key, m]));
  projects(rows, manual);
  const lookup = orderIndex([...rows, ...rejected]);
  let projectId = '', projectName = '';
  function include(project) {
    if (!compatible(projectId, project.projectId) || !compatible(projectName, project.projectName)) {
      invalid('进度表包含多个项目或与所选项目不一致，请按项目分别上传');
    }
    projectId ||= clean(project.projectId);
    projectName ||= clean(project.projectName);
  }
  for (const record of records) {
    let matches = lookup(record);
    if (!matches.length) matches = lookup(record, true);
    for (const row of matches) {
      if (row.scene !== 'b2b') invalid('进度表包含非 2B 订单或采购场景有冲突，请核对采购订单');
      if (row.projectPending) invalid('请先确认采购订单的项目归属，再上传进度表');
      include(row);
    }
    include(record);
  }
  include(hint);
  if (!projectId && !projectName) invalid('无法识别所属项目，请填写项目编号或项目名称');
  const confirmed = rows.filter(r => r.scene === 'b2b' && !r.projectPending);
  const { projectsByName, names } = projectDirectory(confirmed);
  if (!projectId) {
    const ids = projectsByName.get(norm(projectName));
    if (ids?.size > 1) invalid('项目重名，请填写项目编号');
    if (ids?.size) projectId = ids.values().next().value;
  }
  include({ projectName: names.get(norm(projectId)) });
  if (projectId && confirmed.some(row => same(projectId, row.projectId)
      && !compatible(projectName, row.sourceProjectName) && !progressProjectKey(manual.get(row.key)))) {
    invalid('采购订单中同一项目编号对应多个项目名称，请核对');
  }
  if (projectId.length > 160 || projectName.length > 160) invalid('项目编号和名称分别不能超过 160 个字');
  return { projectId, projectName };
}

function assign(rows, users, electricId, manual, history, today) {
  const people = users.filter(u => u.role === 'staff' && u.enabled !== false && u.active !== false);
  const past = group(history, event => event.key);
  for (const events of past.values()) events.sort((a, b) => a.date.localeCompare(b.date));
  const byOrder = group(rows, row => row.poKey);
  for (const lines of byOrder.values()) {
    const scene = lines[0].scene;
    const candidates = people.filter(p => p.scenes.includes(scene));
    const whole = scene === 'b2b' && lines.map(r => manual.get(r.key)).find(m => m?.ownerId);
    const finished = scene === 'electric' && lines.every(r => ['已入库', '已关闭'].includes(r.status) && r.toStore === 0);
    for (const row of lines) {
      const m = manual.get(row.key) || {};
      const events = past.get(row.key) || [];
      const previous = events.at(-1)?.ownerId;
      const override = whole || m;
      const sources = unique(row.owners.map(e => clean(e.owner)));
      delete row.owners;
      row.sourceOwner = sources.filter(Boolean).join('、');
      const matches = candidates.filter(u => row.sourceOwner && sources.length === 1 &&
        (same(u.displayName, row.sourceOwner) || same(u.username, row.sourceOwner)));
      row.sourceOwnerId = matches.length === 1 ? matches[0].id : '';
      row.manual = Boolean(override.ownerId);
      let ownerId = override.ownerId || row.sourceOwnerId;
      if (scene === 'electric') ownerId = finished ? events.findLast(e => e.ownerId)?.ownerId || electricId : electricId;
      if (scene === 'stock' && !row.reported && row.status === '已入库' && !ownerId) ownerId = previous;
      const person = !row.ambiguous && candidates.find(u => u.id === ownerId);
      row.ownerId = person?.id || '';
      row.owner = person?.displayName || person?.username || '';
      row.unassigned = !row.ownerId;
      row.conflict = row.manual && sources.length > 0 && row.sourceOwnerId !== override.ownerId
        && override.acceptedOwner !== row.sourceOwner;
      row.assessmentPending = false;
      row.assessedId = '';
      if (['stock', 'electric'].includes(scene) && validDate(row.due) && row.due <= today && amount(row.qty) && row.qty > 0 && !row.ambiguous) {
        const assessment = m.assessedDue === row.due ? m.assessedId : '';
        row.assessedId = assessment || (row.due === today ? row.ownerId : events.findLast(e => e.date <= row.due)?.ownerId) || '';
        row.assessmentPending = !row.assessedId;
      }
    }
  }
}

export function buildFulfillment({ files = {}, users = [], electricId, overrides = [], history = [], today, partsVersion = 0 }) {
  const issues = [];
  const issue = (scene, source, record, message) => issues.push({ scene, source, po: record.po, code: record.code,
    doc: record.doc, line: record.line, qty: record.qty, department: record.department, projectId: record.projectId,
    projectName: record.projectName, sourceSheet: record.sourceSheet, sourceRow: record.sourceRow, issue: message });
  const rows = prepareOrders(files, issue);
  const manual = new Map(overrides.map(m => [m.key, m]));
  projects(rows, manual);
  const lookup = orderIndex(rows);
  deliveries(rows, files, lookup, today, issue);
  progress(rows, files, lookup, issue);
  rows.push(...partRows(files.parts, issue, today, manual, partsVersion));
  dimensions(rows, files);
  assign(rows, users, electricId, manual, history, today);
  // Orphan source records are kept out of order counts and only returned after scope checks.
  Object.defineProperty(rows, 'issues', { value: issues });
  return rows;
}

function reminders(row, today) {
  const tasks = [], days = daysBetween(row.due, today);
  const add = (type, qty) => {
    const tags = [];
    if (type === '待核对') tags.push('待核对');
    else {
      tags.push(...deadlineTags(row, today, type === '待收料' || row.isPartsOA));
      if (type === '已收待入库') tags.push('待入库');
    }
    tasks.push({ key: row.key, type, qty, tags, days });
  };
  if (row.scene === 'parts') {
    if (row.status === '进行中' || row.status === '待安排') add('配件跟进', row.qty ?? null);
    if (row.reminderBatch === 'prepare') add('已安排未备好', row.qty ?? null);
  } else if (row.qty > 0) {
    if (!row.closed && row.toReceive > 0) add('待收料', row.toReceive);
    if (row.toStore > 0) add('已收待入库', row.toStore);
  }
  if (row.issue) add('待核对', null);
  return tasks;
}

function projectSummary(rows) {
  const confirmed = rows.filter(r => r.scene === 'b2b' && !r.projectPending);
  return [...group(confirmed, progressProjectKey).values()].map(lines => {
    const orders = [...group(lines, row => row.poKey).values()];
    const received = orders.filter(items => items.every(r => r.qty > 0 && r.toReceive === 0)).length;
    const stored = orders.filter(items => items.every(r => r.qty > 0 && r.stored >= r.qty)).length;
    const closed = lines.every(r => r.qty > 0 && (r.toReceive === 0 || (r.closed && r.toReceive > 0)));
    return { projectId: lines[0].projectId, projectName: lines[0].projectName,
      status: received === orders.length ? '采购完成' : closed ? '已结案，未收齐' : '采购进行中',
      total: orders.length, received, stored };
  });
}

function resultCounts(groups, quantity = false) {
  // The two document streams can be uploaded or corrected independently.
  const eligible = groups.filter(lines => lines.every(r => r.receiptOnTime != null || r.storageOnTime != null));
  const count = (items, field) => quantity ? sum(items.map(lines => lines[0][field])) : items.length;
  const result = { total: count(eligible, 'qty') };
  for (const [name, field] of [['received', 'receiptOnTime'], ['stored', 'storageOnTime']]) {
    const valid = eligible.filter(lines => lines.every(r => r[field] != null));
    result[name + 'Total'] = count(valid, 'qty');
    result[name] = quantity ? count(valid, field + 'Qty') : valid.filter(lines => lines.every(r => r[field])).length;
  }
  return result;
}

function performance(rows, assessedId, today) {
  const eligible = r => !r.ambiguous && amount(r.qty) && r.qty > 0 && validDate(r.due) && r.due <= today
    && (!assessedId || r.assessedId === assessedId);
  const lines = rows.filter(eligible);
  // Test every line of the original order before applying the personal scope.
  const orders = [...group(rows, r => r.poKey).values()].filter(items => items.every(eligible));
  const material = group(lines, r => key(r.code, r.unit));
  return { lines: resultCounts(lines.map(r => [r])), orders: resultCounts(orders),
    quantities: [...material.values()].map(items => ({ code: items[0].code, unit: items[0].unit,
      ...resultCounts(items.map(r => [r]), true) })) };
}

export function viewFulfillment(all, viewer, today) {
  const manager = viewer.role === 'admin' || viewer.role === 'manager';
  const personal = viewer.role === 'staff' && Boolean(viewer.id);
  const allowed = scene => (personal || manager) && viewer.scenes.includes(scene);
  const rows = all.filter(row => allowed(row.scene) && (manager || viewer.id === row.ownerId)).map(row => {
    if (manager) return row;
    const { assessedId, assessmentPending, sourceOwner, sourceOwnerId, conflict, manual, sourceProjectId, sourceProjectName, duplicateGroup, ...detail } = row;
    return detail;
  });
  const metrics = {};
  for (const scene of ['stock', 'electric']) {
    if (allowed(scene)) metrics[scene] = performance(all.filter(r => r.scene === scene), personal ? viewer.id : null, today);
  }
  const issues = manager ? (all.issues || []).filter(i => i.scene ? allowed(i.scene) : purchasing.every(allowed)) : [];
  return { rows, tasks: rows.flatMap(row => reminders(row, today)), projects: projectSummary(rows), metrics, issues };
}
