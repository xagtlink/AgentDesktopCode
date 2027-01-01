import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { MemberCluster } from '../member-cluster.js';
import { isRecord } from '../protocol.js';
import { errorBody, xfail } from './common.js';
import { issueRef, resolveRef, openCursor, sealCursor, bindingKey } from './refs.js';
import type { ReaderGrant } from './reader-access.js';
import { XagtReadService, type XagtReadDeps } from './read-service.js';
import { QueryPage } from './query-page.js';
import { QueryTransport } from './query-transport.js';
import { families, queryTools, type Family, type QueryTool, type Json } from './query-tools.js';
import { installation, updatePort } from './query-install.js';
import { LinkFiles } from './link-files.js';
import { isFileTool } from './link-file-tools.js';
import { allowedPath, defaultInbox } from './link-file-io.js';

interface Settings {
  inbox?: string;
  filesGrant?: { owner: string; revision: string };
  enabled: boolean;
  disabled: string[];
  status: Record<string, { client?: string; connectedAt?: string; queriedAt?: string }>;
}

function parse(body: Json) {
  if (typeof body.tool !== 'string' || !Object.hasOwn(queryTools, body.tool)) xfail('INVALID_REQUEST');
  const tool = body.tool as QueryTool;
  const result = z.object(queryTools[tool][1]).strict().safeParse(body.args);
  if (!result.success) xfail('INVALID_REQUEST');
  return { tool, args: result.data as Json };
}
const refs = ['computerRef', 'agentRef', 'sessionRef', 'targetRef', 'materialRef', 'handoffRef'] as const;
const rows = (v: unknown): Json[] => (Array.isArray(v) ? v.filter(isRecord) : []);
const kindOf = (field: string) =>
  field === 'sessionRef'
    ? 'session'
    : field === 'materialRef'
      ? 'material'
      : field === 'targetRef'
        ? 'target'
        : 'state';
function scopedReader(id: string): ReaderGrant {
  return {
    readerId: id,
    name: 'Link',
    tokenHash: '',
    state: 'ACTIVE',
    grantRevision: 1,
    createdAt: '',
    expiresAt: '',
    backends: ['*'],
    projects: [],
    tasks: [],
    vendorSessions: [],
    allVendorSessions: true,
    peers: [],
    materials: [],
    clusterInstances: [],
    actions: [],
  };
}

