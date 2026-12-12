import type { LinkAgent, LinkCapabilities, LinkCatalog, LinkMessage, LinkMaterial, StudioResult, LinkPage, LinkResult, LinkReview, LinkRun, LinkSession } from '../../shared/link';
import type { LinkHost } from './pipe';
import type { PiModelView, PiMemberModels } from '../../shared/link';
import type { PiModelState } from '../../shared/piWorkbench';
export interface PiModelRuntime {supplier:string; endpoint:string; model:string; key:string; session?:string}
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
function piSessionModel(row: RecordValue): Pick<LinkPage,'configuredModel'|'funding'> {
  return {configuredModel:bounded(row.configuredModel,256) ? row.configuredModel : undefined,
    funding:row.funding === 'member' || row.funding === 'custom' ? row.funding : undefined};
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

function revision(v:unknown):v is string{return typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);}
function modelList(values:unknown){
  if(!Array.isArray(values))protocol();
  return values.slice(0,256).map(value=>{
    const m=object(value);
    if(!bounded(m.modelRef))protocol();
    return {modelRef:m.modelRef,efforts:strings(m.efforts),...(bounded(m.displayName)?{displayName:m.displayName}:{})};
  });
}
function providerOptions(c:RecordValue):LinkCapabilities['ccSwitch'] {
  if(c.providerComposeVersion!==1)return;
  if(!id(c.backendStoreId)||!revision(c.hostRouteRevision))protocol();
  const cc=object(c.ccSwitch);
  if(!revision(cc.revision)||!Array.isArray(cc.providers))protocol();
  return {backendStoreId:c.backendStoreId,hostRouteRevision:c.hostRouteRevision,revision:cc.revision,
    mode:['direct','proxy','aggregate'].includes(String(c.routeMode))?String(c.routeMode):'unknown',
    current:bounded(cc.current,100)?cc.current:undefined,
    error:c.catalogTruncated?'CC_CATALOG_TOO_LARGE':bounded(cc.error,60)&&publicErrors.has(cc.error)?cc.error:undefined,
    providers:cc.providers.slice(0,256).map(value=>{
      const p=object(value);if(!revision(p.ref)||!revision(p.revision)||!bounded(p.name,100))protocol();
      return {ref:p.ref,revision:p.revision,name:p.name,models:modelList(p.models)};
    })};
}
const publicErrors = new Set(['CC_UNSUPPORTED','CC_CATALOG_UNAVAILABLE','CC_CATALOG_TOO_LARGE','CC_PROVIDER_CHANGED',
  'CC_ROUTE_UNAVAILABLE','CC_POLICY_CONFLICT','INVALID_PROVIDER','MODEL_REF_REQUIRED','REQUEST_NOT_FOUND',
  'LOCAL_SOURCE_IDENTITY_CHANGED','STORE_IDENTITY_CHANGED','INVALID_REQUEST', 'WINDOWS_REQUIRED', 'LINK_TIMEOUT', 'LINK_PROTOCOL','REVIEW_TOO_LARGE',
  'GRANT_REVISION_CONFLICT','MODEL_CONSENT_REQUIRED','MODEL_ENTITLEMENT_REQUIRED','MEMBER_LOGIN_REQUIRED','MEMBER_MODEL_UNAVAILABLE',
  'LINK_COMPONENT_MISSING','LINK_OPEN_FAILED','QUOTA_UNAVAILABLE','MODEL_REF_UNKNOWN','MODEL_EFFORT_UNSUPPORTED','NATIVE_INPUT_EXPIRED','NATIVE_TARGET_CHANGED',
  'SHARED_SESSION_BUSY', 'SESSION_NOT_FOUND', 'GATEWAY_UNAVAILABLE', 'IDEMPOTENCY_PAYLOAD_MISMATCH',
  'MODEL_BINDING_UNCONFIGURED','MODEL_AUTH_UNAVAILABLE','MODEL_HEADER_UNCONFIGURED','NATIVE_PI_START_FAILED','DEVICE_SCOPE_DENIED','PREFLIGHT_CHANGED','MEMBER_ACCOUNT_CHANGED','MEMBER_ACCOUNT_UNAVAILABLE','BOT_COORDINATOR_UNSUPPORTED','INVALID_SCHEDULE','IMAGE_UNAVAILABLE','MATERIAL_TOO_LARGE','ACCESS_POLICY_REQUIRES_IDLE','MODEL_OVERRIDE_REQUIRES_IDLE','WORKBENCH_POLICY_UNAVAILABLE','VOICE_UNAVAILABLE','LINK_UNSUPPORTED', 'WORKSPACE_OFFLINE', 'LOCAL_SOURCE_UNAVAILABLE', 'SHARED_SESSION_UNSUPPORTED']);

