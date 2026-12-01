import type { LinkAgent, LinkMessage, LinkPage, SendRequest } from '../../../electron/shared/link';

export const engineLabel = (engine: string): string => ({
  codex:'Codex', claude:'Claude Code', 'codex-desktop':'Codex Desktop', 'claude-desktop':'Claude Desktop'
}[engine] ?? engine);

export function available(agent: LinkAgent): boolean {
  return agent.enabled && agent.running;
}
export function runLabel(state?: string): string {
  return ({RUNNING:'运行中',PREPARING:'准备中',WAITING_INPUT:'等待答复',SUCCEEDED:'已完成',FAILED:'失败',
    CANCELLED:'已停止',PAUSED:'已暂停'} as Record<string,string>)[state ?? ''] ?? '';
}
export const projectKey = (project: string): string => project.replaceAll('/', '\\').replace(/\\+$/,'').toLowerCase();
export const projectName = (project: string): string => project.split(/[\\/]/).filter(Boolean).at(-1) ?? project;

export interface Selection { agentKey: string; sessionId?: string }
export const sameSelection = (a: Selection | null, b: Selection): boolean =>
  a?.agentKey === b.agentKey && a.sessionId === b.sessionId;
export const storageKey = (instance: string, ...parts: string[]): string =>
  'link.workbench.v1.' + JSON.stringify([instance,...parts]);

export function readLocal<T>(key: string): T | null {
  try { const raw = localStorage.getItem(key); return raw === null ? null : JSON.parse(raw) as T; }
  catch { return null; }
}
export function writeLocal(key: string, value: unknown): boolean {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch { return false; }
}

export interface Outgoing { request: SendRequest; taskId?: string }
export function readOutgoing(key: string, target: Selection): Outgoing | null {
  const saved = readLocal<Outgoing>(key);
  const request = saved?.request;
  if (!request || typeof request.text !== 'string' || typeof request.requestKey !== 'string'
    || !sameSelection(target, request) || (saved.taskId !== undefined && typeof saved.taskId !== 'string')) return null;
  return saved;
}

export function mergePage(rows: LinkMessage[], page: LinkPage, earlier: boolean): LinkMessage[] {
  const byId = new Map<string, LinkMessage>();
  for (const row of rows) if (row.id !== 'live') byId.set(row.id,row);
  for (const row of page.items) if (row.id !== 'live') byId.set(row.id,row);
  const stable = [...byId.values()].sort((a,b) => Number(a.id) - Number(b.id));
  const tail = (earlier ? rows : page.items).find(row => row.id === 'live');
  if (tail && tail.text !== stable.at(-1)?.text) stable.push(tail);
  return stable;
}

const errors: Record<string,string> = {
  MODEL_REF_UNKNOWN:'模型目录已更新，请重新选择。', MODEL_EFFORT_UNSUPPORTED:'当前模型不支持这个推理强度。',
  NATIVE_INPUT_EXPIRED:'这项请求已经结束，请查看最新状态。', NATIVE_TARGET_CHANGED:'当前轮次已结束或切换，请核对最新状态。',
  LINK_COMPONENT_MISSING:'未找到 Agent Link 桌面组件，请检查本机 Windows 安装。',
  QUOTA_UNAVAILABLE:'Agent Link 账户额度读取失败，请检查本机账户连接后刷新。',
  REVIEW_TOO_LARGE:'这份压缩记录太大，无法载入轮次变更。',
  WINDOWS_REQUIRED:'此入口需要 Windows Agent Link。',
  LINK_UNAVAILABLE:'未能连接本机 Link Host，请检查 Agent Link 是否已启动。',
  LINK_TIMEOUT:'读取 Link Host 超时，请稍后重试。',
  LINK_PROTOCOL:'Host 返回了无法识别的会话数据，请检查 Agent Link 版本。',
  LINK_UNSUPPORTED:'当前 Agent Link 版本未提供此操作。',
  SESSION_NOT_FOUND:'该会话已移走或当前工作区无法读取。',
  WORKSPACE_OFFLINE:'工作区未运行，请在 Agent Link 中启用。',
  SHARED_SESSION_BUSY:'此会话正在处理另一条请求，请在完成后再发送。',
  INVALID_REQUEST:'当前工作区或请求不支持此操作。',
  IDEMPOTENCY_PAYLOAD_MISMATCH:'原请求与 Host 回执不一致，请核对会话。',
  GATEWAY_UNAVAILABLE:'Link 网关尚未就绪。',
  LOCAL_SOURCE_UNAVAILABLE:'工作区的会话记录暂不可读。'
};
export const errorText = (code: string): string => errors[code] ?? '操作暂时不可用，请检查本机 Agent Link。';