export class LinkQuery {
  private readonly page: QueryPage;
  private readonly transport: QueryTransport;
  private readonly reads: XagtReadService;
  private readonly files: LinkFiles;
  private active = 0;
  private generation = 0;
  constructor(
    private readonly deps: XagtReadDeps,
    private readonly cluster: MemberCluster,
    private readonly directory: string,
    private readonly port: number,
    transport?: QueryTransport,
  ) {
    this.reads = new XagtReadService(deps);
    this.transport = transport ?? new QueryTransport(cluster);
    this.page = new QueryPage(deps);
    this.files = new LinkFiles(
      deps.store,
      cluster,
      this.transport,
      directory,
      () => this.fileConfig().inbox ?? defaultInbox,
      async (item, reader, check) => {
        if (item.materialRef) return this.reads.transferMaterial(scopedReader(reader), item.materialRef);
        const b = resolveRef(deps.store, item.fileRef, 'state');
        if (
          b.kind !== 'attachment' ||
          b.owner !== reader ||
          !isRecord(b.b) ||
          b.b.o !== 'l' ||
          b.b.k !== 'v' ||
          typeof b.sha256 !== 'string' ||
          !/^[0-9a-f]{64}$/.test(b.sha256)
        )
          xfail('NOT_FOUND');
        return deps.source.sessionAttachment(b.b, Number(b.ordinal), b.sha256, check);
      },
    );
    updatePort(directory, port);
  }
  private config(): Settings {
    const cfg = this.deps.store.get<Settings>('link-query', 'preferences') ?? {
      enabled: true,
      disabled: [],
      status: {},
    };
    try {
      return {
        ...cfg,
        status:
          this.deps.store.get<Settings['status']>('link-query-status', this.cluster.delegationIdentity()) ?? {},
      };
    } catch {
      return { ...cfg, status: {} };
    }
  }
  private fileConfig() {
    const cfg = this.guard();
    if (cfg.filesGrant?.owner !== this.cluster.delegationIdentity())
      xfail('SCOPE_DENIED', '请在两台电脑的 Link 设置中开启同账号文件收发。');
    return cfg;
  }
  private token(agent: Family, files = false) {
    const purpose = files ? 'link-files:' + this.fileConfig().filesGrant!.revision + ':' : 'query:';
    return createHmac('sha256', this.deps.cursorSecret)
      .update(purpose + this.cluster.delegationIdentity() + ':' + agent)
      .digest('hex');
  }
  settings(change?: Json) {
    const cfg = this.config();
    if (change) {
      if (change.install === true) {
        const allowed = cfg.filesGrant?.owner === this.cluster.delegationIdentity();
        return installation(
          this.directory,
          this.port,
          (agent) => this.token(agent),
          undefined,
          allowed ? (agent) => this.token(agent, true) : undefined,
        );
      }
      if (typeof change.filesEnabled === 'boolean') {
        if (change.filesEnabled)
          cfg.filesGrant = { owner: this.cluster.delegationIdentity(), revision: randomUUID() };
        else delete cfg.filesGrant;
      } else if (typeof change.inbox === 'string' && change.inbox.length <= 4096) {
        cfg.inbox = change.inbox ? allowedPath(change.inbox, this.directory) : defaultInbox;
      } else if (typeof change.enabled !== 'boolean') xfail('INVALID_REQUEST');
      else if (change.agent === undefined) cfg.enabled = change.enabled;
      else {
        const agent = change.agent as Family;
        if (!families.includes(agent)) xfail('INVALID_REQUEST');
        cfg.disabled = cfg.disabled.filter((a) => a !== agent);
        if (!change.enabled) cfg.disabled.push(agent);
      }
      this.generation++;
      this.files.clear();
      this.page.clear();
      this.transport.clear();
      this.deps.store.put('link-query', 'preferences', { ...cfg, status: {} });
    }
    const { filesGrant, ...info } = cfg;
    let filesEnabled = false;
    try {
      filesEnabled = filesGrant?.owner === this.cluster.delegationIdentity();
    } catch {
      /* signed out */
    }
    return { ...info, filesEnabled, inbox: cfg.inbox ?? defaultInbox };
  }
  private guard(family?: Family) {
    const cfg = this.config();
    if (!cfg.enabled || (family && cfg.disabled.includes(family))) xfail('SCOPE_DENIED', 'Link 跨机查询已关闭。');
    return cfg;
  }
  private observe(family: Family, info: Json) {
    const cfg = this.guard(family);
    cfg.status[family] = { ...cfg.status[family], ...info };
    this.deps.store.put('link-query-status', this.cluster.delegationIdentity(), cfg.status);
  }
  private async bounded(work: () => Promise<Json>) {
    if (this.active >= 4) xfail('BUSY', undefined, true);
    const gen = this.generation,
      owner = this.cluster.delegationIdentity();
    this.active++;
    try {
      const value = await work();
      if (gen !== this.generation || owner !== this.cluster.delegationIdentity()) xfail('GRANT_EXPIRED');
      return value;
    } finally {
      this.active--;
    }
  }
  async rpc(token: string | undefined, body: Json, incoming = false, files = false) {
    try {
      const reply = await this.bounded(async () => {
        if (incoming) {
          if (files) {
            this.fileConfig();
            if (body.protocol !== 'link-files/1') xfail('VERSION_UNSUPPORTED');
          } else {
            this.guard();
            if (body.protocol !== undefined) xfail('INVALID_REQUEST');
          }
          const generation = this.generation,
            owner = this.cluster.delegationIdentity();
          if (!token?.startsWith('link-query-')) xfail('ACCESS_UNAUTHORIZED');
          const proof = await this.cluster.queryRequest('proof', {
            ticket: token,
            digest: createHash('sha256').update(JSON.stringify(body)).digest('hex'),
          });
          if (!proof.caller || proof.instanceId !== this.cluster.queryInstance()) xfail('SCOPE_DENIED');
          this.guard();
          if (generation !== this.generation || owner !== this.cluster.delegationIdentity())
            xfail('GRANT_EXPIRED');
          if (files) return { ok: true, result: await this.files.peer(body, String(proof.caller)) };
          return this.execute(body, String(proof.caller));
        }
        const family = body.family as Family;
        if (
          !families.includes(family) ||
          !token ||
          !/^[a-f0-9]{64}$/.test(token) ||
          !timingSafeEqual(Buffer.from(token), Buffer.from(this.token(family, isFileTool(body.tool))))
        )
          xfail('ACCESS_UNAUTHORIZED');
        this.guard(family);
        if (body.initialized === true) {
          const client = String(body.client ?? '')
            .replace(/[^a-zA-Z0-9 ._-]/g, '')
            .slice(0, 64);
          if (client) this.observe(family, { client, connectedAt: new Date().toISOString() });
          return {};
        }
        const identity = this.cluster.delegationIdentity();
        const value = isFileTool(body.tool)
          ? { ok: true, result: await this.files.run(body.tool, body.args, family) }
          : await this.dispatch(body);
        if (value.ok === true && identity === this.cluster.delegationIdentity())
          this.observe(family, { queriedAt: new Date().toISOString() });
        return value;
      });
      return reply;
    } catch (error) {
      return { ok: false, error: errorBody(error) };
    }
  }
  handoffStatus(engine: string): Json {
    const cfg = this.config();
    const family = families.find(f => engine === f || engine === f + '-desktop');
    try {
      const enabled = cfg.enabled && !!family && !cfg.disabled.includes(family);
      const files = cfg.filesGrant?.owner === this.cluster.delegationIdentity();
      const usage = family && cfg.status[family];
      return { enabled, detected: !!(usage?.connectedAt || usage?.queriedAt), files };
    } catch { return { enabled:false }; }
  }

