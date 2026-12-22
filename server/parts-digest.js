import { buildFulfillment } from './fulfillment-engine.js';
import { FULFILLMENT_PATH } from '../shared/fulfillment.js';

const url = 'https://129.211.9.242' + FULFILLMENT_PATH + '/?parts=';

export function partsDigest(parts, day) {
  const records = (parts ?? []).filter(r => r && (!r.scene || r.scene === 'parts') && (!r.slotId || r.slotId === 'parts'));
  const rows = buildFulfillment({ files: { parts: records }, today: day });
  const pending = rows.filter(row => row.reminderBatch);
  const messages = [];
  function summarize(page, title, status) {
    const group = pending.filter(row => row.reminderBatch === page);
    if (!group.length) return;
    const count = tag => group.filter(row => row.reminderTags.includes(tag)).length;
    messages.push([
      `仓储与品牌市场配件提醒【${title}】`,
      `${day}  共 ${group.length} 行${status}`,
      `逾期 ${count('已逾期')} 行，7 天内到期 ${count('7天内到期')} 行，预计延期 ${count('预计延期')} 行`,
      url + page,
    ].join('\n'));
  }
  summarize('arrange', '是否安排', '未安排');
  summarize('prepare', '是否准备好', '已安排但未备好');
  return { count: pending.length, messages };
}
