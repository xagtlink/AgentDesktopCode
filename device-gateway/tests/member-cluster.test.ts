import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { MemberCluster } from '../src/member-cluster';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

it('publishes stable agent identities and reads the member directory', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'member-cluster-')); dirs.push(dir);
  const file = join(dir, 'connector.env');
  writeFileSync(file, [
    'PAC_RELAY_MEMBER_ORIGIN=https://member.example',
    'PAC_RELAY_AGENT_ACCESS_TOKEN=token', 'PAC_RELAY_AGENT_INSTANCE_ID=instance',
    'PAC_RELAY_MEMBER_ID=member', 'PAC_RELAY_WORKSPACE_ID=workspace',
  ].join('\n'), { mode: 0o600 });
  const requests: { url: string; method?: string; body?: string }[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    requests.push({ url: String(input), method: init?.method, body: init?.body as string | undefined });
    return Response.json({ schemaVersion: 'member-cluster/1', computers: [] });
  };
  const cluster = new MemberCluster(file, async () => ({ targets: [
    { sourceKind: 'NATIVE', engineId: 'codex', profileId: 'profile-a', backendId: 'store', projectId: 'project' },
    { sourceKind: 'NATIVE', engineId: 'codex', profileId: 'profile-a', backendId: 'store', projectId: 'other' },
    { sourceKind: 'NATIVE', engineId: 'codex', profileId: 'profile-a', backendId: 'other-store', projectId: 'other' },
  ] }), () => '测试机', fetcher);
  await cluster.sync();
  const body = JSON.parse(requests[0]!.body!);
  expect(requests[0]).toMatchObject({ url: 'https://member.example/api/daily/v1/member/link/v2/cluster/self', method: 'PUT' });
  expect(body).toMatchObject({ displayName: '测试机' });
  expect(body).not.toHaveProperty('instanceId');
  expect(body.agents).toHaveLength(2);
  expect(body.agents[0]).toMatchObject({ reportedName: 'codex', engineId: 'codex' });
  expect(body.agents[0].agentId).toMatch(/^agt-[a-f0-9]{32}$/);
  expect(body.agents.find((agent: { targets: unknown[] }) => agent.targets.length === 2)).toBeTruthy();
  await expect(cluster.directory()).resolves.toMatchObject({ schemaVersion: 'member-cluster/1' });
  expect(requests[1]).toMatchObject({ url: 'https://member.example/api/daily/v1/member/link/v2/cluster', method: 'GET' });
});

it('keeps all GUI workspaces in their profile, even above the per-agent target limit', async () => {
  const targets = Array.from({ length: 37 }, (_, i) => ({
    sourceKind: 'NATIVE', engineId: 'codex', profileId: 'one', backendId: 'store-' + i, projectId: 'p',
  }));
  targets.push({ ...targets[0]! }, { ...targets[0]!, profileId: 'two' });
  const snapshots: { agentId: string; targets: { backendId: string }[] }[][] = [];
  const cluster = new MemberCluster(
    () => ({ origin: 'https://member.example', instanceId: 'gui', memberId: 'm', workspaceId: 'w', bearer: 'test' }),
    async () => ({ targets }), () => 'Desktop', async (_, init) => {
      snapshots.push(JSON.parse(String(init?.body)).agents);
      return Response.json({});
    }, undefined, 'profile');
  await cluster.sync();
  targets.reverse();
  await cluster.sync();
  const first = snapshots[0]!;
  expect(first.map(a => a.targets.length)).toEqual([32, 5, 1]);
  expect(new Set(first.flatMap(a => a.targets.map(t => t.backendId))).size).toBe(37);
  for (const agent of first) expect(snapshots[1]).toContainEqual(agent);
});