  // Portable locator, not a bearer credential. The source keeps the binding.
  // Resolution still goes through the normal authenticated Link query path.
  handoffOrigin(connection: string, store: string, engine: string, session: string): string {
    this.guard();
    const ref = issueRef(this.deps.store, 'state', {
      kind: 'phone-origin', owner: this.cluster.delegationIdentity(),
      source: { v:1, o:'l', k:'v', c:connection, b:store, e:engine, s:session },
    });
    return 'xho.' + Buffer.from(this.cluster.queryInstance()).toString('base64url') + '.' + ref;
  }

  private async dispatch(body: Json): Promise<Json> {
    const owner = this.cluster.delegationIdentity(),
      self = this.cluster.queryInstance();
    const { tool, args } = parse(body);
    const ref = (field: string, instance: unknown, value: unknown) =>
      issueRef(this.deps.store, 'state', { owner, field, instance, value });
    if (tool === 'xagt_list_cluster') {
      const list = rows((await this.cluster.directory()).computers);
      if (!list.some((c) => c.instanceId === self)) xfail('SCOPE_DENIED');
      return {
        ok: true,
        result: {
          observedAt: new Date().toISOString(),
          data: {
            computers: list.map((pc) => ({
              computerRef: ref('computerRef', pc.instanceId, {}),
              name: pc.displayName,
              local: pc.instanceId === self,
              status: pc.status,
              lastSeenAt: pc.lastSeenAt,
              agents: rows(pc.agents).map((a) => ({
                name: a.displayName,
                engine: a.engineId,
                status: a.status,
                history: 'UNVERIFIED',
                agentRef: ref('agentRef', pc.instanceId, {
                  engine: a.engineId,
                  backends: [...new Set(rows(a.targets).map((t) => t.backendId))],
                }),
              })),
            })),
          },
        },
      };
    }
    const fields = refs.filter((k) => args[k] !== undefined);
    if (fields.length !== (tool === 'xagt_list_targets' ? 0 : 1)) xfail('INVALID_REQUEST', '请指定一个查询范围。');
    let instance = self;
    const field = fields[0];
    const locator = tool === 'xagt_resolve_origin' && typeof args.handoffRef === 'string'
      ? /^xho\.([a-zA-Z0-9_-]{1,300})\.(xst-[a-f0-9]{40})$/.exec(args.handoffRef) : null;
    if (locator) {
      instance = Buffer.from(locator[1]!, 'base64url').toString();
      if (!/^[A-Za-z0-9._-]{1,200}$/.test(instance)) xfail('INVALID_REQUEST');
      args.handoffRef = locator[2];
      body = {};
    } else if (field) {
      const binding = resolveRef(this.deps.store, args[field], 'state');
      if (binding.owner !== owner || binding.field !== field || typeof binding.instance !== 'string')
        xfail('SCOPE_DENIED');
      instance = binding.instance;
      if (field === 'agentRef' || field === 'computerRef') {
        delete args[field];
        body = { scope: binding.value };
      } else {
        args[field] = binding.value;
        body = {};
      }
    } else body = {};
    const request = { ...body, tool, args };
    const local = instance === self;
    if (local) await this.cluster.authorizeInteraction(self);
    const reply: Json = local ? await this.execute(request, self) : await this.transport.call(instance, request);
    if (!isRecord(reply.result)) return reply;
    function wrap(item: unknown) {
      if (Array.isArray(item)) {
        item.forEach(wrap);
        return;
      }
      if (!isRecord(item)) return;
      for (const [k, v] of Object.entries(item)) {
        if (typeof v === 'string' && (refs.includes(k as (typeof refs)[number]) || k === 'fileRef'))
          item[k] = k === 'handoffRef' && v.startsWith('xho.') ? v : ref(k, instance, v);
        else if (typeof v === 'object') wrap(v);
      }
    }
    wrap(reply.result.data);
    reply.result.source = {
      computerRef: ref('computerRef', instance, {}),
      route: local ? 'local' : reply.route,
      nodeId: reply.nodeId,
    };
    return reply;
  }

