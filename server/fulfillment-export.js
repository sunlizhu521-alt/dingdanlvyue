import ExcelJS from 'exceljs';
import { SCENES } from '../shared/fulfillment.js';
import { matchesFilters, PARTS_FILTERS } from '../shared/fulfillment-filter.js';
import { fail } from '../../storage.js';

export function selectRows(rows, query) {
  for (const [field, value] of Object.entries(query)) {
    if (!['scene','status','ownerId','projectId','projectName','q','duplicate',...PARTS_FILTERS].includes(field) ||
        typeof value !== 'string' || value.length > 250) throw fail(400, '导出条件无效');
  }
  return rows.filter(row => matchesFilters(row, query));
}

const common = [['scene','场景'],['department','需求部门'],['po','单据编号'],['line','行号'],['owner','跟单人'],['status','履约状态'],['due','交期','date'],['code','物料编码'],['name','物料名称'],['unit','单位'],['qty','数量','qty']];
const purchase = [['org','采购组织'],['supplier','供应商'],['buyer','下单人'],['projectId','项目编号'],['projectName','项目名称'],['brand','品牌'],['sku','SKU'],['production','生产进度'],['shipped','已发货','qty'],['expected','预计交付日','date'],['received','已收料','qty'],['stored','已入库','qty'],['toReceive','待收料','qty'],['toStore','已收待入库','qty'],['receivedDate','收齐日期','date'],['storedDate','入齐日期','date'],['receiptOnTime','按期收料','flag'],['storageOnTime','按期入库','flag'],['borrowed','借调数量','qty'],['reason','未履约原因']];
const partsOa = [
  ['department','需求部门'], ['applicant','需求提出人'], ['warehouse','入库仓'], ['po','备货OA'],
  ['code','物料编码'], ['sku','系统SKU'], ['name','中文名称'], ['due','希望发货时间','date'],
  ['qty','备货数量','qty'], ['note','备注'], ['sourceOwner','采购跟单员'], ['supplier','供应商'],
  ['leadDays','供应商标准交期（天数）','qty'], ['expected','预估交付时间','date'], ['arrangement','是否安排'],
  ['packQty','大包数量','qty'], ['boxLength','长（单箱规格）','qty'], ['boxWidth','宽（单箱规格）','qty'],
  ['boxHeight','高（单箱规格）','qty'], ['weight','重量','qty'], ['purchaseRef','采购订单号'],
  ['status','履约状态'], ['owner','系统跟单人'], ['sourceSheet','原工作表'], ['sourceRow','原表行号'], ['issue','核对事项'],
  ['readiness','备货状态'],
];
function convert(key, type, raw) {
  if (raw == null || raw === '') return null;
  if (key === 'scene') return SCENES[raw];
  if (type === 'qty') return Number.isFinite(raw) ? raw : null;
  if (type === 'flag') return raw ? '是' : '否';
  if (type === 'date') {
    const day = new Date(raw + 'T00:00:00Z');
    return Number.isFinite(day.valueOf()) ? day : null;
  }
  return String(raw);
}
const length = value => Array.from(String(value ?? '')).reduce((n,c) => n + (c.charCodeAt(0)>255?2:1),0);
const edge = { style: 'thin', color: { argb: 'FFD8E0E6' } };
const border = { top: edge, bottom: edge, left: edge, right: edge };
export async function fulfillmentExport(rows) {
  if (!rows.length) throw fail(422, '当前筛选条件下没有可导出的明细');
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet('履约明细', {
    views: [{ state: 'frozen', xSplit: 3, ySplit: 1 }],
    pageSetup: { orientation: 'landscape', paperSize: 8, fitToPage: true, fitToHeight: 0, fitToWidth: 1 },
  });
  const onlyOA = rows.every(r => r.isPartsOA);
  const columns = onlyOA ? [...partsOa] : [...common];
  if (!onlyOA) {
    if (rows.some(r => r.scene === 'parts')) columns.push(['applicant','申请人']);
    if (rows.some(r => r.scene !== 'parts')) columns.push(...purchase);
    columns.push(['note','跟进备注'],['issue','核对事项']);
    if (rows.some(r => r.isPartsOA)) {
      const included = new Set(columns.map(([field]) => field));
      columns.push(...partsOa.filter(([field]) => !included.has(field)));
    }
  }
  sheet.columns = columns.map(([key, title, type]) => {
    const base = Math.max(length(title) + 6, type === 'date' ? 17 : 13);
    const width = type ? base : rows.reduce((w,r) => Math.min(42, Math.max(w,length(convert(key,type,r[key]))+5)),base);
    return { key, width };
  });
  function write(record) {
    const header = !record;
    const row = sheet.addRow([]);
    let lines = 1;
    columns.forEach(([key,title,type], i) => {
      const cell = row.getCell(i+1);
      const raw = record?.isPartsOA && key === 'sourceOwner' && !Object.hasOwn(record, 'sourceOwner')
        ? record.owner : record?.[key];
      cell.value = header ? title : convert(key,type,raw);
      cell.font = { name: '微软雅黑', size: 10, bold: header, color: { argb: header ? 'FFFFFFFF' : 'FF1D3649' } };
      cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: header ? 'FF076C75' : 'FFFFFFFF' } };
      cell.border = border;
      if (!header && type === 'qty') cell.numFmt = '0.00';
      if (!header && type === 'date') cell.numFmt = 'yyyy-mm-dd';
      if (typeof cell.value === 'string') lines = Math.max(lines,cell.value.split('\n').reduce((n,v) => n + Math.max(1,Math.ceil(length(v)/(sheet.getColumn(i+1).width-3))),0));
    });
    row.height = header ? 28 : Math.min(409, lines * 17 + 9);
  }
  write();
  rows.forEach(write);
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: sheet.rowCount, column: columns.length } };
  return book.xlsx.writeBuffer();
}