export async function linkResult<T>(work: () => Promise<T>): Promise<LinkResult<T>> {
  try { return {ok:true, data:await work()}; }
  catch (error) {
    const message = error instanceof Error ? error.message : '';
    return {ok:false, error:error instanceof GitError || publicErrors.has(message) ? message : 'LINK_UNAVAILABLE'};
  }
}

export class LinkOperations {
  constructor(private readonly host: Pick<LinkHost, 'identity' | 'call'>) {}

  private async approvalPhoneRequest(value:unknown, change:boolean) {
    const fields = ['taskId','inputId','generation','commandId'];
    const {agentKey,sessionId,data} = target(value,change ? [...fields,'deviceId','revision','enabled'] : fields);
    if (!agentKey.startsWith('native-pi.') || sessionId !== data.taskId || !fields.every(k=>id(data[k]))) invalid();
    if (change && (!id(data.deviceId) || !cursor(data.revision) || typeof data.enabled !== 'boolean')) invalid();
    const {agentKey:_,...args} = data;
    return this.read({operation:'piApprovalPhones',id:agentKey,args});
  }
  async approvalPhones(value:unknown) {
    const rows = await this.approvalPhoneRequest(value,false);
    if (!Array.isArray(rows)) protocol();
    return rows.map(row=>{
      const d = object(row);
      if (!id(d.id) || !cursor(d.revision) || typeof d.shared !== 'boolean' || typeof d.capable !== 'boolean') protocol();
      return {id:d.id, label:bounded(d.label) ? d.label : d.id, revision:d.revision,
        shared:d.shared,capable:d.capable,actions:strings(d.actions)};
    });
  }
  async shareApproval(value:unknown) {
    if (await this.approvalPhoneRequest(value,true) !== true) protocol();
    return true;
  }

  async sagePiStatus(): Promise<string> {
    const state = await this.read({operation:'sagePiStatus'});
    if (typeof state !== 'string' || !['unconfigured','available','missing','preparing','enabled','NATIVE_PI_START_FAILED'].includes(state)) protocol();
    return state;
  }

  async startSagePi(): Promise<boolean> {
    if (await this.read({operation:'startSagePi'}) !== true) protocol();
    return true;
  }

  async sagePiModel(): Promise<PiModelView> {
    const data = object(await this.read({operation:'sagePiModel'}));
    return {mode:data.mode === 'member' || data.mode === 'custom' ? data.mode : undefined,
      model:bounded(data.model,256) ? data.model : undefined, endpoint:bounded(data.endpoint,2048) ? data.endpoint : undefined};
  }

  async sagePiMemberModels(): Promise<PiMemberModels> {
    const data = object(await this.read({operation:'sagePiMemberModels'}));
    if (typeof data.signedIn !== 'boolean') protocol();
    return {signedIn:data.signedIn, memberId:id(data.memberId) ? data.memberId : undefined,
      models:Array.isArray(data.models) ? data.models.filter((m):m is string => bounded(m,256)) : [],
      userCode:typeof data.userCode==='string' && /^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(data.userCode) ? data.userCode : undefined};
  }

