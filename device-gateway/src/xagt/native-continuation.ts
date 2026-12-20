import type { LocalResult, LocalTaskAccess } from '../local-tasks.js';
import { fail, id, isRecord } from '../protocol.js';

export type NativePort = Pick<LocalTaskAccess, 'nativeCall'>;
export type NativeSession = {
  backendStoreId: string;
  taskId: string;
  projectId: string;
  engineId: string;
  nativeSessionId: string;
  generation: string;
  cwd?: string;
};

export function readReply(result: LocalResult) {
  if (result.status >= 200 && result.status < 300 && isRecord(result.body)) return result.body;
  const code = isRecord(result.body) ? result.body.code : undefined;
  fail(typeof code === 'string' && /^[A-Z][A-Z_0-9]{0,100}$/.test(code) ? code : 'LOCAL_SOURCE_UNAVAILABLE',
    result.status >= 400 ? result.status : 502);
}

export async function nativeFacts(port: NativePort, backendStoreId: string, taskId: string, expectedEngine?: string) {
  id(backendStoreId);
  id(taskId);
  const facts = readReply(await port.nativeCall(backendStoreId, 'GET', `/tasks/${taskId}`, null));
  if (facts.taskId !== taskId || facts.storeId !== backendStoreId || typeof facts.projectId !== 'string'
      || (expectedEngine ? facts.engineId !== expectedEngine
        : !['codex', 'codex-desktop', 'claude', 'claude-desktop'].includes(String(facts.engineId)))
      || typeof facts.generation !== 'string' || typeof facts.nativeSessionId !== 'string' || !facts.nativeSessionId) {
    fail('NATIVE_TARGET_CHANGED', 409);
  }
  return { facts, target: {
    backendStoreId, taskId, projectId: facts.projectId, engineId: String(facts.engineId),
    generation: facts.generation, nativeSessionId: facts.nativeSessionId,
    ...(typeof facts.cwd === 'string' ? { cwd: facts.cwd } : {}),
  } satisfies NativeSession };
}

export async function nativeReceipt(port: NativePort, target: NativeSession, key: string) {
  id(key);
  const result = await port.nativeCall(target.backendStoreId, 'GET',
    `/tasks/${target.taskId}/interaction-requests/${key}`, null);
  if (result.status === 404) return undefined;
  const receipt = readReply(result);
  checkReceipt(receipt, target, key);
  return receipt;
}

function checkReceipt(receipt: Record<string, unknown>, target: NativeSession, key: string) {
  if (receipt.requestKey !== key || receipt.taskId !== target.taskId || receipt.operation !== 'NATIVE_FOLLOW_UP') {
    fail('LOCAL_REPLY_INVALID', 502);
  }
}

export async function continueNative(port: NativePort, target: NativeSession, key: string, content: string,
  authorize: () => void, beforeSubmit: () => void = () => {}) {
  const { facts, target: current } = await nativeFacts(port, target.backendStoreId, target.taskId, target.engineId);
  if (current.nativeSessionId !== target.nativeSessionId || current.generation !== target.generation
      || current.projectId !== target.projectId || current.engineId !== target.engineId || current.cwd !== target.cwd) {
    fail('NATIVE_TARGET_CHANGED', 409);
  }
  if (facts.quiescent !== true || !isRecord(facts.capabilities) || facts.capabilities.followUp !== true) {
    fail('TASK_BUSY', 409);
  }
  const body = { requestKey: key, kind: 'NATIVE_FOLLOW_UP', content, nativeSessionId: target.nativeSessionId,
    generation: target.generation, targetCommandId: facts.currentCommandId, requireRoundReceipt: true,
    ...(typeof facts.nativeTurnId === 'string' ? { nativeTurnId: facts.nativeTurnId } : {}) };
  const result = await port.nativeCall(target.backendStoreId, 'POST', `/tasks/${target.taskId}/messages`, body, key,
    undefined, () => {
      authorize();
      beforeSubmit();
      return Date.now() + 15_000;
    });
  const receipt = readReply(result);
  checkReceipt(receipt, target, key);
  return receipt;
}
