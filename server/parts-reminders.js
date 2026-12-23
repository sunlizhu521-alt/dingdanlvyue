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
  // 试发和定时发送分别占位，互不影响。表名只来自下方的固定常量。
  function runLog(table, perVersion = false) {
    db.exec(`CREATE TABLE IF NOT EXISTS ${table} (
      day TEXT NOT NULL, version INTEGER, state TEXT NOT NULL, items INTEGER NOT NULL,
      sent INTEGER NOT NULL DEFAULT 0, batches INTEGER NOT NULL,
      PRIMARY KEY (${perVersion ? 'day,version' : 'day'})
    )`);
    return {
      last: db.prepare(`SELECT * FROM ${table} ORDER BY day DESC, rowid DESC LIMIT 1`),
      claim: db.prepare(`INSERT INTO ${table}(day,version,state,items,batches)
        VALUES(?,?,'sending',?,?) ON CONFLICT DO NOTHING`),
      sent: db.prepare(`UPDATE ${table} SET sent=? WHERE day=? AND version IS ?`),
      finish: db.prepare(`UPDATE ${table} SET state=? WHERE day=? AND version IS ?`),
    };
  }
  const scheduled = runLog('ff_parts_reminder_runs');
  const trial = runLog('ff_parts_reminder_trials');
  // 沿用原表保留每天首次试发和旧回执，换版后的手动试发单独记录。
  const versionTrials = runLog('ff_parts_reminder_version_trials', true);
  const tried = db.prepare('SELECT 1 FROM ff_parts_reminder_version_trials WHERE day=? AND version=?');
  function trialStatus(day, version) {
    const first = trial.last.get();
    const extra = versionTrials.last.get();
    const lastTrial = extra && (!first || extra.day >= first.day) ? extra : first;
    const trialUsed = lastTrial?.day === day && (lastTrial.state !== 'sent' ||
      first?.version === version || Boolean(tried.get(day, version)));
    return { lastTrial: lastTrial ?? null, trialUsed, runs: first?.day === day ? versionTrials : trial };
  }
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
  async function dispatch(current, { day, version, count, messages }, actor = null) {
    // 发送前持久化占位。网络超时可能已送达，重启和并行检查均不自动重发。
    const status = actor && trialStatus(day, version);
    if (status?.trialUsed) throw fail(409, '本版今天已试发或上次试发尚未确认，请核对发送记录。');
    const runs = status?.runs ?? scheduled;
    const claimed = runs.claim.run(day, version, count, messages.length);
    if (!claimed.changes) {
      if (actor) throw fail(409, '今天已试发过配件提醒，请刷新查看发送记录。');
      return;
    }
    let sent = 0, state = messages.length ? 'sent' : 'empty';
    try {
      for (const message of messages) {
        const latest = config();
        if (!latest?.enabled || latest.revision !== current.revision || day !== beijingDate(now()) || active() !== version) {
          state = 'stopped';
          break;
        }
        await send(current, message);
        runs.sent.run(++sent, day, version);
      }
    } catch {
      state = 'unconfirmed';
    }
    runs.finish.run(state, day, version);
    const result = { sent:'钉钉已接收', empty:'无待提醒需求', stopped:'配置或数据已变化，已停止', unconfirmed:'回执未确认，请核对群消息' };
    log(actor, actor ? '试发配件钉钉提醒' : '配件钉钉提醒',
      result[state] + '，' + count + ' 行，已确认 ' + sent + '/' + messages.length + ' 条', ['sent','empty'].includes(state));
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
    const next = digest(beijingDate(now()));
    const { lastTrial, trialUsed } = trialStatus(next.day, next.version);
    return { ...next, configured: Boolean(current), group,
      enabled: current?.enabled === true, revision: current?.revision ?? null,
      last: scheduled.last.get() ?? null, lastTrial, trialUsed };
  }
  let challenge, lastVerify;
  async function update(actor, body = {}) {
    const current = config();
    const time = now().getTime();
    if ((current?.revision ?? null) !== body.revision) throw fail(409, '提醒配置已变更，请刷新预览。');
    const { action } = body;
    if ((action === 'verify' || action === 'sendNow') && body.group !== group) throw fail(400, '请核对配件提醒目标群。');
    if (action === 'verify') {
      if (!file) throw fail(503, '未配置配件提醒存储目录。');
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
    if (action === 'sendNow') {
      if (!current.enabled) throw fail(409, '配件提醒已暂停。');
      const day = beijingDate(new Date(time));
      if (body.day !== day || body.version !== active()) {
        throw fail(409, '日期或总表版本已变化，请刷新预览后再发送。');
      }
      const next = digest(day);
      if (!next.count) throw fail(409, '当前没有需要提醒的配件需求。');
      return dispatch(current, next, actor);
    }
    if (!['pause','resume'].includes(action)) throw fail(400, '未知的提醒操作。');
    save({ ...current, enabled:action === 'resume', updated:time });
    log(actor, action === 'pause' ? '暂停配件提醒' : '启用配件提醒', current.group);
  }
  async function tick() {
    const time = now(), day = beijingDate(time);
    const nine = Date.parse(day+'T09:00:00+08:00');
    if (time.getTime() < nine || time.getTime() >= nine + 60000 || scheduled.last.get()?.day === day) return;
    const current = config();
    if (!current?.enabled || current.updated > nine || !Number.isFinite(current.updated)) return;
    await dispatch(current, digest(day));
  }
  return { preview, update, tick };
}
