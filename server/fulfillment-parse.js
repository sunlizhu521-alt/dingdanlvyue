import { dimensionRow } from './dimensions.js';
import { Worker, workerData, parentPort } from 'node:worker_threads';
import { checkArchive } from '../../parser.js';
import { loadDeliveryWorkbook, isLegacyWorkbook } from '../../delivery-workbook.js';
import { normalizeWorksheetParts } from '../../xlsx-compat.js';
import { parseDate } from '../../payment-dates.js';
import { fail } from '../../storage.js';
import { MAX_UPLOAD_BYTES } from '../../../shared/constants.js';

const text = value => String(value ?? '').trim();
const label = value => text(value).normalize('NFKC').replace(/\s/g, '').toLowerCase();
const invalid = message => fail(422, message);
const cellValue = cell => cell.value && typeof cell.value === 'object' ? cell.result ?? null : cell.value;

function readNumber(value) {
  const s = text(value).normalize('NFKC');
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(s)) return null;
  const number = Number(s.replaceAll(',', ''));
  return Number.isFinite(number) && number <= Number.MAX_SAFE_INTEGER ? number : null;
}

function readDate(value, date1904) {
  const parsed = parseDate(value, date1904)?.date;
  return parsed?.length === 10 && parsed >= '1900-01-01' ? parsed : '';
}

// Process uploads outside the HTTP server and enforce the same limits as the ledger parser.
let busy = false;
export async function parseUpload(slot, bytes) {
  if (busy) throw fail(429, '正在解析其他履约文件，请稍后重试');
  busy = true;
  try {
    return await new Promise((resolve, reject) => {
      const worker = new Worker(new URL(import.meta.url), {
        workerData: { action: 'fulfillment', slot, bytes }, resourceLimits: { maxOldGenerationSizeMb: 384 },
      });
      const timeout = setTimeout(() => {
        reject(invalid('文件解析超时，请精简工作簿后上传'));
        void worker.terminate();
      }, 30_000);
      worker.once('message', msg => msg.error ? reject(invalid(msg.error)) : resolve(msg.data));
      worker.once('error', () => reject(invalid('解析失败，请检查文件大小和内容')));
      worker.once('exit', () => {
        clearTimeout(timeout);
        reject(invalid('文件解析中断，请重试'));
      });
    });
  } finally { busy = false; }
}