  async configureSagePi(value:unknown):Promise<boolean> {
    const data = object(value);
    const member = data.mode === 'member';
    input(data, member ? ['mode','model','memberId'] : ['mode','model','endpoint','key','session']);
    if (!bounded(data.model,256) || (member ? !id(data.memberId) : data.mode !== 'custom' ||
      !bounded(data.endpoint,2048) || !bounded(data.key,4096) || (data.session !== undefined && !bounded(data.session,4096)))) invalid();
    if (await this.read({operation:'configureSagePi',args:data}) !== true) protocol();
    return true;
  }

  async piModelPresets(): Promise<PiModelState> {
    const data = object(await this.read({operation:'piModelPresets'}));
    const presets = (Array.isArray(data.presets) ? data.presets : []).map(row => {
      const d = object(row);
      if (!id(d.id) || !bounded(d.label,64) || !bounded(d.endpoint,2048) || !bounded(d.model,256)) protocol();
      return {id:d.id, label:d.label, endpoint:d.endpoint, model:d.model};
    });
    return {supplier:bounded(data.supplier,32) ? data.supplier : 'environment',
      model:bounded(data.model,256) ? data.model : undefined, presets};
  }

  async piModelPresetSave(value:unknown):Promise<boolean> {
    const data = input(value,['id','label','endpoint','model','key','session']);
    if ((data.id !== undefined && !id(data.id)) || (data.label !== undefined && !bounded(data.label,64)) ||
      !bounded(data.endpoint,2048) || !bounded(data.model,256) || !bounded(data.key,4096) ||
      (data.session !== undefined && !bounded(data.session,4096))) invalid();
    if (await this.read({operation:'piModelPresetSave',args:data}) !== true) protocol();
    return true;
  }

  async piModelPresetDelete(value:unknown):Promise<boolean> {
    const data = input(value,['id']);
    if (!id(data.id)) invalid();
    if (await this.read({operation:'piModelPresetDelete',args:data}) !== true) protocol();
    return true;
  }

  async piModelSelect(value:unknown):Promise<boolean> {
    const data = object(value);
    if (data.supplier === 'member') {
      input(data,['supplier','memberId','model']);
      if (!id(data.memberId) || !bounded(data.model,256)) invalid();
    } else if (data.supplier === 'custom') {
      input(data,['supplier','presetId']);
      if (!id(data.presetId)) invalid();
    } else if (data.supplier !== 'environment' || Object.keys(data).length !== 1) invalid();
    if (await this.read({operation:'piModelSelect',args:data}) !== true) protocol();
    return true;
  }

  async piModelRuntime(): Promise<PiModelRuntime> {
    const data = object(await this.read({operation:'piModelRuntime'}));
    if (!bounded(data.supplier,32) || !bounded(data.endpoint,2048) || !bounded(data.model,256) || !bounded(data.key,4096)) protocol();
    return {supplier:data.supplier, endpoint:data.endpoint, model:data.model, key:data.key,
      session:bounded(data.session,4096) ? data.session : undefined};
  }

