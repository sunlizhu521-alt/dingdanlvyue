import { useState } from 'react';
import { api, useResource } from '../../../src/api.js';
import { ErrorNotice, Loading, Notice } from '../../../src/components.jsx';

const endpoint = '/fulfillment/admin/parts-reminders';
const stateLabels = { empty:'没有待提醒需求', sent:'已收到钉钉回执', sending:'等待钉钉回执',
  stopped:'发送已停止', unconfirmed:'未收到回执，请核对群消息，系统不会自动重发' };

export default function PartsReminders({ revision }) {
  const [refresh, setRefresh] = useState(0);
  const { data, loading, error } = useResource(endpoint, revision + '-' + refresh);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState(null);
  const [step, setStep] = useState('');
  const [notice, setNotice] = useState('');
  function change(value) {
    setStep(value); setFailure(null); setNotice('');
  }
  async function submit(action, fields = {}) {
    setBusy(true); setFailure(null); setNotice('');
    try {
      const result = await api(endpoint, { method: 'POST', body: { action, group:data.group, revision:data.revision, ...fields } });
      change(action === 'verify' ? 'bind' : '');
      if (action !== 'verify') setRefresh(i => i + 1);
      setNotice(({ verify:'验证码已发送，请在目标群核对。', bind:'群机器人已绑定。', pause:'配件提醒已暂停。',
        resume:'配件提醒已开启。', sendNow:stateLabels[result.lastTrial?.state] })[action] || '');
    } catch (err) {
      if (action === 'sendNow') { setStep(''); setRefresh(i => i + 1); }
      setFailure(err);
    }
    finally { setBusy(false); }
  }
  if (error) return <ErrorNotice error={error}/>;
  if (!data || loading) return <Loading/>;
  const { last, lastTrial } = data;
  const record = run => run ? [run.day, run.version && 'V' + run.version, stateLabels[run.state], run.items + ' 行', '已确认 ' + run.sent + '/' + run.batches + ' 条'].filter(Boolean).join('　') : '暂无记录';
  return <div className="ff-stack ff-ding">
    <ErrorNotice error={failure}/><Notice>{notice}</Notice>
    <section className="ff-card">
      <div className="ff-section">
        <h2>仓储与品牌市场配件</h2>
        <span className={'ff-tag ff-' + (data.enabled ? 'teal' : 'gold')}>{data.enabled ? '已启用' : data.configured ? '已暂停' : '未绑定'}</span>
      </div>
      <div className="ff-section">
        <p>{data.group}　每天 09:00（北京时间）</p>
        <div className="ff-toolbar">
          {data.configured && !step &&
            <button disabled={busy} onClick={()=>submit(data.enabled ? 'pause' : 'resume')}>{data.enabled ? '暂停提醒' : '启用提醒'}</button>}
          <button className={step || data.configured ? '' : 'primary'} disabled={busy}
            onClick={()=>change(step ? '' : 'verify')}>{step ? '取消' : data.configured ? '更换机器人' : '绑定群机器人'}</button>
        </div>
      </div>
      <small>未安排、已安排未备好分别汇总。有待办的批次才发送，只含统计和系统链接，不 @ 人。</small>
      {(step === 'verify' || step === 'bind') && <form key={step} autoComplete="off"
        onSubmit={e=>{ e.preventDefault(); submit(step,Object.fromEntries(new FormData(e.currentTarget))); }}>
        {step === 'verify' ? <>
          <label>群机器人 Webhook 地址<input name="webhook" type="password" autoComplete="new-password" required/></label>
          <label>加签密钥<input name="secret" type="password" autoComplete="new-password" required placeholder="SEC 开头"/></label>
          <small>请使用本群的加签机器人。验证时只发一条验证码，不发送业务数据。</small>
          <button disabled={busy}>发送群验证码</button>
        </> : <>
          <small>请确认验证码来自「{data.group}」。如在其他群收到，请取消绑定。</small>
          <label>目标群收到的验证码<input name="code" inputMode="numeric" autoComplete="off" required pattern="[0-9]{6}" placeholder="6 位，10 分钟内有效"/></label>
          <button className="primary" disabled={busy}>确认绑定并启用</button>
        </>}
      </form>}
    </section>
    <section className="ff-card">
      <div className="ff-section">
        <h2>群消息预览 <small>{data.version ? '配件需求总表 V' + data.version : '配件需求总表未上传'}</small></h2>
        <button className="ff-link" disabled={busy} onClick={() => { change(''); setRefresh(i=>i+1); }}>刷新预览</button>
      </div>
      {data.messages.map((msg,i)=><pre key={i}>{msg}</pre>)}
      {!data.count && <p>当前没有需要提醒的配件需求。</p>}
      <small>「否」和空白计入未安排。已安排后，单箱长、宽、高均大于零才算备好。全部待办均计入汇总，日期只用于统计逾期、7 天内到期和预计延期。预计延期可与到期情况重叠。</small>
      {data.enabled && data.count > 0 && data.trialUsed === false && (!step || step === 'sendNow') &&
        <div className="ff-section">
          {step === 'sendNow' ? <>
            <p>确认向「{data.group}」试发 V{data.version} 的 {data.messages.length} 条汇总？同一版本每天限试发一次，不影响每天 09:00 的定时提醒。</p>
            <div className="ff-toolbar">
              <button disabled={busy} onClick={()=>change('')}>取消发送</button>
              <button className="primary" disabled={busy} onClick={()=>submit('sendNow',{day:data.day,version:data.version})}>
                {busy ? '发送中…' : '确认试发到钉钉群'}
              </button>
            </div>
          </> : <button disabled={busy} onClick={()=>change('sendNow')}>试发一次</button>}
        </div>}
    </section>
    <section className="ff-card">
      <h2>最近发送记录</h2>
      <p>定时提醒　{record(last)}</p>
      <p>群内试发　{record(lastTrial)}</p>
    </section>
  </div>;
}
