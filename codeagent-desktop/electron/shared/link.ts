import type { AccountQuota, LinkUsage, TuiWindowInfo, UsageTrend } from './linkWindows';
import type { WorkbenchGitApi } from './workbenchGit';
import type { TuiDockRequest } from './linkWindows';

export interface LinkAgent {
  key: string;
  engine: string;
  project: string;
  enabled: boolean;
  running: boolean;
}

export interface LinkSession {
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

export interface LinkPage {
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

export interface LinkCapabilities {
  sharedSessions: boolean;
  models: {modelRef: string; efforts: string[]}[];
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
export interface SendRequest {
  agentKey: string;
  sessionId?: string;
  requestKey: string;
  text: string;
  model?: string;
  effort?: string;
}

export interface LinkCatalog {
  instance: string;
  agents: LinkAgent[];
}

export type LinkResult<T> = {ok: true; data: T} | {ok: false; error: string};
export interface LinkApi extends WorkbenchGitApi {
  installed(): Promise<LinkResult<boolean>>;
  openLink(): Promise<LinkResult<boolean>>;
  sagePiStatus(): Promise<LinkResult<string>>;
  startSagePi(): Promise<LinkResult<boolean>>;
  openDownloads(): Promise<LinkResult<boolean>>;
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
  send(request: SendRequest): Promise<LinkResult<{taskId: string}>>;
}
