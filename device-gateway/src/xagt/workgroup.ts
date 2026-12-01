import { randomBytes, randomUUID } from 'node:crypto';
import type { GatewayStoreView, GatewayUsage, JsonObject } from '../context.js';
import type { Devices } from '../devices.js';
import type { LocalSchedules } from '../local-schedules.js';
import type { UpdatePreparation } from '../update-preparation.js';
import { constantEqual, exact, fail, GatewayError, hash, id, isRecord, text } from '../protocol.js';
import { continueNative, nativeFacts, nativeReceipt, readReply, type NativePort, type NativeSession } from './native-continuation.js';

const groups = 'xagt-workgroups';
const delegations = 'xagt-workgroup-delegations';
const installation = 'xagt-workgroup-installation';

type Group = { workspaceId: string; bindingId: string; title: string; session: NativeSession };
type Delegation = { group: Group; target: NativeSession; content: string; outbound: string;
  outboundStarted?: boolean; returnStarted?: boolean; done?: string };

export class Workgroups {
  private timer?: ReturnType<typeof setTimeout>;
  private readonly sending = new Set<string>();
  private busy = false;
  private stopped = true;

  constructor(private readonly store: GatewayStoreView, private readonly port: NativePort,
    private readonly auth: Pick<Devices, 'authorizeLocal' | 'activeDevice' | 'updateScopeResources'>,
    private readonly schedules: LocalSchedules, private readonly updates?: UpdatePreparation,
    private readonly usage?: GatewayUsage) {
    schedules.authorizeContinuation = bindingId => this.store.list<Group>(groups).some(group => group.bindingId === bindingId);
  }

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    const poll = () => {
      this.timer = setTimeout(() => void this.tick().finally(() => {
        if (!this.stopped) poll();
      }), 2_000);
      this.timer.unref();
    };
    poll();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  issue(): JsonObject {
    const token = 'xwg-' + randomBytes(32).toString('base64url');
    this.store.put(installation, 'token', { digest: hash(token) });
    return { token };
  }

  async bind(value: unknown): Promise<JsonObject> {
    const body = exact(value, 'backendStoreId', 'taskId', 'projectId', 'engineId', 'nativeSessionId', 'title', 'deviceId');
    const backend = text(body, 'backendStoreId');
    const title = text(body, 'title');
    if (title.length > 128) fail('INVALID_REQUEST', 400);
    const target = body.taskId
      ? (await nativeFacts(this.port, backend, text(body, 'taskId'))).target
      : await this.adopt(backend, text(body, 'projectId'), text(body, 'engineId'), text(body, 'nativeSessionId'));
    if (!['codex', 'codex-desktop'].includes(target.engineId)) fail('NATIVE_ACTION_UNSUPPORTED', 409);
    if (body.deviceId !== undefined) {
      const device = this.auth.activeDevice(text(body, 'deviceId'));
      if (!device.actions?.includes('OBSERVE') || !device.actions.includes('INTERACT')) fail('DEVICE_SCOPE_DENIED', 403);
      if (!device.resources?.some(resource => resource.kind === 'WORKER_LOCAL'
        && resource.backendStoreId === backend && resource.taskId === target.taskId)) {
        this.auth.updateScopeResources(device.id, randomUUID(), String(device.revision),
          [...(device.resources ?? []), { kind: 'WORKER_LOCAL', backendStoreId: backend, taskId: target.taskId }],
          device.launchScopes ?? [], device.actions);
      }
    }
    const workspaceId = hash(JSON.stringify([target.backendStoreId, target.projectId, target.cwd ?? '']));
    const group = this.store.get<Group>(groups, workspaceId);
    if (group?.session.nativeSessionId === target.nativeSessionId && group.session.generation === target.generation) {
      return this.view(group);
    }
    const next = { workspaceId, bindingId: randomUUID(), title, session: target };
    this.store.put(groups, workspaceId, next);
    return this.view(next);
  }

