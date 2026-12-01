export interface LinkUsage {
  state: 'ready' | 'missing' | 'unavailable';
  engines: {engine: string; requests: number; inputTokens: number; outputTokens: number}[];
}
export interface UsageTrend {
  state:LinkUsage['state'];
  days:{day:string;requests:number;inputTokens:number;outputTokens:number}[];
}
export interface AccountQuota {
  provider: string;
  status: 'available' | 'unavailable' | 'error';
  plan?: string;
  credits?: number;
  windows: {label: string; remaining: number | null; resetsAt: string | null}[];
}
export interface TuiWindowInfo {
  docked?: boolean;
  id: number;
  title: string;
  engine: string;
  project: string;
  sessionId: string;
}
export interface TuiDockRequest {
  id: number;
  bounds: {x:number; y:number; width:number; height:number} | null;
}
export interface TuiApi {
  start(size: {cols: number; rows: number}): Promise<{ok: boolean; info?: TuiWindowInfo}>;
  input(text: string): void;
  resize(size: {cols: number; rows: number}): void;
  onData(fn: (data: string) => void): () => void;
  onExit(fn: (code: number) => void): () => void;
}