const purchase = {
  org: '采购组织|采购组织名称|组织', po: '采购订单号|采购订单编号|采购订单|订单编号|订单号',
  line: '采购订单行号|采购订单分录行号|采购订单明细行号|分录行号|明细行号|行号|分录号|分录内码',
  code: '物料编码|物料代码|产品编码|商品编码|物料.编码|配件编码', name: '物料名称|产品名称|商品名称|物料.名称|配件名称',
  unit: '单位|计量单位|采购单位|库存单位|收料单位|单位名称',
};
const owner = '跟单人|跟单人员|实际跟单人|跟单员|跟单人姓名|跟单负责人';
const note = '备注|说明';
const project = {
  projectId: '项目编号|项目编码|2B项目编号|项目代码', projectName: '项目名称|2B项目名称|项目',
};
const progress = {
  ...purchase, production: '生产进度|生产状态|生产阶段|生产情况',
  unprepared: '已下单未备料未生产|未备料未生产', prepared: '已备料未生产',
  producing: '生产中产品|在产品|生产中数量', finished: '完工未发产品|完工产品|完工数量',
  shipped: '已发货数量|发货数量|累计发货数量|已发数量', shippedDate: '实际发货日期|发货日期',
  expected: '预计交付日期|预计到货日期|预计交期|预计交货日期|预计交付时间|预计到货时间|生产中交付时间',
  reason: '未履约原因|延期原因|异常原因|原因详情', note,
};
const delivery = {
  ...purchase, po: '采购订单号|采购订单编号|源订单号|订单号',
  line: '采购订单行号|采购订单分录行号|采购订单明细行号|源订单行号',
  source: '源单单号|源单编号|源单据编号', sourceLine: '源单行号|源单分录行号|源分录行号',
  sourceType: '源单类型|源单单据类型|源单据类型', docLine: '分录行号|明细行号|行号|分录号',
};
const fields = {
  orders: {
    ...purchase, po: purchase.po + '|单据编号|单据号', qty: '采购数量|订单数量|订购数量|数量',
    supplier: '供应商名称|供应商|供货方|供货方名称|供应商.名称', department: '需求部门|需求部门名称|部门|部门名称|采购部门',
    ...project,
    due: '采购订单交期|采购交期|交货日期|交货时间|计划交货日期|要求交货日期|约定交货日期|交期|交付日期',
    buyer: '采购下单人|采购员|采购人员|下单人', closed: '行关闭状态|关闭状态|是否关闭|是否结案|订单状态|行状态',
  },
  receipts: {
    ...delivery, doc: '收料通知单号|收料通知单编号|收料单号|单据编号|单据号',
    date: '收料日期|收料时间|交付时间|交付日期|业务日期|单据日期|日期',
    qty: '收料数量|交货数量|通知数量|交付数量|实收数量|数量',
  },
  inbound: {
    ...delivery, doc: '采购入库单号|采购入库单编号|入库单号|单据编号|单据号',
    date: '入库日期|入库时间|交付日期|交付时间|业务日期|单据日期|日期',
    qty: '实收数量|入库数量|交付数量|数量', receipt: '收料通知单号|收料通知单编号|收料单号',
    receiptLine: '收料通知单行号|收料通知单分录行号|收料单行号',
  },
  stock: { ...progress, owner }, electric: progress, b2b: { ...progress, ...project },
  assignments: { org: purchase.org, po: purchase.po, owner },
  parts: {
    ...purchase, po: '备货OA|需求单号|需求单编号|需求编号|OA流程号|OA流程编号|流程编号|流程号|申请单号|表单编号|单据编号',
    qty: '备货数量|需求数量|申请数量|数量', department: '申请部门|需求部门|部门|部门名称',
    applicant: '需求提出人|申请人|需求人', due: '希望发货时间|要求交付日期|需求日期|要求到货日期|交付日期|交期',
    status: '完成状态|履约状态|处理状态|是否完成|状态', owner: '采购跟单员|' + owner, note,
    code: '物料编码（数字）-必填|' + purchase.code, sku: '系统SKU-必填|系统SKU|SKU',
    name: '中文名称|' + purchase.name, warehouse: '入库仓', supplier: '供应商|供应商名称',
    leadDays: '供应商标准交期（天数）', expected: '预估交付时间|预计交付日期', arrangement: '是否安排',
    packQty: '大包数量', boxLength: '长（单箱规格）|长cm（单箱规格）', boxWidth: '宽（单箱规格）|宽cm（单箱规格）',
    boxHeight: '高（单箱规格）|高cm（单箱规格）', weight: '重量|重量（kg）', purchaseRef: '采购订单号不需要创建用/|采购订单号',
  },
  borrow: { ...purchase, qty: '借调数量|借调量|数量', owner, note },
};
const required = {
  orders: ['po', 'code', 'qty', 'due', 'department'],
  receipts: ['doc', 'code', 'qty', 'date', 'po/source'], inbound: ['doc', 'code', 'qty', 'date', 'po/source/receipt'],
  stock: ['po', 'code', 'owner'], assignments: ['po', 'owner'], borrow: ['qty/code'],
  electric: ['po', 'code', 'production/unprepared/prepared/producing/finished/shipped/expected'],
  parts: ['po', 'department', 'owner', 'status'],
};
required.b2b = required.electric;

