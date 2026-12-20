import { isRecord } from '../protocol.js';
import { xfail, type Envelope } from './common.js';
import type { ReaderGrant } from './reader-access.js';

export const CORE = ['xagt_list_targets', 'xagt_list_sessions', 'xagt_get_activity'];
const history = ['xagt_read_history', 'xagt_search_history'];
const files = ['xagt_list_materials', 'xagt_read_material'];
export interface Selection {
  mode: 'selected';
  version: 1;
  tools: string[];
  includeActivityText: boolean;
  peerExport?: true;
  peerImport?: true;
}

// Selected access is local, a single exported session, or one immutable import.
export function selection(raw: unknown, g: ReaderGrant): Selection {
  if (
    !isRecord(raw) ||
    raw.version !== 1 ||
    raw.mode !== 'selected' ||
    Object.keys(raw).some(
      (k) => !['mode', 'version', 'tools', 'includeActivityText', 'peerExport', 'peerImport'].includes(k),
    ) ||
    typeof raw.includeActivityText !== 'boolean' ||
    !Array.isArray(raw.tools)
  )
    xfail('INVALID_REQUEST');
  const remote = raw.peerImport === true;
  if (
    (raw.peerImport !== undefined && !remote) ||
    (raw.peerExport !== undefined && raw.peerExport !== true) ||
    (remote && raw.peerExport) ||
    ((remote || raw.peerExport) && raw.includeActivityText)
  )
    xfail('INVALID_REQUEST');
  const tools: string[] = raw.tools;
  const allowed = [...CORE, ...history, ...files];
  if (
    new Set(tools).size !== tools.length ||
    !CORE.every((k) => tools.includes(k)) ||
    tools.some((k) => !allowed.includes(k)) ||
    (remote
      ? g.materials.length !== 0 ||
        g.peers.length !== 1 ||
        !/^xgps-[a-f0-9-]{36}$/.test(g.peers[0]!) ||
        tools.includes(files[0]!) !== tools.includes(files[1]!)
      : g.peers.length !== 0 || files.some((k) => tools.includes(k) !== Boolean(g.materials.length))) ||
    g.backends.length !== (remote ? 0 : 1) ||
    g.vendorSessions.length + g.tasks.length !== (remote ? 0 : 1) ||
    g.allVendorSessions ||
    g.projects.length ||
    g.actions.length ||
    g.clusterInstances.length ||
    [
      ...g.backends,
      ...g.tasks,
      ...g.materials,
      ...g.vendorSessions.flatMap((v) => [v.engine, v.sessionId]),
    ].some((s) => s.includes('*') || !s.trim())
  )
    xfail('INVALID_REQUEST');
  return {
    version: 1,
    mode: 'selected',
    tools: [...tools],
    ...(remote ? { peerImport: true } : raw.peerExport ? { peerExport: true } : {}),
    includeActivityText: raw.includeActivityText,
  };
}

export function redact(e: Envelope, tool: string, policy: Selection): Envelope {
  const deviceName = policy.peerImport ? 'Remote Link' : 'Local Link';
  const d = e.data;
  const data: Record<string, unknown> = {};
  switch (tool) {
    case 'xagt_list_targets':
      data.targets = (d.targets as Record<string, unknown>[]).map(({ targetRef, online }) => ({
        targetRef,
        online,
        authorized: true,
        deviceName,
      }));
      break;
    case 'xagt_list_sessions':
      data.sessions = (d.sessions as Record<string, unknown>[]).map(
        ({ sessionRef, kind, engine, state, at }) => ({
          sessionRef,
          kind,
          engine,
          state,
          at,
          title: 'Selected session',
        }),
      );
      break;
    case 'xagt_get_activity':
      data.state = d.state;
      if (d.stateSource === 'TURN_EVENT' && typeof d.stateAt === 'string') {
        data.stateAt = d.stateAt;
        data.stateSource = d.stateSource;
      }
      if (policy.peerImport) {
        if (typeof d.lastSequence === 'number') data.lastSequence = d.lastSequence;
        if (typeof d.waitingCount === 'number') data.waitingCount = d.waitingCount;
      }
      data.incremental = d.incremental;
      if (Array.isArray(d.waitingFor)) data.waitingCount = d.waitingFor.length;
      if (typeof d.messageCount === 'number') data.lastSequence = d.messageCount;
      if (isRecord(d.lastMessage)) {
        const { role, messageRef, text, truncated } = d.lastMessage;
        data.lastMessage = policy.includeActivityText
          ? { role, messageRef, text, truncated }
          : { role, messageRef };
      }
      if (policy.includeActivityText) {
        data.goal = d.goal;
        data.outputPreview = d.outputPreview;
      }
      break;
    default:
      Object.assign(data, d);
  }
  return { ...e, data, source: { ...e.source, deviceName, agentName: 'XAGT' } };
}
