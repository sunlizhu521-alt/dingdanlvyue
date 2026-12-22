import { DatabaseSync } from 'node:sqlite';

// These are the nine entries in the procurement dimension library. Other files
// in the same table (inventory, logistics and sales) are outside this integration.
const sourceSlots = {
  category: 'productCategory', buyers: 'purchaseAssignment', warehouses: 'spare1',
  locations: 'warehouseMaterialMap', lingxing: 'dimensionSpare', warehouseMap: 'lingxingWarehouseMap',
  domestic: 'spare2', reserve: 'dimensionSpare2', reserve3: 'dimensionSpare3',
};

const label = name => name.normalize('NFKC').replace(/\s/g, '').toLowerCase();
const aliases = {
  code: ['materialCode', 'code', '物料编码', '物料代码', '品号', '商品编码', '存货编码', '产品编码'],
  sku: ['lingxingSku', 'systemSku', 'sku', '领星SKU', '领星SKU编码', '系统SKU-必填', '系统SKU', '库存SKU', '商品SKU', 'MSKU', 'Seller SKU'],
  brand: ['brand', '品牌', '品牌名称', '商品品牌'],
  buyer: ['productLineDetailPurchaseOwner', '产品线明细-采购下单人', '产品线明细采购下单人', '产品线明细-下单人',
    '产品线明细下单人', 'purchaseOwner', 'buyer', '采购下单人', '下单人', '采购负责人', '采购员'],
  supplier: ['supplier', '供应商', '供应商全称', '供应商名称', 'productLineDetailSupplier', '产品线明细供应商',
    '产品线明细-供应商', '产品明细供应商', '产品明细-供应商', '产品线明细供应商名称', '产品线明细-供应商名称', 'supplierShortName', '供应商简称'],
};
const fields = Object.entries(aliases).map(([field, names]) => [field, names.map(label)]);
const isRecord = value => value && typeof value === 'object' && !Array.isArray(value);

// Prefer the source's configured mappings. Older uploads may have values only
// in their original sheet columns. Keep the full row for comparison and restore.
export function dimensionRow(record) {
  if (!isRecord(record)) throw new Error('维度表记录格式无效');
  const result = { ...record };
  const remaining = new Set(fields);
  let hasData = false;
  for (const source of [record, record.raw, record.rawRow, record._raw]) {
    if (!isRecord(source)) continue;
    const values = new Map();
    for (const [key, value] of Object.entries(source)) {
      if (value != null && typeof value !== 'object' && String(value).trim()) values.set(label(key), value);
    }
    if (!values.size) continue;
    hasData = true;
    for (const field of remaining) {
      const [name, names] = field;
      const match = names.find(alias => values.has(alias));
      if (match) {
        result[name] = values.get(match);
        remaining.delete(field);
      }
    }
  }
  if (!hasData) throw new Error('维度表含空白或无效记录');
  for (const [name] of remaining) result[name] = '';
  return result;
}

// The optional report lets the preview distinguish an absent source from a
// draft or an applied sheet with no rows, without exposing database details.
export function readDimension(filename, slot, report = {}) {
  if (typeof slot !== 'string' || !Object.hasOwn(sourceSlots, slot)) throw new Error('不支持的维度表');
  const id = sourceSlots[slot];
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    db.exec('BEGIN');
    const source = db.prepare(`SELECT applied,
      CASE WHEN applied=1 THEN length(CAST(rows_json AS BLOB)) END bytes,
      CASE WHEN applied=1 AND json_valid(rows_json) THEN json_type(rows_json) END kind
      FROM dimension_files WHERE slot_id=?`).get(id);
    if (!source || source.applied !== 1) {
      report.status = source ? '源表尚未生效' : '源系统未上传';
      return [];
    }
    report.bytes = source.bytes;
    if (source.kind !== 'array') throw new Error('维度表内容无法解析');
    // The source contains both the mapped columns and the entire original
    // worksheet row. Never materialize the full input JSON in V8.
    const each = db.prepare(`SELECT j.type, j.value
      FROM json_each((SELECT rows_json FROM dimension_files WHERE slot_id=? AND applied=1)) j`);
    const rows = [];
    for (const entry of each.iterate(id)) {
      if (entry.type !== 'object') throw new Error('维度表含无效记录');
      const row = dimensionRow(JSON.parse(entry.value));
      // Large product catalogs duplicate many unrelated Excel columns in raw.
      // Keep every mapped field and leave that extra copy in the source only.
      if (slot === 'category' && source.bytes > 20 * 1024 ** 2 && row.code) {
        delete row.raw;
        delete row.rawRow;
        delete row._raw;
      }
      rows.push(row);
    }
    if (!rows.length) report.status = '源表已生效但没有明细';
    return rows;
  } finally {
    db.close();
  }
}
