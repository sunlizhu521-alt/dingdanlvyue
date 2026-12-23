// The funds ledger provides the identity only. These data scopes never grant finance access.
export const FULFILLMENT_PATH = '/zijintaizhang/dingdanlvyue';
export const PARTS_HISTORY_LIMIT = 5;
export function partsDuplicateGroups(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (row.scene !== 'parts' || !row.isPartsOA || !row.duplicateGroup) continue;
    if (!groups.has(row.duplicateGroup)) groups.set(row.duplicateGroup, { row, count: 0 });
    groups.get(row.duplicateGroup).count++;
  }
  return groups;
}

export const PARTS_DETAIL_COLUMNS = [
  ['department','需求部门'], ['applicant','需求提出人'], ['warehouse','入库仓'], ['po','备货OA'],
  ['code','物料编码（数字）-必填'], ['sku','系统SKU-必填'], ['name','中文名称'],
  ['due','希望发货时间','date'], ['qty','备货数量','qty'],
];
export const PARTS_LIST_COLUMNS = [
  ...PARTS_DETAIL_COLUMNS, ['sourceOwner','采购跟单员'], ['supplier','供应商'],
  ['expected','预估交付时间','date'], ['arranged','是否安排'], ['prepared','是否备好'],
];
export function partsListValue(row, key) {
  if (key === 'sourceOwner') return row.sourceOwner ?? row.owner;
  if (key === 'arranged') {
    if (row.arrangement == null) return null;
    return row.status === '已完成' ? '是' : row.status === '待安排' ? '否' : '待核对';
  }
  if (key === 'prepared') return row.readiness === '已备好' ? '是' : row.readiness === '未备好' ? '否' : null;
  return row[key];
}
export const SCENES = { stock: '常规备货', electric: '电控生产部', b2b: '2B 订单', parts: '仓储与品牌市场部配件' };
const procurement = ['stock', 'electric', 'b2b'];
export const SLOTS = [
  ['orders', '采购订单', procurement],
  ['receipts', '收料通知单', procurement],
  ['inbound', '采购入库单', procurement],
  ['stock', '订单履约总表', ['stock']],
  ['electric', '电控生产部进度表', ['electric']],
  ['b2b', '2B 订单进度表', ['b2b']],
  ['parts', '配件需求总表', ['parts']],
  ['assignments', '2B 订单跟单分工表', ['b2b']],
  ['category', '商品分类'], ['buyers', '采购分工'], ['warehouses', '仓库名称'],
  ['locations', '仓库与物料对照表'], ['lingxing', '领星SKU和物料编码对照'],
  ['warehouseMap', '领星&金蝶仓库对照'], ['domestic', '国内商品资料'],
  ['reserve', '备用'], ['reserve3', '备用3'],
].map(([id, label, scenes]) => ({ id, label, scenes: scenes || Object.keys(SCENES), dimension: !scenes }));
export const FILE_ACTIONS = { upload: '上传替换', download: '下载原件', restore: '版本恢复', sync: '一键同步', delete: '删除文件' };
export function supportsFileAction(slot, action) {
  if (action === 'delete') return slot.id === 'b2b';
  return action !== 'sync' || slot.dimension;
}
export const ROLES = { admin: '超级管理员', manager: '负责人', staff: '跟单人员' };
export function canManageFile(person, slot) {
  return person.role === 'admin' || (person.role === 'manager' && slot.scenes.every(scene => person.scenes.includes(scene)));
}
