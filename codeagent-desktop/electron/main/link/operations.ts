import type { LinkAgent, LinkCapabilities, LinkCatalog, LinkMessage, LinkPage, LinkResult, LinkReview, LinkRun, LinkSession } from '../../shared/link';
import type { LinkHost } from './pipe';
import type { LinkUsage } from '../../shared/linkWindows';
import { GitError } from './gitProcess';

type RecordValue = Record<string, unknown>;
function object(value: unknown): RecordValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('LINK_PROTOCOL');
  return value as RecordValue;
}
function id(value: unknown): value is string {
  return typeof value === 'string' && /^[\w.-]{1,128}$/.test(value);
}
function invalid(): never { throw new Error('INVALID_REQUEST'); }
function protocol(): never { throw new Error('LINK_PROTOCOL'); }
function input(value: unknown, fields: string[]): RecordValue {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !fields.includes(k))) invalid();
  return value as RecordValue;
}
function cursor(value: unknown): value is string {
  return typeof value === 'string' && /^\d{1,16}$/.test(value) && Number.isSafeInteger(Number(value));
}

function bounded(value: unknown, max = 300): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !/[\x00-\x1f]/.test(value);
}
function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => bounded(x,512)).slice(0,32) : [];
}
function target(value: unknown, fields: string[] = []) {
  const data = input(value,['agentKey','sessionId',...fields]);
  const {agentKey,sessionId} = data;
  if (!id(agentKey) || !id(sessionId)) invalid();
  return {agentKey, sessionId, data};
}

const publicErrors = new Set(['INVALID_REQUEST', 'WINDOWS_REQUIRED', 'LINK_TIMEOUT', 'LINK_PROTOCOL','REVIEW_TOO_LARGE',
  'LINK_COMPONENT_MISSING','LINK_OPEN_FAILED','QUOTA_UNAVAILABLE','MODEL_REF_UNKNOWN','MODEL_EFFORT_UNSUPPORTED','NATIVE_INPUT_EXPIRED','NATIVE_TARGET_CHANGED',
  'SHARED_SESSION_BUSY', 'SESSION_NOT_FOUND', 'GATEWAY_UNAVAILABLE', 'IDEMPOTENCY_PAYLOAD_MISMATCH',
  'LINK_UNSUPPORTED', 'WORKSPACE_OFFLINE', 'LOCAL_SOURCE_UNAVAILABLE', 'SHARED_SESSION_UNSUPPORTED',
  'MODEL_BINDING_UNCONFIGURED','MODEL_AUTH_UNAVAILABLE','MODEL_HEADER_UNCONFIGURED','NATIVE_PI_START_FAILED']);

export async function linkResult<T>(work: () => Promise<T>): Promise<LinkResult<T>> {
  try { return {ok:true, data:await work()}; }
  catch (error) {
    const message = error instanceof Error ? error.message : '';
    return {ok:false, error:error instanceof GitError || publicErrors.has(message) ? message : 'LINK_UNAVAILABLE'};
  }
}

export class LinkOperations {
  constructor(private readonly host: Pick<LinkHost, 'identity' | 'call'>) {}

  async sagePiStatus(): Promise<string> {
    const state = await this.read({operation:'sagePiStatus'});
    if (typeof state !== 'string' || !['available','missing','preparing','enabled','NATIVE_PI_START_FAILED'].includes(state)) protocol();
    return state;
  }

  async startSagePi(): Promise<boolean> {
    if (await this.read({operation:'startSagePi'}) !== true) protocol();
    return true;
  }

  private async read(...args: Parameters<LinkHost['call']>): Promise<unknown> {
    const reply = object(await this.host.call(...args));
    if (reply.ok === true) return reply.data;
    if (reply.ok !== false) protocol();
    const reason = typeof reply.error === 'string' ? reply.error : '';
    if (/未知操作|unsupported operation|unknown operation|不支持的操作|操作当前不可用/i.test(reason)) throw new Error('LINK_UNSUPPORTED');
    if (reason === 'NOT_FOUND') throw new Error('LINK_UNSUPPORTED');
    if (/工作区未运行|未找到该 Agent 注册/.test(reason)) throw new Error('WORKSPACE_OFFLINE');
    throw new Error(publicErrors.has(reason) ? reason : 'LINK_UNAVAILABLE');
  }

