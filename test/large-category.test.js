import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readDimension } from '../server/dimensions.js';

test('商品分类的已生效 JSON 超过 20 MiB 仍可读取全部映射字段且源库不变', t => {
  const dir = mkdtempSync(join(tmpdir(), 'fulfillment-large-category-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'source.sqlite');
  const count = 10000;
  const code = n => String(n).padStart(8, '0');
  const note = '示例'.repeat(330);
  const db = new DatabaseSync(filename);
  try {
    db.exec('CREATE TABLE dimension_files(slot_id TEXT PRIMARY KEY, rows_json TEXT, applied INTEGER)');
    const json = JSON.stringify(Array.from({ length: count }, (_, i) => ({
      materialCode: code(i), sku: code(i + count), brand: '示例品牌', productType: '成品',
      raw: { 物料编码: code(i), 说明: note },
    })));
    const size = Buffer.byteLength(json);
    assert.ok(size > 20 * 1024 ** 2 && size < 21 * 1024 ** 2);
    db.prepare('INSERT INTO dimension_files VALUES (?, ?, 1)').run('productCategory', json);
  } finally { db.close(); }

  const before = readFileSync(filename);
  const report = {};
  const rows = readDimension(filename, 'category', report);
  assert.ok(report.bytes > 20 * 1024 ** 2);
  assert.equal(rows.length, count);
  rows.forEach((row, i) => {
    assert.equal(row.code, code(i));
    assert.equal(row.sku, code(i + count));
    assert.equal(row.brand, '示例品牌');
    assert.equal(row.productType, '成品');
  });
  assert.ok(before.equals(readFileSync(filename)), '只读同步不应修改采购跟单源库');
});