  // A verified peer can only read this installation. Never forward a peer request.
  private async execute(body: Json, caller: string): Promise<Json> {
    const { tool, args } = parse({
      ...body,
      args:
        isRecord(body.args) && toolNeedsComputer(body.tool) ? { ...body.args, computerRef: 'local' } : body.args,
    });
    delete args.computerRef;
    const owner = this.cluster.delegationIdentity();
    const reader = scopedReader(bindingKey({ owner, caller }));
    const scope: Json = isRecord(body.scope) ? body.scope : {};
    if ('single' in scope) xfail('INVALID_REQUEST');
    for (const field of ['targetRef', 'sessionRef', 'materialRef'] as const) {
      if (args[field] === undefined) continue;
      const binding = resolveRef(this.deps.store, args[field], kindOf(field));
      if (binding.o !== 'l' || binding.reader !== undefined) xfail('SCOPE_DENIED');
      if (field === 'sessionRef') scope.single = binding;
    }
    let result: Json;
    if (tool === 'xagt_list_cluster') xfail('SCOPE_DENIED');
    else if (
      tool === 'xagt_list_directory' ||
      tool === 'xagt_search_files' ||
      tool === 'xagt_search_history' ||
      (tool === 'xagt_list_sessions' && !args.targetRef)
    ) {
      result = await this.page.run(reader, tool, args, scope);
    } else if (tool === 'xagt_list_materials' && isRecord(scope.single) && scope.single.k === 'v') {
      result = await this.materials(reader, args, scope.single);
    } else if (tool === 'xagt_list_materials') {
      const { kind, messageRef, ...input } = args;
      const page = await this.reads.call(reader, tool, input);
      const materials = rows(page.data.materials)
        .map((item) => {
          const image = String(item.mediaType).startsWith('image/');
          return { ...item, kind: item.source === 'artifact' ? 'output' : image ? 'image' : 'attachment' };
        })
        .filter((item) => !kind || kind === item.kind);
      // A managed file without a message binding must not be attributed to a turn.
      result = {
        ...page,
        data: { materials: messageRef ? [] : materials },
        ...(messageRef
          ? {
              coverage: { level: 'PARTIAL', limitations: ['MESSAGE_BINDINGS_UNAVAILABLE'] },
              nextCursor: undefined,
            }
          : {}),
      };
    } else if (tool === 'xagt_list_handoff_origins' || tool === 'xagt_resolve_origin') {
      result = await this.origins(reader, tool, args, scope.single);
    } else {
      result = { ...(await this.reads.call(reader, tool, args)) };
    }
    return { ok: true, result };
  }

