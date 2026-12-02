import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type RequestListener } from 'node:http';
import { fail, isRecord } from './protocol.js';
import type { CloudMemberIdentity, MemberEnrollment } from './member-enrollment.js';

const memberRoute = '/api/daily/v1/member/link/v2/cloud-model/completions';

// Loopback-only port for the managed Pi's OpenAI SDK. Only this broker
// holds a member bearer. The worker receives a separate local credential.
export function hostedPiModel(member: MemberEnrollment, key: string) {
  return createServer(modelHandler(member, () => key, memberRoute));
}

// A local worker's credential authorizes model calls for one enrollment only.
// Logout, account change or device revocation cannot transfer its spending authority.
export function localPiModel(member: MemberEnrollment, seed: string) {
  const route = '/api/daily/v1/member/link/v2/local-model';
  const key = (id: CloudMemberIdentity) => createHmac('sha256', seed)
    .update(JSON.stringify(['local-pi', id.origin, id.memberId, id.workspaceId, id.instanceId])).digest('hex');
  return {
    handle: modelHandler(member, key, route + '/completions'),
    async catalog() {
      await member.refresh();
      const id = member.current();
      if (!id) return { signedIn: false };
      const res = await fetch(id.origin + route, { headers: { authorization: 'Bearer ' + id.bearer },
        redirect: 'error', signal: AbortSignal.timeout(8000) }).catch(()=>fail('MEMBER_MODEL_UNAVAILABLE',503));
      if (res.status === 404) fail('MEMBER_MODEL_UNAVAILABLE', 503);
      const doc: unknown = await res.json();
      if (!res.ok || !isRecord(doc)) {
        const reason = isRecord(doc) && ['MODEL_CONSENT_REQUIRED','MODEL_ENTITLEMENT_REQUIRED'].includes(String(doc.code))
          ? String(doc.code) : 'MEMBER_MODEL_UNAVAILABLE';
        return fail(reason, 403);
      }
      const current = member.current();
      if (!current || key(current) !== key(id) || doc.memberId !== id.memberId) fail('MEMBER_ACCOUNT_CHANGED', 409);
      if (!Array.isArray(doc.models) || !doc.models.length || doc.models.length > 256 ||
          !doc.models.every(m => typeof m === 'string' && m.length > 0 && m.length <= 256)) fail('MEMBER_MODEL_UNAVAILABLE', 503);
      return {signedIn: true, memberId:id.memberId, models:doc.models as string[], key:key(id)};
    },
  };
}

