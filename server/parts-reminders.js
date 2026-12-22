import { randomInt, randomUUID } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { robotCredentials, sendRobotText } from '../../ding-robot.js';
import { audit } from '../../db.js';
import { fail } from '../../storage.js';
import { beijingDate } from '../../payment-dates.js';
import { partsDigest } from './parts-digest.js';

const group = '仓储&品牌市场配件-需求消息群';

export function createPartsReminders(db, {
  file, now = () => new Date(),
  send = sendRobotText,
} = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS ff_parts_reminder_runs (
    day TEXT PRIMARY KEY, version INTEGER, state TEXT NOT NULL, items INTEGER NOT NULL,
    sent INTEGER NOT NULL DEFAULT 0, batches INTEGER NOT NULL
  )`);
  const last = db.prepare('SELECT * FROM ff_parts_reminder_runs ORDER BY day DESC LIMIT 1');
  const active = () => db.prepare("SELECT version FROM fulfillment_active WHERE slot='parts'").get()?.version ?? null;

  function digest(day) {
    const version = active();
    const source = version && db.prepare("SELECT rows_json FROM fulfillment_versions WHERE id=? AND slot='parts'").get(version);
    return { day, version, ...partsDigest(source ? JSON.parse(source.rows_json) : [], day) };
  }
  function log(actor, action, detail, ok = true) {
    const day = beijingDate(now());
    db.prepare('INSERT INTO ff_log(day,actor,action,detail) VALUES (?,?,?,?)')
      .run(day, actor?.displayName || '系统', action, detail);
    audit(db, { actor: actor || '系统', kind: 'operation', action, outcome: ok ? 'success' : 'failure', details: { day, detail } });
  }
  async function dispatch(current, { day, version, count, messages }) {
    // 发送前持久化占位。网络超时可能已送达，重启和并行检查均不自动重发。
    const claimed = db.prepare(`INSERT INTO ff_parts_reminder_runs(day,version,state,items,batches)
      VALUES(?,?,'sending',?,?) ON CONFLICT(day) DO NOTHING`).run(day, version, count, messages.length);
    if (!claimed.changes) return;
    let sent = 0, state = messages.length ? 'sent' : 'empty';
    try {
      for (const message of messages) {
        const latest = config();
        if (!latest?.enabled || latest.revision !== current.revision || day !== beijingDate(now()) || active() !== version) {
          state = 'stopped';
          break;
        }
        await send(current, message);
        db.prepare('UPDATE ff_parts_reminder_runs SET sent=? WHERE day=?').run(++sent, day);
      }
    } catch {
      state = 'unconfirmed';
    }
    db.prepare('UPDATE ff_parts_reminder_runs SET state=? WHERE day=?').run(state, day);
    const result = { sent:'钉钉已接收', empty:'无待提醒需求', stopped:'配置或数据已变化，已停止', unconfirmed:'回执未确认，请核对群消息' };
    log(null, '配件钉钉提醒', result[state] + '，' + count + ' 行，已确认 ' + sent + '/' + messages.length + ' 条', ['sent','empty'].includes(state));
  }
  function config() {
    if (!file) return null;
    try {
      const value = JSON.parse(readFileSync(file, 'utf8'));
      if (value.group !== group || !value.revision || typeof value.enabled !== 'boolean') throw Error();
      return value;
    }
    catch (err) {
      if (err.code === 'ENOENT') return null;
      throw fail(503, '无法读取配件钉钉提醒配置。');
    }
  }
  function save(value) {
    if (!file) throw fail(503, '未配置配件提醒存储目录。');
    const revision = randomUUID();
    const temp = file + '.' + revision;
    writeFileSync(temp, JSON.stringify({ ...value, revision }), { mode: 0o600, flag: 'wx' });
    renameSync(temp, file);
  }
  function preview() {
    const current = config();
    return { ...digest(beijingDate(now())), configured: Boolean(current), group,
      enabled: current?.enabled === true, revision: current?.revision ?? null, last: last.get() ?? null };
  }
  let challenge, lastVerify;
  async function update(actor, body = {}) {
    const current = config();
    const time = now().getTime();
    if ((current?.revision ?? null) !== body.revision) throw fail(409, '提醒配置已变更，请刷新预览。');
    const { action } = body;
    if (action === 'verify') {
      if (!file) throw fail(503, '未配置配件提醒存储目录。');
      if (body.group !== group) throw fail(400, '请核对配件提醒目标群。');
      const robot = robotCredentials(body.webhook, body.secret);
      if (lastVerify != null && time - lastVerify < 60000) throw fail(429, '请一分钟后再发送群验证码。');
      lastVerify = time;
      challenge = null;
      const code = String(randomInt(100000, 1000000));
      await send(robot, '履约订单跟进 · 配件提醒绑定验证码 ' + code + '，10 分钟内有效。请在履约系统输入，请勿转发。');
      challenge = { actor:actor.id, code, robot, expires:time+600000, attempts:0, revision:body.revision };
      log(actor, '配件群机器人验证', '已发送群验证码');
      return;
    }
    if (action === 'bind') {
      if (!challenge || challenge.actor !== actor.id || challenge.revision !== body.revision ||
        challenge.expires <= time || challenge.attempts >= 5) throw fail(400, '请重新发送群验证码。');
      challenge.attempts++;
      if (body.code !== challenge.code) throw fail(400, '群验证码不正确。');
      const { robot } = challenge;
      challenge = null;
      save({ ...robot, group, enabled:true, updated:time });
      log(actor, '绑定配件提醒群', group);
      return;
    }
    if (!current) throw fail(400, '请先绑定配件提醒群。');
    if (!['pause','resume'].includes(action)) throw fail(400, '未知的提醒操作。');
    save({ ...current, enabled:action === 'resume', updated:time });
    log(actor, action === 'pause' ? '暂停配件提醒' : '启用配件提醒', current.group);
  }
  async function tick() {
    const time = now(), day = beijingDate(time);
    const nine = Date.parse(day+'T09:00:00+08:00');
    if (time.getTime() < nine || time.getTime() >= nine + 60000 || last.get()?.day === day) return;
    const current = config();
    if (!current?.enabled || current.updated > nine || !Number.isFinite(current.updated)) return;
    await dispatch(current, digest(day));
  }
  return { preview, update, tick };
}
