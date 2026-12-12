import type { AccountQuota, LinkUsage, TuiWindowInfo, UsageTrend } from './linkWindows';
import type { WorkbenchGitApi } from './workbenchGit';
import type { TuiDockRequest } from './linkWindows';

export interface LinkAgent {
  key: string;
  engine: string;
  project: string;
  enabled: boolean;
  running: boolean;
  backendStoreId?:string;
}

export interface LinkSession {
  providerBinding?:ProviderPin & {model?:string;effort?:string};
  id: string;
  title: string;
  at: string;
  taskId?: string;
  live: boolean;
  paused: boolean;
  actualModel?: string;
  actualEffort?: string;
  runState?: string;
}

export interface LinkMessage {
  id: string;
  role: string;
  kind: string;
  text: string;
  tool?: string;
  truncated: boolean;
  error: boolean;
  seq?: number;
  done?: boolean;
}

export interface PiSessionModel { configuredModel?:string; funding?:'member'|'custom' }
export interface LinkPage extends PiSessionModel {
  previewEnded?:boolean;
  actualModel?: string;
  actualEffort?: string;
  items: LinkMessage[];
  live: boolean;
  before?: string;
}

export interface LinkTarget {
  agentKey: string;
  sessionId: string;
}
export interface ApprovalRef { taskId:string; generation:string; commandId:string; inputId:string }
export interface LinkQuestion {
  id:string; title:string; method:string; options:string[]; createdAt:string; expiresAt?:number;
  tool?:string; target?:string; complete?:boolean; externalDecision?:boolean;
}
export interface LinkReceipt extends LinkQuestion {
  generation:string; commandId:string; state:'ANSWERED'|'EXPIRED'|'DISPATCH_STARTED'; answer?:string|boolean; respondedAt?:string; actor?:string;
}

export interface PageRequest extends LinkTarget {
  before?: string;
  after?: string;
  liveSeq?: number;
}

export interface LinkMaterial { name:string; materialRef:string; sha256:string }
export interface ProviderPin {ref:string;revision:string}
export interface LinkModel {modelRef:string;displayName?:string;efforts:string[]}
export interface LinkCapabilities extends PiSessionModel {
  taskSharing?:boolean;
  desktopComposer?: boolean;
  policyModes?:string[];
  materials?:boolean;
  extensions?:boolean;
  sharedSessions: boolean;
  models: LinkModel[];
  ccSwitch?:{
    backendStoreId:string;hostRouteRevision:string;revision:string;current?:string;
    mode:string;error?:string;providers:Array<ProviderPin & {name:string;models:LinkModel[]}>;
  };
  controls: boolean;
  review: boolean;
}
export interface LinkRun {
  taskId: string;
  generation: string;
  commandId: string;
  state: string;
  stop: boolean;
  requests: LinkQuestion[];
  history?:LinkReceipt[];
}
export interface LinkAction extends LinkTarget {
  taskId: string;
  generation: string;
  commandId: string;
  kind: 'stop' | 'respond';
  inputId?: string;
  answer?: string;
  requestKey: string;
}
export interface LinkReview {
  turns: {id: string; at: string}[];
  turnId: string | null;
  files: {path: string; patch: string; kind: string; movedTo?: string}[];
  partial: boolean;
  limitedHistory: boolean;
}
export interface ProviderReceipt {agentKey:string;backendStoreId:string;requestKey:string}
export interface SendRequest {
  workbenchProvider?:ProviderPin;
  backendStoreId?:string;
  hostRouteRevision?:string;
  agentKey: string;
  sessionId?: string;
  requestKey: string;
  text: string;
  model?: string;
  effort?: string;
  accessMode?:string;
  materials?:LinkMaterial[];
}

export interface LinkCatalog {
  instance: string;
  agents: LinkAgent[];
}

export type LinkResult<T> = {ok: true; data: T} | {ok: false; error: string};
export type PiModelInput = {mode:'custom'; endpoint:string; model:string; key:string; session?:string}
  | {mode:'member'; memberId:string; model:string};