// Prefer the explicit purchase reference. A source reference alone may point to the receipt.
function traceDelivery(item, slot) {
  const fromReceipt = slot === 'inbound' && item.source && (item.sourceType?.includes('收料') ||
    (item.po && item.source !== item.po) || item.receipt === item.source);
  if (!fromReceipt) {
    item.po ||= item.source || '';
    item.line ||= item.sourceLine || '';
  }
  if (slot === 'inbound' && (fromReceipt || (!item.sourceType && item.source && !item.receipt))) {
    item.receipt ||= item.source;
    item.receiptLine ||= item.sourceLine || '';
  }
  delete item.source;
  delete item.sourceType;
  delete item.sourceLine;
}

const dimensionKeys = {
  category: '物料编码|物料代码', buyers: '供应商|供应商名称', warehouses: '仓库名称|仓库编码',
  locations: '物料编码|物料代码', lingxing: '领星SKU|领星SKU编码',
  warehouseMap: '领星仓库名称|金蝶仓库编码|金蝶仓库名称', domestic: '系统SKU-必填|系统SKU|商家编码|SKU',
  reserve: '', reserve3: '',
};
function aliases(names) { return names.split('|').map(label); }

function detect(sheet, slot) {
  const isDim = Object.hasOwn(dimensionKeys, slot);
  const map = isDim ? {} : fields[slot];
  let best;
  for (let i = 1; i <= Math.min(20, sheet.rowCount); i++) {
    const header = [];
    sheet.getRow(i).eachCell({}, (cell, col) => {
      const name = text(cellValue(cell));
      if (name) header.push({ name, label: label(name), col });
    });
    if (!header.length) continue;
    const columns = new Map();
    const duplicates = [];
    if (isDim) {
      for (const h of header) {
        if (columns.has(h.name)) duplicates.push(h.name);
        columns.set(h.name, h);
      }
    } else {
      for (const [key, choices] of Object.entries(map)) {
        for (const alias of aliases(choices)) {
          const matches = header.filter(h => h.label === alias);
          if (!matches.length) continue;
          if (matches.length > 1) duplicates.push(matches[0].name);
          columns.set(key, matches[0]);
          break;
        }
      }
    }
    const key = dimensionKeys[slot];
    const isPartsOA = slot === 'parts' && columns.get('po')?.label === label('备货OA');
    const needs = isPartsOA ? ['po', 'department', 'owner', 'status/arrangement'] : required[slot];
    const missing = isDim
      ? (key && !header.some(h => aliases(key).includes(h.label)) ? [key.split('|')[0]] : [])
      : needs.filter(group => !group.split('/').some(k => columns.has(k)))
        .map(group => group.split('/').map(k => map[k].split('|')[0]).join('或'));
    const score = columns.size - 100 * missing.length;
    if (!best || score > best.score) best = { sheet, slot, headerRow: i, columns, duplicates, missing, score, isPartsOA };
    if (isDim && !missing.length) break;
  }
  return best;
}

function rowOf(info, row, date1904, warn) {
  const { slot, columns } = info;
  const values = Object.fromEntries([...columns].map(([key, h]) => [key, cellValue(row.getCell(h.col))]));
  if (!Object.values(values).some(v => text(v))) return null;
  if (Object.hasOwn(dimensionKeys, slot)) return dimensionRow(values);
  const item = Object.fromEntries(Object.entries(values).map(([key, raw]) => {
    if (['date', 'due', 'expected', 'shippedDate'].includes(key)) {
      const date = readDate(raw, date1904);
      if (!date && (text(raw) || key === 'date' || (slot === 'orders' && key === 'due'))) warn(hint(key) + '缺失或格式错误');
      return [key, date];
    }
    if (['qty', 'shipped', 'unprepared', 'prepared', 'producing', 'finished', 'leadDays', 'packQty', 'boxLength', 'boxWidth', 'boxHeight', 'weight'].includes(key)) {
      const n = readNumber(raw);
      if (n == null && (text(raw) || key === 'qty')) warn(hint(key) + '缺失或无效');
      return [key, n];
    }
    return [key, text(raw)];
  }));
  function hint(key) { return columns.get(key).name; }
  if (slot === 'receipts' || slot === 'inbound') traceDelivery(item, slot);
  if (slot !== 'borrow' && !item.po && !item.receipt) {
    warn('缺少单据关联编号，本行不计入');
    return null;
  }
  if (slot === 'orders') item.closed = /^(是|关闭|已关闭|已结案|结案|已行关闭|1|true)$/i.test(item.closed);
  if (slot === 'borrow') item.borrow = true;
  if (columns.has('owner') && !item.owner) warn('跟单人为空，需核对分工');
  const stage = { unprepared: '未备料', prepared: '已备料', producing: '生产中', finished: '已完工' };
  const details = Object.entries(stage).filter(([key]) => item[key] != null).map(([key, name]) => name + ' ' + item[key]);
  if (details.length) item.production = [item.production, ...details].filter(Boolean).join(' · ');
  if (info.isPartsOA) {
    item.isPartsOA = true;
    if (!item.code) warn('物料编码为空，保留原需求行');
    if (!item.sku) warn('系统 SKU 为空');
  }
  if (slot === 'parts' && !(info.isPartsOA && columns.has('arrangement')) && !item.status) warn('需求完成状态为空');
  return item;
}

