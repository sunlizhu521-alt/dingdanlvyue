import test from 'node:test';
import assert from 'node:assert/strict';
import { partsDigest } from '../server/parts-digest.js';

const day = '2026-12-23';
const row = (overrides = {}) => ({
  po: 'OA-001', isPartsOA: true, arrangement: '否', department: '仓储', owner: '跟单甲', qty: 2,
  name: '内部配件', code: 'ITEM-001', sku: 'SKU-001', supplier: '内部供应商', note: '备注勿发', due: day, ...overrides,
});
const url = 'https://129.211.9.242/zijintaizhang/dingdanlvyue/?parts=';

test('配件按是否安排、是否准备好分批，各发一条汇总，重复行保留，多标签不重复计行', () => {
  const { messages, count } = partsDigest([
    row(), row(), row({ due: '2026-12-22', expected: day }),
    row({ arrangement: '是11.2', due: '2026-12-30', boxLength: 1, boxWidth: 2, boxHeight: 0 }),
  ], day);
  assert.equal(count, 4);
  assert.equal(messages.length, 2);
  const [arrange, prepare] = messages;
  assert.match(arrange, /是否安排/);
  assert.match(arrange, /2026-12-23 +共 3 行/);
  assert.match(arrange, /逾期 1 行，7 天内到期 2 行，预计延期 1 行/);
  assert.ok(arrange.endsWith(url + 'arrange'));
  assert.match(prepare, /是否准备好/);
  assert.match(prepare, /2026-12-23 +共 1 行/);
  assert.match(prepare, /逾期 0 行，7 天内到期 1 行，预计延期 0 行/);
  assert.ok(prepare.endsWith(url + 'prepare'));
});

test('空批次不发送，无明细、非备货 OA、已备好或其他场景均排除', () => {
  const empty = { count: 0, messages: [] };
  assert.deepEqual(partsDigest(undefined, day), empty);
  assert.deepEqual(partsDigest([], day), empty);
  assert.deepEqual(partsDigest([
    row({ arrangement: '是', boxLength: 1, boxWidth: 2, boxHeight: 3 }),
    row({ scene: 'stock' }), row({ slotId: 'schedule' }),
    { po: 'OA-002', status: '进行中', due: day },
  ], day), empty);
  const { messages } = partsDigest([row({ arrangement: '是', due: '2026-12-22' })], day);
  assert.equal(messages.length, 1);
  assert.ok(messages[0].endsWith(url + 'prepare'));
});

test('是否安排空白按待安排提醒，两批均纳入无日期与超过七天的需求', () => {
  const { count, messages } = partsDigest([
    row({ arrangement: '', due: null }),
    row({ arrangement: '否', due: '2026-12-31', expected: '2027-01-01' }),
    row({ arrangement: '是', due: '' }),
    row({ arrangement: '是', due: '2026-12-31' }),
  ], day);
  assert.equal(count, 4);
  assert.equal(messages.length, 2);
  for (const text of messages) {
    assert.match(text, /共 2 行/);
    assert.match(text, /逾期 0 行，7 天内到期 0 行/);
  }
  assert.match(messages[0], /预计延期 1 行/);
  assert.match(messages[1], /预计延期 0 行/);
});

test('大批量只发汇总及固定系统链接，不含表内文本、人员名单或定向提醒', () => {
  const parts = Array.from({ length: 500 }, (_, i) => row({ owner: '跟单甲\n@all' + i, warehouse: '内部仓' }));
  const { count, messages } = partsDigest(parts, day);
  assert.equal(count, parts.length);
  assert.equal(messages.length, 1);
  assert.ok(messages[0].endsWith(url + 'arrange'));
  assert.doesNotMatch(messages[0], /@|跟单甲|OA-001|ITEM-001|SKU-001|内部配件|内部仓|内部供应商|备注勿发/);
  assert.ok(Buffer.byteLength(messages[0]) < 4096);
});