export interface PiModelView {mode?:'custom'|'member'; endpoint?:string; model?:string}
export interface PiMemberModels {signedIn:boolean; memberId?:string; models:string[]; userCode?:string}
export type StudioCommand =
  | {op:'list'|'member'|'login'}
  | {op:'pause';ruleId:string;revision:number;paused:boolean}
  | {op:'bot'|'schedule';agentKey:string;requestKey:string;instruction:string;deviceId?:string;timezone?:string;schedule?:{kind:string;at?:string;everySeconds?:number;timeOfDay?:string;dayOfWeek?:number}};
export interface StudioResult {
  signedIn?:boolean; memberId?:string; plan?:string; credits?:string; fileBytes?:string; relayBytes?:string; userCode?:string;
  bots?:{id:string;title:string;state:string;children:number}[];
  rules?:{id:string;title:string;revision:number;paused:boolean;next?:string}[];
  devices?:{id:string;label:string}[];
}
export interface ApprovalPhone { id:string; label:string; revision:string; shared:boolean; capable:boolean; actions:string[] }
export type PhoneApprovalTarget = LinkTarget & ApprovalRef;
export interface LinkApi extends WorkbenchGitApi {
  approvalPhones(target:PhoneApprovalTarget):Promise<LinkResult<ApprovalPhone[]>>;
  shareApproval(target:PhoneApprovalTarget & {deviceId:string;revision:string;enabled:boolean}):Promise<LinkResult<boolean>>;
  installed(): Promise<LinkResult<boolean>>;
  openLink(): Promise<LinkResult<boolean>>;
  sagePiStatus(): Promise<LinkResult<string>>;
  sagePiModel(): Promise<LinkResult<PiModelView>>;
  sagePiMemberModels(): Promise<LinkResult<PiMemberModels>>;
  configureSagePi(model: PiModelInput): Promise<LinkResult<boolean>>;
  openMemberDevice(code:string):Promise<LinkResult<boolean>>;
  startSagePi(): Promise<LinkResult<boolean>>;
  openCloudDevelopment(): Promise<LinkResult<boolean>>;
  openDownloads(): Promise<LinkResult<boolean>>;
  studio(command:StudioCommand):Promise<LinkResult<StudioResult>>;
  image(agent:string,relative:string):Promise<LinkResult<string>>;
  attach(agentKey:string):Promise<LinkResult<LinkMaterial | null>>;
  voice():Promise<LinkResult<string>>;
  files(query:{agentKey:string;sessionId?:string;query:string}):Promise<LinkResult<string[]>>;
  extensions(agentKey:string):Promise<LinkResult<{skills:string[];commands:string[];servers:string[]}>>;
  usage(days: 1 | 7): Promise<LinkResult<LinkUsage>>;
  usageTrend():Promise<LinkResult<UsageTrend>>;
  quota(): Promise<LinkResult<AccountQuota[]>>;
  openTui(target: LinkTarget & {title?: string}): Promise<LinkResult<TuiWindowInfo>>;
  tileTui(): Promise<LinkResult<boolean>>;
  tuiWindows(): Promise<LinkResult<TuiWindowInfo[]>>;
  focusTui(id: number): Promise<LinkResult<boolean>>;
  dockTui(request:TuiDockRequest): Promise<LinkResult<boolean>>;
  catalog(): Promise<LinkResult<LinkCatalog>>;
  capabilities(agentKey: string): Promise<LinkResult<LinkCapabilities>>;
  run(target: LinkTarget & {taskId?:string; inputId?:string}): Promise<LinkResult<LinkRun | null>>;
  review(request: LinkTarget & {turnId?: string}): Promise<LinkResult<LinkReview>>;
  action(request: LinkAction): Promise<LinkResult<{state: string}>>;
  sessions(agentKey: string): Promise<LinkResult<LinkSession[]>>;
  transcript(request: PageRequest): Promise<LinkResult<LinkPage>>;
  providerReceipt(request:ProviderReceipt):Promise<LinkResult<{taskId:string;failed?:boolean}>>;
  send(request: SendRequest): Promise<LinkResult<{taskId: string}>>;
}