export async function parseFulfillment(slot, buffer) {
  if (!buffer.length || buffer.length > MAX_UPLOAD_BYTES) throw invalid('Excel 文件不能为空且不能超过 20 MB');
  if (!Object.hasOwn(fields, slot) && !Object.hasOwn(dimensionKeys, slot)) throw invalid('未知的履约文件类型');
  if (!isLegacyWorkbook(buffer)) {
    await checkArchive(buffer);
    buffer = await normalizeWorksheetParts(buffer);
  }
  const book = loadDeliveryWorkbook(buffer);
  const sheets = book.worksheets.filter(s => s.state === 'visible' && !/备份|汇总|合计/.test(s.name));
  const candidates = sheets.filter(s => slot !== 'stock' || !s.name.includes('借调')).map(s => detect(s, slot)).filter(Boolean);
  if (slot === 'stock' && candidates.some(c => c.sheet.name === '采购总览')) {
    candidates.splice(0, candidates.length, candidates.find(c => c.sheet.name === '采购总览'));
  }
  candidates.sort((a, b) => b.score - a.score);
  const valid = candidates.filter(c => !c.missing.length);
  if (!valid.length) throw invalid(candidates[0] ? '缺少必要字段 ' + candidates[0].missing.join('、') : '未找到可读取的数据表');
  if (slot === 'stock') {
    for (const sheet of sheets.filter(s => s.name.includes('借调'))) {
      const detail = detect(sheet, 'borrow');
      if (detail?.missing.length) throw invalid(sheet.name + ' 缺少借调数量或物料编码');
      if (detail) valid.push(detail);
    }
  }
  const rows = [], warnings = [];
  let issueCount = 0;
  for (const info of valid) {
    const { sheet, headerRow, duplicates } = info;
    if (duplicates.length) throw invalid(sheet.name + ' 表头重复，请核对 ' + duplicates.join('、'));
    sheet.eachRow({}, (row, n) => {
      if (n <= headerRow) return;
      const item = rowOf(info, row, book.properties.date1904, message => {
        issueCount++;
        if (warnings.length < 30) warnings.push(sheet.name + ' 第 ' + n + ' 行，' + message);
      });
      if (item) rows.push({ ...item, sourceSheet: sheet.name, sourceRow: n });
      if (rows.length > 100000) throw invalid('履约数据超过 100,000 行，请精简工作簿');
    });
  }
  if (!rows.some(r => !r.borrow)) throw invalid('没有可用的业务明细，未替换原文件');
  return { rows, issueCount, warnings, sheets: valid.map(x => x.sheet.name) };
}

if (workerData?.action === 'fulfillment') {
  try {
    const data = await parseFulfillment(workerData.slot, Buffer.from(workerData.bytes));
    parentPort.postMessage({ data });
  } catch (error) {
    parentPort.postMessage({ error: error.status === 422 ? error.message : '无法读取该工作簿，请检查 Excel 格式' });
  }
}
