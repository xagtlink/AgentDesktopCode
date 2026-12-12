import type { ApprovalRef, LinkAgent, SendRequest } from '../../../electron/shared/link';

export const engineLabel = (engine: string): string => ({
  codex:'Codex', claude:'Claude Code', pi:'Pi CLI', 'sage-pi':'Sage Pi', 'codex-desktop':'Codex Desktop', 'claude-desktop':'Claude Desktop'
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

export interface Selection { agentKey: string; sessionId?: string; approval?:ApprovalRef }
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

const errors: Record<string,string> = {
  CC_UNSUPPORTED:'执行端版本过旧，请升级 Windows Link 和 CLI bridge。',
  CC_CATALOG_UNAVAILABLE:'无法读取 CC Switch，请检查配置目录后刷新。',
  CC_CATALOG_TOO_LARGE:'供应商目录过大，请精简配置后刷新。',
  CC_PROVIDER_CHANGED:'供应商配置已变化，请刷新并重新选择模型。',
  CC_ROUTE_UNAVAILABLE:'当前工作区的 CC Switch 路由不可用，请检查代理后重连。',
  CC_POLICY_CONFLICT:'工作区策略不允许独立指定供应商。',
  MODEL_REF_REQUIRED:'请选择此供应商支持的模型。',
  STORE_IDENTITY_CHANGED:'工作区状态库已更换，请返回原工作区核对。',
  LOCAL_SOURCE_IDENTITY_CHANGED:'工作区连接已变化，请重新连接。',
  INVALID_PROVIDER:'无效的供应商选择。',
  MODEL_BINDING_UNCONFIGURED:'请填写模型名称和 HTTPS 接口地址。本机服务也可使用回环 HTTP 地址。',
  MODEL_AUTH_UNAVAILABLE:'请填写模型供应商提供的 API 密钥。',
  MODEL_HEADER_UNCONFIGURED:'请填写 OpenCode 的会话标识。',
  GRANT_REVISION_CONFLICT:'设备授权刚刚发生变化，请核对最新状态后重试。',
  MODEL_CONSENT_REQUIRED:'原设备授权未包含模型调用，请在 Agent Link 退出会员后重新登录授权。',
  MODEL_ENTITLEMENT_REQUIRED:'当前会员没有模型权益，可以切换账号或使用自己的模型。',
  MEMBER_LOGIN_REQUIRED:'请先登录并授权本机使用会员模型。',
  MEMBER_MODEL_UNAVAILABLE:'会员模型目录暂不可用，请稍后刷新，或选择自己的模型。',
  NATIVE_PI_START_FAILED:'Sage Pi 未能启动，请确认本机磁盘空间及 Agent Link 安装，再重试。',
  VOICE_UNAVAILABLE:'本机听写未取得结果，请检查输入设备和已安装的 Windows 语音语言。',
  DEVICE_SCOPE_DENIED:'关联手机没有此工作区的执行权限。', PREFLIGHT_CHANGED:'工作区已变化，请重新核对后创建。',
  MEMBER_ACCOUNT_CHANGED:'会员账号已切换，请刷新。', MEMBER_ACCOUNT_UNAVAILABLE:'暂时无法读取会员权益。',
  BOT_COORDINATOR_UNSUPPORTED:'请选择 Codex 工作区作为 Bot 主控。', INVALID_SCHEDULE:'请检查定时任务的重复方式和时间。',
  MATERIAL_TOO_LARGE:'请选择 20 MiB 以内的非空文件。', ACCESS_POLICY_REQUIRES_IDLE:'此会话由终端占用，请在终端释放会话后再更改权限。',
  MODEL_OVERRIDE_REQUIRES_IDLE:'请先结束当前运行，再更改模型。', WORKBENCH_POLICY_UNAVAILABLE:'执行端无法落实所选权限，请更新连接端。',
  MODEL_REF_UNKNOWN:'模型目录已更新，请重新选择。', MODEL_EFFORT_UNSUPPORTED:'当前模型不支持这个推理强度。',
  NATIVE_INPUT_EXPIRED:'这项请求已经结束，请查看最新状态。', NATIVE_TARGET_CHANGED:'当前轮次已结束或切换，请核对最新状态。',
  LINK_COMPONENT_MISSING:'未找到 Agent Link 桌面组件，请检查本机 Windows 安装。',
  LINK_OPEN_FAILED:'无法打开 Agent Link，请从 Windows 开始菜单启动。',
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