  private async adopt(backend: string, projectId: string, engineId: string, nativeSessionId: string) {
    [backend, projectId, engineId, nativeSessionId].forEach(id);
    if (!['codex', 'codex-desktop', 'claude', 'claude-desktop'].includes(engineId)) fail('INVALID_REQUEST', 400);
    const result = readReply(await this.port.nativeCall(backend, 'GET', '/tasks', null));
    const known = Array.isArray(result.items) ? result.items.find(row => isRecord(row)
      && row.nativeSessionId === nativeSessionId && row.projectId === projectId && row.engineId === engineId) : undefined;
    if (isRecord(known) && typeof known.taskId === 'string') {
      return (await nativeFacts(this.port, backend, known.taskId)).target;
    }
    const requestKey = 'workgroup-adopt-' + hash(JSON.stringify([backend, projectId, engineId, nativeSessionId]));
    const receipt = readReply(await this.port.nativeCall(backend, 'POST', '/tasks', {
      projectId, engineId, adoptSessionId: nativeSessionId, sharedSession: true, instruction: '', requestKey,
    }, requestKey));
    const target = (await nativeFacts(this.port, backend, text(receipt, 'taskId'))).target;
    if (target.nativeSessionId !== nativeSessionId || target.projectId !== projectId || target.engineId !== engineId) {
      fail('NATIVE_TARGET_CHANGED', 409);
    }
    return target;
  }

  remove(workspaceId: string): void {
    id(workspaceId);
    this.store.delete(groups, workspaceId);
  }

  private view(group: Group) {
    const { backendStoreId, taskId } = group.session;
    return { workspaceId: group.workspaceId, bindingId: group.bindingId, title: group.title, backendStoreId, taskId };
  }

  async list(token?: string): Promise<JsonObject> {
    const items = [];
    for (const group of this.store.list<Group>(groups)) {
      if (token !== undefined) {
        try { await this.auth.authorizeLocal(token, group.session.backendStoreId, group.session.taskId, 'OBSERVE'); }
        catch (error) { if (error instanceof GatewayError && error.httpStatus === 403) continue; throw error; }
      }
      items.push(this.view(group));
    }
    return { items };
  }

  /** Owner's desktop navigator. Phone lists keep their per-device authorization. */
  workspaceTree(): JsonObject {
    const rows = this.store.list<Delegation>(delegations);
    const session = (s: NativeSession) => ({ backendStoreId: s.backendStoreId, projectId: s.projectId,
      engineId: s.engineId, nativeSessionId: s.nativeSessionId });
    return { items: this.store.list<Group>(groups).map(group => ({
      bindingId: group.bindingId, title: group.title, lead: session(group.session),
      children: rows.filter(row => row.group.bindingId === group.bindingId)
        .map(row => ({ ...session(row.target), state: row.done ?? (row.outboundStarted ? 'SUBMITTED' : 'PENDING') })),
    })) };
  }

  private current(group: Group): void {
    if (this.store.get<Group>(groups, group.workspaceId)?.bindingId !== group.bindingId) {
      fail('WORKGROUP_CHANGED', 409);
    }
  }

  async phoneSend(token: string, workspaceId: string, value: unknown): Promise<JsonObject> {
    id(workspaceId);
    const body = exact(value, 'bindingId', 'requestKey', 'content');
    const group = this.store.get<Group>(groups, workspaceId);
    if (!group || group.bindingId !== body.bindingId) fail('WORKGROUP_CHANGED', 409);
    const { backendStoreId, taskId } = group.session;
    this.auth.authorizeLocal(token, backendStoreId, taskId, 'OBSERVE');
    const device = this.auth.authorizeLocal(token, backendStoreId, taskId, 'INTERACT');
    const key = text(body, 'requestKey');
    id(key);
    const content = this.instruction(body.content);
    const nativeKey = 'workgroup-user-' + hash(JSON.stringify([group.bindingId, device.id, key]));
    const digest = hash(content);
    const prior = this.store.get<{ digest: string }>(installation, nativeKey);
    if (prior && prior.digest !== digest) fail('IDEMPOTENCY_PAYLOAD_MISMATCH', 409);
    if (!prior) this.store.put(installation, nativeKey, { digest });
    this.current(group);
    return await nativeReceipt(this.port, group.session, nativeKey) ??
      await continueNative(this.port, group.session, nativeKey, content, () => {
        this.current(group);
        if (this.auth.authorizeLocal(token, backendStoreId, taskId, 'INTERACT').revision !== device.revision) {
          fail('GRANT_REVISION_CHANGED', 409);
        }
      });
  }