  async memberCancel():Promise<boolean> {
    if (await this.read({operation:'memberCancel'}) !== true) protocol();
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
      return {key:a.key, engine:a.engine, project:a.project, enabled:a.enabled, running:a.running,...(id(a.backendStoreId)?{backendStoreId:a.backendStoreId}:{})};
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
      const b=s.providerBinding && object(s.providerBinding);
      const pin=b && typeof b==='object' && 'ref' in b && 'revision' in b && (b.ref==='follow'||revision(b.ref)) && revision(b.revision)
        ? {ref:b.ref,revision:b.revision,model:'model' in b&&bounded(b.model)?b.model:undefined,
          effort:'effort' in b&&bounded(b.effort,32)?b.effort:undefined}:undefined;
      if(s.providerBinding&&!pin)protocol();
      return {...(pin?{providerBinding:pin}:{}),id:s.id, title:typeof s.title === 'string' && s.title.trim() ? s.title : '无标题会话',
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
    return {...piSessionModel(p), previewEnded:p.previewEnded === true, items, before:cursor(p.before) ? p.before : undefined, live:p.live === true,
      actualModel:bounded(p.actualModel) ? p.actualModel : undefined, actualEffort:bounded(p.actualEffort) ? p.actualEffort : undefined};
  }

  async capabilities(key: unknown): Promise<LinkCapabilities> {
    if (!id(key)) invalid();
    const c = object(await this.read({operation:'agentWorkbenchCapabilities',id:key}));
    if (typeof c.sharedSessions !== 'boolean' || !Array.isArray(c.models)) protocol();
    const models=modelList(c.models);
    const ccSwitch=providerOptions(c);
    return {...piSessionModel(c), ...(ccSwitch?{ccSwitch}:{}),taskSharing:c.taskSharing === true, sharedSessions:c.sharedSessions, models, ...(c.desktopComposer === true ? {desktopComposer:true,policyModes:strings(c.policyModes),
      materials:c.materials===true,extensions:c.extensions===true} : {}), controls:c.controls === true, review:c.review === true};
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

  async studio(value:unknown):Promise<StudioResult> {
    const command=object(value);
    const label=(v:unknown)=> typeof v==='string' ? v.slice(0,500) : undefined;
    const rows=(v:unknown)=>Array.isArray(v) ? v.map(object) : protocol();
    if(command.op==='member' || command.op==='login'){
      const result=object(await this.read({operation:command.op==='member'?'studioMember':'memberLogin'}));
      return {signedIn:result.signedIn===true,plan:label(result.plan),memberId:label(result.memberId),userCode:label(result.userCode),
        credits:label(result.credits),fileBytes:label(result.fileBytes),relayBytes:label(result.relayBytes)};
    }
    if(command.op==='list'){
      const bots=rows(object(await this.read({operation:'studioBots'})).items);
      const rules=rows(object(await this.read({operation:'studioSchedules'})).items);
      const devices=rows(await this.read({operation:'devices'}));
      return {bots:bots.filter(b=>id(b.botId)).map(b=>({id:String(b.botId),title:label(b.title) ?? '',state:label(b.state) ?? '',children:Array.isArray(b.children)?b.children.length:0})),
        rules:rules.filter(r=>id(r.ruleId) && typeof r.revision==='number').map(r=>({id:String(r.ruleId),title:label(r.instruction) ?? '',revision:Number(r.revision),paused:r.paused===true,next:label(r.nextFireAt)})),
        devices:devices.filter(d=>d.grantActive===true && id(d.deviceGrantId)).map(d=>({id:String(d.deviceGrantId),label:label(d.label) ?? String(d.deviceGrantId)}))};
    }
    if(command.op==='pause'){
      if(!id(command.ruleId) || typeof command.revision!=='number' || !Number.isSafeInteger(command.revision) || typeof command.paused!=='boolean')invalid();
      await this.read({operation:'studioSchedulePause',id:command.ruleId,args:{revision:command.revision,paused:command.paused}});
      return {};
    }
    if(!['bot','schedule'].includes(String(command.op)) || !id(command.agentKey) || !id(command.requestKey) || !bounded(command.instruction,10000))invalid();
    const args:RecordValue={instruction:command.instruction,requestKey:command.requestKey};
    if(command.op==='bot'){
      if(!id(command.deviceId))invalid();
      args.deviceId=command.deviceId;
    }else{
      const schedule=input(command.schedule,['kind','at','timeOfDay','everySeconds','dayOfWeek']);
      if(!['once','interval','daily','weekly'].includes(String(schedule.kind)) || !bounded(command.timezone,120))invalid();
      args.schedule=schedule;args.timezone=command.timezone;
    }
    await this.read({operation:command.op==='bot'?'studioBotCreate':'studioScheduleCreate',id:command.agentKey,args});
    return {};
  }

  async files(value:unknown) {
    const {agentKey,sessionId,query}=input(value,['agentKey','sessionId','query']);
    if (!id(agentKey) || sessionId !== undefined && !id(sessionId) || !bounded(query,256)) invalid();
    return strings(object(await this.read({operation:'agentWorkbenchFiles',id:agentKey,args:{sessionId,query}})).paths);
  }
  async extensions(key:unknown) {
    if(!id(key)) invalid();
    const out=object(await this.read({operation:'agentWorkbenchExtensions',id:key}));
    return {skills:strings(out.skills),commands:strings(out.commands),servers:strings(out.servers)};
  }
  async attachment(key:unknown,path:string):Promise<LinkMaterial> {
    if(!id(key)) invalid();
    const item=object(await this.read({operation:'agentWorkbenchAttach',id:key,args:{path}}));
    if(!bounded(item.name,140) || typeof item.sha256!=='string' || !/^[a-f0-9]{64}$/.test(item.sha256) || typeof item.materialRef!=='string' || !/^material:\/\/[\w.-]{1,128}$/.test(item.materialRef)) protocol();
    return {name:item.name,sha256:item.sha256,materialRef:item.materialRef};
  }
  async providerReceipt(value:unknown):Promise<{taskId:string;failed?:boolean}> {
    const {agentKey,backendStoreId,requestKey}=input(value,['agentKey','backendStoreId','requestKey']);
    if(!id(agentKey)||!id(backendStoreId)||!id(requestKey))invalid();
    const reply=object(await this.read({operation:'agentWorkbenchProviderReceipt',id:agentKey,args:{backendStoreId,requestKey}}));
    if(!id(reply.taskId)||reply.requestKey!==requestKey)protocol();
    return {taskId:reply.taskId,...(reply.state==='FAILED'?{failed:true}:{})};
  }

  async send(value: unknown): Promise<{taskId:string}> {
    const {agentKey,sessionId,requestKey,text,model,effort,accessMode,materials,backendStoreId,workbenchProvider,hostRouteRevision} =
      input(value,['agentKey','sessionId','requestKey','text','model','effort','accessMode','materials','backendStoreId','workbenchProvider','hostRouteRevision']);
    if(workbenchProvider!==undefined){
      const pin=input(workbenchProvider,['ref','revision']);
      if((pin.ref!=='follow'&&(!revision(pin.ref)||!model))||!revision(pin.revision)||!revision(hostRouteRevision)||!id(backendStoreId)||!accessMode)invalid();
    }else if(backendStoreId!==undefined||hostRouteRevision!==undefined)invalid();
    if (accessMode!==undefined && !['workspace','phone','open'].includes(String(accessMode))) invalid();
    if (materials!==undefined && (!Array.isArray(materials) || !materials.length || materials.length>8 || materials.some(m=>!m || typeof m.materialRef!=='string' || !/^material:\/\/[\w.-]{1,128}$/.test(m.materialRef) || !/^[a-f0-9]{64}$/.test(m.sha256)))) invalid();
    if ((model !== undefined && !bounded(model))
      || (effort !== undefined && (!bounded(effort,32) || !model))) invalid();
    if (!id(agentKey) || (sessionId !== undefined && !id(sessionId)) || !id(requestKey)
      || typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 16384) invalid();
    const data = object(await this.read({operation:workbenchProvider?'agentWorkbenchProviderCompose':accessMode || materials || model && sessionId ? 'agentWorkbenchCompose' : model ? 'agentWorkbenchSend' : 'agentSessionSend', id:agentKey, args:{sessionId,requestKey,text,model,effort,accessMode,materials,...(workbenchProvider?{workbenchProvider,backendStoreId,hostRouteRevision}:{})}}));
    if (!id(data.taskId)) protocol();
    return {taskId:data.taskId};
  }
}