function modelHandler(member: MemberEnrollment, key: (id: CloudMemberIdentity) => string, route: string): RequestListener {
  return async (request, response) => {
    const supplied = Buffer.from(request.headers.authorization ?? '');
    const error = (status: number, code: string) => {
      response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(JSON.stringify({ error: { code, message: `CLOUD_MODEL_CODE:${code}` } }));
    };
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      return error(404, 'NOT_FOUND');
    }
    if (!member.current()) {
      try { await member.refresh(); } catch { return error(403, 'MEMBER_LOGIN_REQUIRED'); }
    }
    const bound = member.current();
    if (!bound) return error(403, 'MEMBER_LOGIN_REQUIRED');
    const expected = Buffer.from(`Bearer ${key(bound)}`);
    if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) {
      return error(401, 'UNAUTHORIZED');
    }
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 2 * 1024 * 1024) return error(413, 'BODY_TOO_LARGE');
        chunks.push(chunk);
      }
      const payload: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!isRecord(payload)) return error(400, 'INVALID_REQUEST');
      await member.refresh();
      const identity = member.current();
      if (!identity || identity.instanceId !== bound.instanceId || identity.memberId !== bound.memberId ||
          identity.workspaceId !== bound.workspaceId || identity.origin !== bound.origin) return error(403, 'MEMBER_ACCOUNT_CHANGED');
      const stream = payload.stream === true && route.endsWith('/local-model/completions');
      const suppliedId = request.headers['idempotency-key'];
      const operation = typeof suppliedId === 'string' && suppliedId.length > 0 && suppliedId.length <= 256
        ? createHash('sha256').update(identity.instanceId + '\n' + suppliedId).digest('hex') : undefined;
      if (!operation && Number(request.headers['x-stainless-retry-count']) > 0)
        return error(422, 'MODEL_CALL_UNCONFIRMED');
      const upstream = await fetch(`${identity.origin}${route}`, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(120000),
        headers: { authorization: `Bearer ${identity.bearer}`, 'content-type': 'application/json',
          accept: stream ? 'text/event-stream' : 'application/json' },
        body: JSON.stringify({ requestId: operation ?? randomUUID(), payload }),
      });
      if (stream && upstream.ok && upstream.headers.get('content-type')?.startsWith('text/event-stream') && upstream.body) {
        // Keep reading after an SDK disconnect so Daily can collect usage and settle.
        // Recheck the enrollment before each delivery, including the very first byte.
        for await (const bytes of upstream.body) {
          if (response.destroyed || response.writableEnded) continue;
          const active = member.current();
          if (!active || active.instanceId !== identity.instanceId || active.memberId !== identity.memberId ||
              active.workspaceId !== identity.workspaceId || active.origin !== identity.origin) {
            if (!response.headersSent) error(422, 'MEMBER_ACCOUNT_CHANGED');
            else response.destroy();
            continue;
          }
          if (!response.headersSent) response.writeHead(200, { 'content-type':'text/event-stream', 'cache-control':'no-store' });
          if (!response.write(bytes)) await new Promise<void>(resolve => {
            const resume = () => { response.off('drain',resume); response.off('close',resume); resolve(); };
            response.once('drain',resume); response.once('close',resume);
          });
        }
        if (!response.headersSent && !response.destroyed) return error(422, 'MODEL_CALL_UNCONFIRMED');
        response.end();
        return;
      }
      const result: unknown = await upstream.json();
      if (!upstream.ok) {
        // The SDK retries selected HTTP statuses. An uncertain paid call
        // must be reconciled by the membership ledger before it can run again.
        const code = isRecord(result) && typeof result.code === 'string' ? result.code : 'MODEL_REQUEST_FAILED';
        return error(422, code);
      }
      const current = member.current();
      if (!current || current.instanceId !== identity.instanceId || current.memberId !== identity.memberId ||
          current.workspaceId !== identity.workspaceId || current.origin !== identity.origin || !isRecord(result) ||
          typeof result.id !== 'string' || !Array.isArray(result.choices)) {
        return error(422, 'MODEL_CALL_UNCONFIRMED');
      }
      if (payload.stream !== true) {
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        response.end(JSON.stringify(result));
        return;
      }
      const content = result.choices.flatMap(choice => {
        if (!isRecord(choice) || !isRecord(choice.message)) return [];
        const { message, index, finish_reason } = choice;
        const { role, content, reasoning_content, reasoning, tool_calls } = message;
        const calls = Array.isArray(tool_calls) ? tool_calls.map((call, index) => ({ ...call, index })) : undefined;
        return [{ index, delta: { role, content, reasoning_content, reasoning, tool_calls: calls },
          finish_reason: null }, { index, delta: {}, finish_reason }];
      });
      if (content.length === 0) return error(422, 'MODEL_CALL_UNCONFIRMED');
      const base = { id: result.id, object: 'chat.completion.chunk', model: result.model, created: result.created };
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      for (const choice of content) response.write(`data: ${JSON.stringify({ ...base, choices: [choice] })}\n\n`);
      response.end(`data: ${JSON.stringify({ ...base, choices: [], usage: result.usage })}\n\ndata: [DONE]\n\n`);
    } catch {
      if (!response.headersSent) error(422, 'MODEL_CALL_UNCONFIRMED');
      else response.destroy();
    }
  };
}
