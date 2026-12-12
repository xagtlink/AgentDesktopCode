import React, { useEffect, useRef, useState } from 'react';
import type { PiApi, PiMember, PiModelChoice, PiModelState, PiPreset } from '../../../electron/shared/piWorkbench';
import { Icon } from '../app/Icon';

const text = (e: unknown) => e instanceof Error ? e.message : String(e);

export function MemberBar({ api, onChanged }: { api: PiApi; onChanged: () => void }) {
  const [state, setState] = useState<PiModelState | null>(null);
  const [member, setMember] = useState<PiMember | null>(null);
  const [offline, setOffline] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [code, setCode] = useState('');
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ label: '', endpoint: '', model: '', key: '' });
  const poll = useRef(0);
  const active = state?.supplier === 'member' ? 'member:' + state.model
    : state?.supplier === 'custom' ? 'custom:' + state.model : 'environment';

  async function refresh() {
    try {
      const [next, account] = await Promise.all([api.modelState(), api.member()]);
      setState(next); setMember(account); setOffline('');
    } catch (e) { setOffline(text(e)); }
  }
  useEffect(() => { void refresh(); return () => { poll.current++; }; }, []);

  useEffect(() => {
    if (!code || member?.signedIn) return;
    const turn = ++poll.current;
    const timer = setInterval(async () => {
      try { const account = await api.member(); if (turn === poll.current) setMember(account); }
      catch { return; }
    }, 3000);
    return () => clearInterval(timer);
  }, [code, member?.signedIn]);
  useEffect(() => { if (member?.signedIn) setCode(''); }, [member?.signedIn]);

  async function choose(choice: PiModelChoice) {
    setBusy(true); setError('');
    try { await api.modelSelect(choice); await refresh(); onChanged(); }
    catch (e) { setError(text(e)); }
    finally { setBusy(false); }
  }
  async function login() {
    setBusy(true); setError('');
    try { const reply = await api.memberLogin(); setCode(reply.userCode ?? ''); }
    catch (e) { setError(text(e)); }
    finally { setBusy(false); }
  }
  async function savePreset() {
    setBusy(true); setError('');
    try {
      await api.modelSavePreset({ label: form.label || undefined, endpoint: form.endpoint, model: form.model, key: form.key });
      setAdding(false); setForm({ label: '', endpoint: '', model: '', key: '' });
      await refresh();
    } catch (e) { setError(text(e)); }
    finally { setBusy(false); }
  }
  async function removePreset(p: PiPreset) {
    setBusy(true); setError('');
    try { await api.modelDeletePreset(p.id); await refresh(); }
    catch (e) { setError(text(e)); }
    finally { setBusy(false); }
  }

  const current = active === 'environment' ? '默认环境'
    : state?.model ?? '模型';
  return <details className="member-bar">
    <summary title={offline ? '会员服务不可用：' + offline : undefined}>
      <Icon name="spark" size={13} />新任务默认来源 · {current}
      {member?.signedIn && member.credits ? <em>· {member.credits} credit</em> : null}
      <Icon name="chevron" size={11} />
    </summary>
    <div className="member-panel">
      {error && <p role="alert" className="member-error">{error}</p>}
      <section>
        <h3>会员额度{member?.signedIn && member.credits ? <small>余额 {member.credits} credit{member.plan ? ' · ' + member.plan : ''}</small> : null}</h3>
        {member?.signedIn ? member.models.map(m =>
          <label className="member-row" key={m}>
            <input type="radio" name="pi-model" disabled={busy} checked={active === 'member:' + m}
              onChange={() => member.memberId && void choose({ supplier: 'member', memberId: member.memberId, model: m })} />
            <span>{m === 'auto' ? 'auto · 智能路由' : m}</span>
          </label>)
          : code ? <p className="member-login">确认码 <b>{code}</b>
            <button disabled={busy} onClick={() => void api.memberOpenDevice(code)}>打开确认页</button>
            <button disabled={busy} onClick={() => { void api.memberCancel(); setCode(''); }}>取消</button></p>
          : <button disabled={busy || !!offline} onClick={() => void login()}>{offline ? '会员服务不可用' : '登录会员'}</button>}
      </section>
      <section>
        <h3>自配模型</h3>
        {(state?.presets ?? []).map(p =>
          <label className="member-row" key={p.id}>
            <input type="radio" name="pi-model" disabled={busy}
              checked={state?.supplier === 'custom' && state.model === p.model}
              onChange={() => void choose({ supplier: 'custom', presetId: p.id })} />
            <span>{p.label}</span><small>{p.model} · {p.endpoint}</small>
            <button className="icon" aria-label={'删除 ' + p.label} disabled={busy} onClick={e => { e.preventDefault(); void removePreset(p); }}><Icon name="x" size={11} /></button>
          </label>)}
        {adding ? <form className="preset-form" onSubmit={e => { e.preventDefault(); void savePreset(); }}>
          <input placeholder="名称（可选）" value={form.label} onChange={e => setForm({ ...form, label: e.target.value })} />
          <input required placeholder="模型，如 mimo-v2.6-flash" value={form.model} onChange={e => setForm({ ...form, model: e.target.value })} />
          <input required placeholder="端点 https://…/v1" value={form.endpoint} onChange={e => setForm({ ...form, endpoint: e.target.value })} />
          <input required type="password" placeholder="API Key" value={form.key} onChange={e => setForm({ ...form, key: e.target.value })} />
          <div><button className="primary" disabled={busy}>保存并使用</button> <button type="button" disabled={busy} onClick={() => setAdding(false)}>取消</button></div>
        </form> : <button disabled={busy} onClick={() => setAdding(true)}>＋ 添加自配模型</button>}
      </section>
      <section>
        <label className="member-row">
          <input type="radio" name="pi-model" disabled={busy} checked={active === 'environment'}
            onChange={() => void choose({ supplier: 'environment' })} />
          <span>默认环境 · MODEL_* 中央配置</span>
        </label>
      </section>
    </div>
  </details>;
}