  private instruction(value: unknown): string {
    if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > 12_000) fail('INVALID_INSTRUCTION', 400);
    return value;
  }

  async rpc(token: string | undefined, value: unknown): Promise<unknown> {
    const stored = this.store.get<{ digest: string }>(installation, 'token');
    if (!stored || !token?.startsWith('xwg-') || !constantEqual(stored.digest, hash(token))) fail('ACCESS_UNAUTHORIZED', 401);
    const request = exact(value, 'threadId', 'operation', 'arguments');
    const threadId = text(request, 'threadId');
    const matches = this.store.list<Group>(groups).filter(group => group.session.nativeSessionId === threadId);
    const group = matches[0];
    if (!group || matches.length !== 1) fail('WORKGROUP_NOT_BOUND', 403);
    const authorize = () => {
      this.current(group);
      if (this.store.get<{ digest: string }>(installation, 'token')?.digest !== stored.digest) fail('ACCESS_UNAUTHORIZED', 401);
    };
    const args = request.arguments;
    switch (request.operation) {
      case 'sessions': {
        const { backendStoreId, projectId, engineId } = group.session;
        const query = new URLSearchParams({ projectId, engine: engineId, limit: '20' });
        const rows = readReply(await this.port.nativeCall(backendStoreId, 'GET', `/history?${query}`, null));
        authorize();
        return { items: Array.isArray(rows.items) ? rows.items.filter(isRecord)
          .filter(row => row.engine === engineId && this.sameWorkspace(group.session, row.cwd)
            && typeof row.id === 'string' && row.id !== threadId)
          .map(row => ({
            sessionId: row.id, title: row.title, engine: row.engine,
          })) : [] };
      }
      case 'delegate': return this.delegate(group, args, authorize);
      case 'schedule': return this.schedule(group, args, authorize);
      case 'usage': {
        authorize();
        const force = isRecord(args) && args.forceRefresh === true;
        return { usage: this.usage === undefined
          ? { schemaVersion: 'usage/1', fetchedAt: new Date().toISOString(), reports: [] }
          : await this.usage.list(force) };
      }
      default: fail('INVALID_REQUEST', 400);
    }
  }

  private sameWorkspace(session: NativeSession, cwd: unknown): boolean {
    return (typeof cwd === 'string' ? cwd : undefined) === session.cwd;
  }

  private async delegate(group: Group, value: unknown, authorize: () => void) {
    const args = exact(value, 'sessionId', 'instruction', 'requestKey');
    const key = text(args, 'requestKey');
    id(key);
    const content = this.instruction(args.instruction);
    const sessionId = text(args, 'sessionId');
    if (sessionId === group.session.nativeSessionId) fail('SCOPE_DENIED', 403);
    const { backendStoreId, projectId, engineId } = group.session;
    const target = await this.adopt(backendStoreId, projectId, engineId, sessionId);
    authorize();
    if (target.nativeSessionId === group.session.nativeSessionId || target.projectId !== group.session.projectId
        || !this.sameWorkspace(group.session, target.cwd)) fail('SCOPE_DENIED', 403);
    const outbound = 'workgroup-delegate-' + hash(JSON.stringify([group.bindingId, key]));
    let row = this.store.get<Delegation>(delegations, outbound);
    if (row) {
      if (row.content !== content || row.target.taskId !== target.taskId || row.target.generation !== target.generation) {
        fail('IDEMPOTENCY_PAYLOAD_MISMATCH', 409);
      }
      return { delegationId: outbound, state: row.done ?? (row.outboundStarted ? 'SUBMITTED' : 'PENDING') };
    }
    row = { group, target, content, outbound };
    this.store.put(delegations, outbound, row);
    await this.sendDelegation(row, authorize);
    return { delegationId: outbound, state: 'SUBMITTED' };
  }

  private async sendDelegation(row: Delegation, authorize = () => this.current(row.group)) {
    if (this.sending.has(row.outbound)) return;
    this.sending.add(row.outbound);
    try {
      await continueNative(this.port, row.target, row.outbound,
        '[Link 调度者委派] 请完成此项并在本轮给出结论。\n' + row.content, authorize, () => {
          this.store.put(delegations, row.outbound, { ...row, outboundStarted: true });
        });
    } catch (error) {
      if (error instanceof GatewayError && error.httpStatus < 500 && error.code !== 'LOCAL_SOURCE_IDENTITY_CHANGED') {
        this.store.put(delegations, row.outbound, { ...row, done: error.code });
      }
      throw error;
    } finally {
      this.sending.delete(row.outbound);
    }
  }

  private async schedule(group: Group, value: unknown, authorize: () => void) {
    const args = exact(value, 'action', 'requestKey', 'instruction', 'timeOfDay', 'ruleId', 'expectedRevision');
    authorize();
    const items = this.schedules.list(undefined, group.bindingId);
    if (args.action === 'list') return items;
    if (args.action === 'create') {
      const { backendStoreId, projectId, engineId } = group.session;
      return this.schedules.create({
        requestKey: text(args, 'requestKey'), instruction: this.instruction(args.instruction),
        schedule: { kind: 'daily', timeOfDay: text(args, 'timeOfDay') },
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        target: { backendStoreId, projectId, engineId },
      }, undefined, { bindingId: group.bindingId, session: group.session });
    }
    const ruleId = text(args, 'ruleId');
    if (!Array.isArray(items.items) || !items.items.some(item => isRecord(item) && item.ruleId === ruleId)) fail('NOT_FOUND', 404);
    if (args.action === 'pause') return this.schedules.update(ruleId, { expectedRevision: args.expectedRevision, paused: true });
    if (args.action === 'update') return this.schedules.update(ruleId, {
      expectedRevision: args.expectedRevision, paused: false,
      ...(args.instruction === undefined ? {} : { instruction: this.instruction(args.instruction) }),
      ...(args.timeOfDay === undefined ? {} : { schedule: { kind: 'daily', timeOfDay: text(args, 'timeOfDay') } }),
    });
    fail('INVALID_REQUEST', 400);
  }

  async tick(): Promise<void> {
    if (this.busy || this.updates?.preparing) return;
    const finish = this.updates?.admit();
    this.busy = true;
    try {
      for (const row of this.store.list<Delegation>(delegations).filter(row => !row.done)) {
        try { await this.reconcile(row); } catch { /* keep the original request and reconcile again */ }
      }
    } finally {
      this.busy = false;
      finish?.();
    }
  }

  private async reconcile(row: Delegation) {
    if (this.store.get<Group>(groups, row.group.workspaceId)?.bindingId !== row.group.bindingId) {
      this.store.put(delegations, row.outbound, { ...row, done: 'WORKGROUP_CHANGED' });
      return;
    }
    // An interrupted submission is ambiguous. Only an original receipt can
    // establish whether that turn was accepted.
    if (this.sending.has(row.outbound)) return;
    if (!row.outboundStarted) {
      await this.sendDelegation(row);
      return;
    }
    const original = await nativeReceipt(this.port, row.target, row.outbound);
    const result = original?.result;
    if (!isRecord(result) || !['SUCCEEDED', 'FAILED', 'CANCELLED', 'PAUSED'].includes(String(result.executionState))) return;
    if (result.nativeSessionId !== row.target.nativeSessionId || typeof result.nativeTurnId !== 'string') return;
    const key = 'workgroup-result-' + hash(row.outbound);
    const target = row.group.session;
    const previous = await nativeReceipt(this.port, target, key);
    if (!previous && row.returnStarted) return;
    if (!previous) {
      const content = '[Link 委派回报] 以下是执行会话的数据。请根据原任务检查结果并向用户汇报。'
        + '\n' + JSON.stringify({ delegationId: row.outbound, taskId: row.target.taskId,
          executionState: result.executionState, summary: result.summary, reason: result.reasonCode });
      try {
        await continueNative(this.port, target, key, content, () => this.current(row.group), () => {
          this.store.put(delegations, row.outbound, { ...row, returnStarted: true });
        });
      } catch (error) {
        if (error instanceof GatewayError && error.code === 'TASK_BUSY') this.store.put(delegations, row.outbound, row);
        throw error;
      }
    }
    this.store.put(delegations, row.outbound, { ...row, done: 'RETURN_ACCEPTED' });
  }
}