  private async materials(reader: ReaderGrant, args: Json, b: Json) {
    const { cursor, limit = 20, ...filter } = args;
    const q = bindingKey(filter);
    const offset = cursor
      ? Number(openCursor(this.deps.cursorSecret, String(cursor), reader, 'materials', q).off)
      : 0;
    const page = await this.deps.source.sessionMaterials(
      String(b.c),
      String(b.b),
      String(b.s),
      String(b.e),
      offset,
      Date.now() + 5000,
    );
    const materials: Json[] = [];
    let next = page.next;
    for (const [i, item] of page.items.entries()) {
      if (
        (args.kind && item.kind !== args.kind) ||
        (args.messageRef && item.messageRef !== args.messageRef) ||
        (args.prefix && !String(item.name).toLowerCase().includes(String(args.prefix).toLowerCase()))
      )
        continue;
      if (materials.length === limit) {
        next = offset + i;
        break;
      }
      materials.push({
        ...item,
        fileRef: issueRef(this.deps.store, 'state', {
          kind: 'attachment',
          b,
          owner: reader.readerId,
          ordinal: offset + i,
          sha256: item.sha256,
        }),
        readable: false,
      });
    }
    return {
      data: { materials },
      observedAt: new Date().toISOString(),
      coverage: { level: next ? 'PARTIAL' : 'FULL' },
      nextCursor: next
        ? sealCursor(this.deps.cursorSecret, {
            v: 1,
            kind: 'materials',
            rid: reader.readerId,
            rev: 1,
            for: q,
            off: next,
          })
        : undefined,
    };
  }

  private async origins(reader: ReaderGrant, tool: QueryTool, args: Json, single: unknown) {
    if (tool === 'xagt_resolve_origin') {
      const b = resolveRef(this.deps.store, args.handoffRef, 'state');
      const owned = b.kind === 'phone-origin' ? b.owner === this.cluster.delegationIdentity()
        : b.kind === 'origin' && b.owner === reader.readerId;
      if (!owned || !isRecord(b.source)) xfail('SCOPE_DENIED');
      return {
        data: {
          engine: b.source.e,
          sessionRef: issueRef(this.deps.store, 'session', b.source),
          history: 'UNVERIFIED',
        },
      };
    }
    if (!isRecord(single)) xfail('INVALID_REQUEST');
    const origins: Json[] = [];
    if (single.k === 't') {
      const facts = await this.deps.source.facts(
        String(single.c),
        String(single.t),
        String(single.b),
        Date.now() + 5000,
      );
      const linked = typeof facts.instruction === 'string' && facts.instruction.startsWith('交接资料已随附。请从 conversation.md')
        ? /\nLink origin: (xho\.[a-zA-Z0-9_-]{1,300}\.xst-[a-f0-9]{40})\n/.exec(facts.instruction.split('\n\n请只处理本轮用户要求')[0]!) : null;
      if (linked) origins.push({handoffRef:linked[1]});
      const a = facts.adoption;
      if (isRecord(a) && typeof a.from === 'string' && typeof a.sessionId === 'string') {
        const source = { v: 1, o: 'l', c: single.c, b: single.b, k: 'v', e: a.from, s: a.sessionId };
        origins.push({
          engine: a.from,
          handoffRef: issueRef(this.deps.store, 'state', { kind: 'origin', owner: reader.readerId, source }),
        });
      }
    }
    return { data: { origins }, coverage: { level: 'PARTIAL', limitations: ['RECORDED_ORIGINS_ONLY'] } };
  }
}

function toolNeedsComputer(tool: unknown) {
  return tool === 'xagt_list_directory' || tool === 'xagt_search_files';
}