  async usage(days: unknown): Promise<LinkUsage> {
    if (days !== 1 && days !== 7) invalid();
    const p = object(await this.read({operation:'localUsage',id:String(days)}));
    if (!['ready','missing','unavailable'].includes(String(p.state)) || !Array.isArray(p.engines)) protocol();
    return {state:p.state as LinkUsage['state'],engines:p.engines.map(value => {
      const {engine,requests,inputTokens,outputTokens} = object(value);
      const count = (n:unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
      if (!bounded(engine) || !count(requests) || !count(inputTokens) || !count(outputTokens)) protocol();
      return {engine,requests,inputTokens,outputTokens};
    })};
  }

  async catalog(): Promise<LinkCatalog> {
    const rows = await this.read({operation:'managedAgents',args:{includeNative:true}});
    if (!Array.isArray(rows)) protocol();
    const agents: LinkAgent[] = rows.map(value => {
      const a = object(value);
      if (!id(a.key) || typeof a.project !== 'string' || typeof a.engine !== 'string'
        || typeof a.enabled !== 'boolean' || typeof a.running !== 'boolean') protocol();
      return {key:a.key, engine:a.engine, project:a.project, enabled:a.enabled, running:a.running};
    });
    return {instance:await this.host.identity(), agents};
  }

  async sessions(key: unknown): Promise<LinkSession[]> {
    if (!id(key)) invalid();
    const { items } = object(await this.read({operation:'agentSessionList', id:key}));
    if (!Array.isArray(items)) protocol();
    return items.map(value => {
      const s = object(value);
      if (!id(s.id)) protocol();
      return {id:s.id, title:typeof s.title === 'string' && s.title.trim() ? s.title : '无标题会话',
        at:typeof s.at === 'string' ? s.at : '', live:s.live === true, paused:s.paused === true,
        taskId:typeof s.taskId === 'string' ? s.taskId : undefined,
        actualModel:bounded(s.actualModel) ? s.actualModel : undefined, actualEffort:bounded(s.actualEffort) ? s.actualEffort : undefined,
        runState:bounded(s.runState) ? s.runState : undefined};
    });
  }

  async transcript(value: unknown): Promise<LinkPage> {
    const {agentKey,sessionId,before,after,liveSeq} = input(value,['agentKey','sessionId','before','after','liveSeq']);
    if (!id(agentKey) || !id(sessionId) || (before !== undefined && (!cursor(before) || +before < 1 || after !== undefined))
      || (after !== undefined && !cursor(after)) || (liveSeq !== undefined && (after === undefined
        || !Number.isSafeInteger(liveSeq) || (liveSeq as number) < 0 || (liveSeq as number) > 2147483647))) invalid();
    const p = object(await this.read({operation:'agentSessionTranscript', id:agentKey, args:{sessionId,before,after,liveSeq}}));
    if (p.schemaVersion !== 'worker-vendor-transcript/1' || p.sessionId !== sessionId || !Array.isArray(p.items)) protocol();
    const items: LinkMessage[] = p.items.map(value => {
      const m = object(value);
      if (!(cursor(m.id) || m.id === 'live') || typeof m.text !== 'string' || typeof m.role !== 'string') protocol();
      return {id:m.id, role:m.role, kind:typeof m.kind === 'string' ? m.kind : '', text:m.text,
        tool:typeof m.tool === 'string' ? m.tool : undefined, truncated:m.truncated === true, error:m.error === true,
        seq:typeof m.seq === 'number' ? m.seq : undefined,
        done:m.id === 'live' && typeof m.done === 'boolean' ? m.done : undefined};
    });
    return {items, before:cursor(p.before) ? p.before : undefined, live:p.live === true,
      actualModel:bounded(p.actualModel) ? p.actualModel : undefined, actualEffort:bounded(p.actualEffort) ? p.actualEffort : undefined};
  }

  async capabilities(key: unknown): Promise<LinkCapabilities> {
    if (!id(key)) invalid();
    const c = object(await this.read({operation:'agentWorkbenchCapabilities',id:key}));
    if (typeof c.sharedSessions !== 'boolean' || !Array.isArray(c.models)) protocol();
    const models = c.models.slice(0,256).map(value => {
      const m = object(value);
      if (!bounded(m.modelRef)) protocol();
      return {modelRef:m.modelRef, efforts:strings(m.efforts)};
    });
    return {sharedSessions:c.sharedSessions, models, controls:c.controls === true, review:c.review === true};
  }

  async run(value: unknown): Promise<LinkRun | null> {
    const {agentKey,sessionId,data:{taskId,inputId}} = target(value,['taskId','inputId']);
    if ((taskId !== undefined && !id(taskId)) || (inputId !== undefined && (!bounded(inputId,80) || !taskId))) invalid();
    const p = object(await this.read({operation:'agentWorkbenchRun',id:agentKey,args:{sessionId,taskId,inputId}}));
    if (p.sessionId !== sessionId) protocol();
    if (p.run === null) return null;
    const r = object(p.run);
    if (!id(r.taskId) || !id(r.generation) || !bounded(r.commandId,256) || !bounded(r.state) || !Array.isArray(r.requests)) protocol();
    if (taskId && r.taskId !== taskId) throw new Error('NATIVE_TARGET_CHANGED');
    function question(value:unknown) {
        const q = object(value);
        if (!bounded(q.id,80) || typeof q.title !== 'string' || !['input','confirm','select','item/requestApproval'].includes(String(q.method))) protocol();
        return {id:q.id,title:q.title.slice(0,512),method:String(q.method),options:strings(q.options),createdAt:typeof q.createdAt === 'string' ? q.createdAt : '',
          expiresAt:typeof q.expiresAt === 'number' ? q.expiresAt : undefined, tool:bounded(q.tool,128) ? q.tool : undefined,
          target:typeof q.target === 'string' ? q.target.slice(0,2048) : undefined, complete:q.complete === true,externalDecision:q.externalDecision === true};
    }
    if (r.history !== undefined && !Array.isArray(r.history)) protocol();
    return {taskId:r.taskId, generation:r.generation, commandId:r.commandId, state:r.state, stop:r.stop === true,
      requests:r.requests.map(question),history:r.history?.map(value => {
        const q = object(value);
        if (!id(q.generation) || !bounded(q.commandId,256) || (q.state !== 'ANSWERED' && q.state !== 'EXPIRED' && q.state !== 'DISPATCH_STARTED')) protocol();
        return {...question(q), generation:q.generation, commandId:q.commandId, state:q.state,
          answer:typeof q.answer === 'boolean' ? q.answer : typeof q.answer === 'string' ? q.answer.slice(0,512) : undefined,
          actor:bounded(q.actor,24) ? q.actor : undefined, respondedAt:bounded(q.respondedAt,64) ? q.respondedAt : undefined};
      })};
  }

  async action(value: unknown) {
    const {agentKey,sessionId,data} = target(value,['taskId','generation','commandId','kind','inputId','answer','requestKey']);
    const {taskId,generation,commandId,kind,inputId,answer,requestKey} = data;
    if (!id(taskId) || !id(generation) || !bounded(commandId,256) || !id(requestKey)
      || (kind !== 'stop' && kind !== 'respond') || (kind === 'stop' && (inputId !== undefined || answer !== undefined))
      || (kind === 'respond' && (!bounded(inputId,80) || typeof answer !== 'string' || !answer.trim() || answer.length > 4096))) invalid();
    const p = object(await this.read({operation:'agentWorkbenchAction',id:agentKey,args:{sessionId,taskId,generation,commandId,kind,inputId,answer,requestKey}}));
    if (p.taskId !== taskId || p.requestKey !== requestKey || (kind === 'respond' && p.inputRequestId !== inputId)
      || p.state !== (kind === 'stop' ? 'APPLIED' : 'ACKNOWLEDGED')) protocol();
    return {state:p.state as string};
  }

  async review(value: unknown): Promise<LinkReview> {
    const {agentKey,sessionId,data:{turnId}} = target(value,['turnId']);
    if (turnId !== undefined && !id(turnId)) invalid();
    const p = object(await this.read({operation:'agentWorkbenchReview',id:agentKey,args:{sessionId,turnId}}));
    if (p.sessionId !== sessionId || !Array.isArray(p.turns) || !Array.isArray(p.files)
      || (p.turnId !== null && (!id(p.turnId) || turnId !== undefined && p.turnId !== turnId))) protocol();
    return {turnId:p.turnId, partial:p.partial === true, limitedHistory:p.limitedHistory === true,
      turns:p.turns.map(value => { const t = object(value); if (!id(t.id) || typeof t.at !== 'string') protocol(); return {id:t.id,at:t.at}; }),
      files:p.files.map(value => { const f = object(value);
        if (!bounded(f.path,1024) || typeof f.patch !== 'string' || !bounded(f.kind,32)) protocol();
        return {path:f.path,patch:f.patch,kind:f.kind,movedTo:bounded(f.movedTo,1024) ? f.movedTo : undefined};
      })};
  }

  async send(value: unknown): Promise<{taskId:string}> {
    const {agentKey,sessionId,requestKey,text,model,effort} = input(value,['agentKey','sessionId','requestKey','text','model','effort']);
    if ((model !== undefined && (!bounded(model) || sessionId !== undefined))
      || (effort !== undefined && (!bounded(effort,32) || !model))) invalid();
    if (!id(agentKey) || (sessionId !== undefined && !id(sessionId)) || !id(requestKey)
      || typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 16384) invalid();
    const data = object(await this.read({operation:model ? 'agentWorkbenchSend' : 'agentSessionSend', id:agentKey, args:{sessionId,requestKey,text,model,effort}}));
    if (!id(data.taskId)) protocol();
    return {taskId:data.taskId};
  }
}
