import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { isRecord } from './protocol.js';
import type { MemberEnrollment } from './member-enrollment.js';

const memberRoute = '/api/daily/v1/member/link/v2/cloud-model/completions';

// Loopback-only port for the managed Pi's OpenAI SDK. Only this broker
// holds a member bearer. The worker receives a separate local credential.
export function hostedPiModel(member: MemberEnrollment, key: string) {
  const expected = Buffer.from(`Bearer ${key}`);
  return createServer(async (request, response) => {
    const supplied = Buffer.from(request.headers.authorization ?? '');
    const error = (status: number, code: string) => {
      response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(JSON.stringify({ error: { code, message: `CLOUD_MODEL_CODE:${code}` } }));
    };
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      return error(404, 'NOT_FOUND');
    }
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
      if (!identity) return error(403, 'MEMBER_LOGIN_REQUIRED');
      const upstream = await fetch(`${identity.origin}${memberRoute}`, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(120000),
        headers: { authorization: `Bearer ${identity.bearer}`, 'content-type': 'application/json' },
        body: JSON.stringify({ requestId: randomUUID(), payload }),
      });
      const result: unknown = await upstream.json();
      if (!upstream.ok) {
        // The SDK retries selected HTTP statuses. An uncertain paid call
        // must be reconciled by the membership ledger before it can run again.
        const code = isRecord(result) && typeof result.code === 'string' ? result.code : 'MODEL_REQUEST_FAILED';
        return error(422, code);
      }
      if (member.current()?.instanceId !== identity.instanceId || !isRecord(result) ||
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
      else response.end();
    }
  });
}
