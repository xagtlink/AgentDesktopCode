import { expect, it } from 'vitest';
import { requiresCommercialAccess } from '../src/commercial.js';

it.each(['claude', 'claude-desktop', 'grok'])('routes %s compact only as a scoped local CLI action', engine => {
  const path = '/personal/v1/local-tasks/backend-1/history/sessions/session_2/commands';
  const body = { intent: 'COMPACT', engine, projectId: 'project', requestKey: 'compact-1' };
  const request = { method: 'POST', path, body };
  expect(requiresCommercialAccess(request, true)).toBe(false);
  expect(requiresCommercialAccess({ method: 'POST', path, rawBody: Buffer.from(JSON.stringify(body)) }, true)).toBe(false);
  expect(requiresCommercialAccess(request, false)).toBe(true);
  expect(requiresCommercialAccess({ ...request, body: { ...body, intent: 'OTHER' } }, true)).toBe(true);
});
