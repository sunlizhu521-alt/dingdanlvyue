import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dimensionRow, readDimension } from '../server/dimensions.js';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'fulfillment-dimensions-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'source.sqlite');
  function save(entries) {
    const temporary = filename + '.tmp';
    const db = new DatabaseSync(temporary);
    try {
      db.exec('CREATE TABLE dimension_files(slot_id TEXT PRIMARY KEY, rows_json TEXT, applied INTEGER)');
      const put = db.prepare('INSERT INTO dimension_files VALUES(?,?,?)');
      for (const [id, rows, applied = 1] of entries) {
        put.run(id, typeof rows === 'string' ? rows : JSON.stringify(rows), applied);
      }
    } finally { db.close(); }
    renameSync(temporary, filename);
  }
  return { dir, filename, save };
}

test('仅读取九个指定维度槽位，按已应用版本匹配，不改动源库', t => {
  const { dir, filename, save } = fixture(t);
  const cases = [
    ['category', 'productCategory', { materialCode: '0001', sku: '123', brand: '品牌甲' }, 'code', '0001'],
    ['buyers', 'purchaseAssignment', { purchaseOwner: '甲', productLineDetailPurchaseOwner: '乙' }, 'buyer', '乙'],
    ['warehouses', 'spare1', { warehouseName: '一号仓' }, 'warehouseName', '一号仓'],
    ['locations', 'warehouseMaterialMap', { materialCode: '0002', businessUnit: '家居' }, 'code', '0002'],
    ['lingxing', 'dimensionSpare', { lingxingSku: 'LX01' }, 'sku', 'LX01'],
    ['warehouseMap', 'lingxingWarehouseMap', { kingdeeWarehouseName: '二号仓' }, 'kingdeeWarehouseName', '二号仓'],
    ['domestic', 'spare2', { systemSku: 'SYS01', merchantCode: '0003' }, 'sku', 'SYS01'],
    ['reserve', 'dimensionSpare2', { 自定义字段: 0 }, '自定义字段', 0],
    ['reserve3', 'dimensionSpare3', { 备用字段: '有效' }, '备用字段', '有效'],
  ];
  save(cases.map(([, id, data]) => [id, [data]]));
  const before = readFileSync(filename);
  for (const [slot, , , key, value] of cases) {
    const rows = readDimension(filename, slot);
    assert.equal(rows.length, 1);
    assert.equal(rows[0][key], value);
  }
  for (const other of ['inventorySummaryFile1', 'orders', 'assignments', 'constructor', '__proto__', ['buyers']]) {
    assert.throws(() => readDimension(filename, other), /不支持/);
  }
  assert.deepEqual(readFileSync(filename), before);
  assert.deepEqual(readdirSync(dir), ['source.sqlite']);
});

test('手动上传及源表使用相同字段规范，显式映射优先，中文列及原始行回退，保留零与前导零', () => {
  const row = dimensionRow({
    materialCode: '0001', purchaseOwner: '', raw: {
      物料编码: '其他编码', '领星 ＳＫＵ': '0009', 品牌名称: '测试', '产品线明细-采购下单人': '丙', 供应商名称: '供应商甲',
    },
  });
  assert.deepEqual([row.code, row.sku, row.brand, row.buyer, row.supplier], ['0001', '0009', '测试', '丙', '供应商甲']);
  const direct = dimensionRow({ 物料编码: 0, '系统SKU-必填': '0009', 下单人: '甲', 跟单人: '乙', 供应商: '供应商乙' });
  assert.deepEqual([direct.code, direct.sku, direct.buyer, direct.supplier], [0, '0009', '甲', '供应商乙']);
  assert.equal(dimensionRow({ 跟单人: '甲' }).buyer, '');
  assert.equal(dimensionRow({ supplierShortName: '简称', supplier: '全称' }).supplier, '全称');
});

test('无文件时不创建库，缺表或损坏时拒绝整批，草稿和空槽位不生效，换库后可读新版', t => {
  const { dir, filename, save } = fixture(t);
  const read = () => readDimension(filename, 'category');
  assert.throws(read);
  assert.deepEqual(readdirSync(dir), []);
  new DatabaseSync(filename).close();
  assert.throws(read);
  save([['productCategory', '损坏内容', 0]]);
  const draft={}, missing={}, empty={};
  assert.deepEqual(readDimension(filename,'category',draft),[]);
  assert.deepEqual(readDimension(filename,'buyers',missing),[]);
  assert.deepEqual(draft,{status:'源表尚未生效'});
  assert.deepEqual(missing,{status:'源系统未上传'});
  assert.deepEqual(read(), []);
  assert.deepEqual(readDimension(filename, 'buyers'), []);
  save([['productCategory', []]]);
  assert.deepEqual(read(), []);
  assert.deepEqual(readDimension(filename,'category',empty),[]);
  assert.equal(empty.status,'源表已生效但没有明细');
  for (const rows of ['损坏内容', {}, null, [{ code: 'A' }, null], [[]], ['非对象'], [{}], [{ raw: {}, sku: '  ' }]]) {
    save([['productCategory', rows]]);
    assert.throws(read, /维度表/);
  }
  save([['productCategory', [{ materialCode: '0002' }]]]);
  assert.equal(read()[0].code, '0002');
});
