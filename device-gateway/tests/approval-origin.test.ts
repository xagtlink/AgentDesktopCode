import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { GatewayApprovals } from '../src/approvals';
import type { Device } from '../src/protocol';
import { GatewayStore } from '../src/store';

it('routes popups to the requesting phone while authorizing manual takeover on another phone', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'approval-origin-'));
  const store = new GatewayStore(directory);
  try {
    const android = { id: 'droid', label: 'Pixel', actions: ['APPROVE'], resources: [] } as unknown as Device;
    const iphone = { ...android, id: 'ios', label: 'iPhone' };
    store.put('device', android.id, android);
    store.put('device', iphone.id, iphone);
    const approvals = new GatewayApprovals(store, { activeDevices: () => [android, iphone] });
    const launch = { requestKey: 'mobile-' + '1'.repeat(64), backendStoreId: 'claude-store' };
    const followUp = { ...launch, requestKey: 'mobile-' + '2'.repeat(64) };
    store.put('local-launch', 'droid:new-chat', { deviceId: android.id,
      sourceKey: launch.requestKey, backendStoreId: launch.backendStoreId,
      wire: { requestKey: launch.requestKey }, state: 'DISPATCHED' });
    store.put('local-input', 'ios:follow-up', { deviceId: iphone.id,
      sourceKey: followUp.requestKey, backendStoreId: followUp.backendStoreId,
      wire: { requestKey: followUp.requestKey }, state: 'OBSERVED' });
    const card = { agent: 'claude-desktop', toolName: 'Bash', question: '运行命令',
      toolInput: { command: 'find . -type f' }, sessionRef: 'claude-session', sessionTitle: '工作区多少文件' };
    approvals.submit({ ...card, approvalId: 'first-turn', origin: launch });
    approvals.submit({ ...card, approvalId: 'next-turn', origin: followUp });
    approvals.submit({ ...card, approvalId: 'wrong-store', origin: { ...launch, backendStoreId: 'different-store' } });
    approvals.submit({ ...card, approvalId: 'legacy' });
    expect(approvals.lookup(android, 'first-turn')).toMatchObject({ originDeviceLabel: 'Pixel',
      sessionTitle: card.sessionTitle, shouldAutoPresent: true, toolInput: card.toolInput });
    expect((await approvals.list(iphone)).items).toEqual(expect.arrayContaining([
      expect.objectContaining({ approvalId: 'first-turn', originDeviceLabel: 'Pixel', shouldAutoPresent: false }),
      expect.objectContaining({ approvalId: 'next-turn', originDeviceLabel: 'iPhone', shouldAutoPresent: true }),
      expect.objectContaining({ approvalId: 'wrong-store', shouldAutoPresent: false }),
      expect.objectContaining({ approvalId: 'legacy', shouldAutoPresent: false }),
    ]));
    expect(approvals.lookup(android, 'next-turn').shouldAutoPresent).toBe(false);
    const decisions = await Promise.allSettled([
      approvals.decide(iphone, 'first-turn', { decision: 'APPROVED' }),
      approvals.decide(android, 'first-turn', { decision: 'DENIED' }),
    ]);
    expect(decisions).toEqual([
      { status: 'fulfilled', value: expect.objectContaining({ state: 'APPROVED', decidedByThisDevice: true }) },
      { status: 'rejected', reason: expect.objectContaining({ code: 'APPROVAL_RESOLVED' }) },
    ]);
    expect(approvals.lookup(android, 'first-turn')).toMatchObject({ state: 'APPROVED',
      shouldAutoPresent: false, decidedByThisDevice: false });
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it('closes a dead desktop hook without cancelling another request on the same thread', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'approval-waiter-'));
  const store = new GatewayStore(directory);
  try {
    const phone = { id: 'phone' } as Device;
    const approvals = new GatewayApprovals(store, { activeDevices: () => [phone] });
    const request = { agent: 'codex-desktop', toolName: 'shell', question: 'allow?', sessionRef: 'one' };
    approvals.submit({ ...request, approvalId: 'old', hookPid: 0x7fffffff });
    approvals.submit({ ...request, approvalId: 'live', hookPid: process.pid });
    approvals.submit({ ...request, approvalId: 'legacy' });
    await expect(approvals.decide(phone, 'old', { decision: 'APPROVED' })).rejects.toMatchObject({ code: 'APPROVAL_RESOLVED' });
    expect(approvals.poll('old').state).toBe('CANCELLED');
    expect(approvals.pending().items.map(r => r.approvalId).sort()).toEqual(['legacy', 'live']);
    expect(approvals.poll('live')).not.toHaveProperty('hookPid');
    expect(() => approvals.submit({ ...request, approvalId: 'bad', hookPid: -1 })).toThrow();
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});


it('identifies a Devin hook by the verified launch, including a receipt arriving after the hook', () => {
  const directory = mkdtempSync(join(tmpdir(), 'approval-task-'));
  const store = new GatewayStore(directory);
  try {
    const owner = { id: 'a', label: 'A', actions: ['APPROVE'], resources: [] } as unknown as Device;
    const peer = { ...owner, id: 'b' };
    store.put('device', owner.id, owner);
    const approvals = new GatewayApprovals(store, { activeDevices: () => [owner, peer] });
    const origin = { requestKey: 'mobile-' + 'a'.repeat(64), backendStoreId: 'store' };
    const row = { deviceId: 'a', sourceKey: origin.requestKey, backendStoreId: 'store',
      engineId: 'devin', wire: { requestKey: origin.requestKey, adoptSessionId: 'source' }, state: 'DISPATCHED' };
    store.put('local-launch', 'launch', row);
    const card = { agent: 'claude', toolName: 'exec', question: 'run', sessionTitle: 'source', origin };
    approvals.submit({ ...card, approvalId: 'one' });
    expect(approvals.lookup(owner, 'one')).toMatchObject({ agent: 'devin', shouldAutoPresent: true });
    expect(approvals.lookup(owner, 'one')).not.toHaveProperty('originTaskId');
    store.put('local-launch', 'launch', { ...row, state: 'OBSERVED', taskId: 'target' });
    expect(approvals.lookup(owner, 'one')).toMatchObject({ originTaskId: 'target', originBackendStoreId: 'store' });
    expect(approvals.lookup(owner, 'one')).not.toHaveProperty('sessionTitle');
    expect(approvals.lookup(peer, 'one')).not.toHaveProperty('originTaskId');
    expect(JSON.stringify(approvals.lookup(owner, 'one'))).not.toContain(origin.requestKey);
    const follow = { ...origin, requestKey: 'mobile-' + 'b'.repeat(64) };
    store.put('local-input', 'turn', { deviceId: 'a', backendStoreId: 'store', taskId: 'target',
      sourceKey: follow.requestKey, wire: { requestKey: follow.requestKey }, state: 'DISPATCHED' });
    approvals.submit({ ...card, approvalId: 'turn', origin: follow });
    expect(approvals.lookup(owner, 'turn')).toMatchObject({ agent: 'devin', originTaskId: 'target' });
    approvals.submit({ ...card, approvalId: 'other', origin: { ...origin, backendStoreId: 'other' } });
    expect(approvals.lookup(owner, 'other')).toMatchObject({ agent: 'claude', shouldAutoPresent: false });
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});
