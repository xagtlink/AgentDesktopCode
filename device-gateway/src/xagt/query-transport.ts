import { createHash, randomUUID } from 'node:crypto';
import { Agent, request } from 'node:https';
import type { TLSSocket } from 'node:tls';
import type { MemberCluster } from '../member-cluster.js';
import { fail, isRecord, GatewayError } from '../protocol.js';
import { webSocketFactory, type RelaySocket, type RelaySocketFactory } from '../relay-connector.js';
import { decode, encode, validateFrame } from '../relay-protocol.js';
import { xfail, XagtError } from './common.js';

type Json = Record<string, unknown>;
const endpoint = (body: Json) =>
  body.protocol === 'link-files/1' ? '/personal/v1/link-files' : '/personal/v1/link-query';
const operation = (body: Json) => (body.protocol === 'link-files/1' ? 'pac.write' : 'pac.read');
const digest = (value: Buffer) => createHash('sha256').update(value).digest('hex');
const MAX = 512 * 1024;
class ConnectionLost extends Error {}
function response(status: unknown, value: unknown): Json {
  if (status === 200 && isRecord(value)) return value;
  if (status === 401 || status === 403) xfail('SCOPE_DENIED');
  if (status === 404) xfail('UNSUPPORTED', '目标 Link 需要更新。');
  if (status === 503 && isRecord(value) && value.code === 'CONNECTION_UNAVAILABLE') throw new ConnectionLost();
  xfail('SOURCE_UNAVAILABLE', '目标 Link 无法完成读取。', true);
}

// No headers or body leave before the leaf matches, including on pooled sockets.
function direct(agent: Agent, origin: string, pin: string, ticket: string, body: Json): Promise<Json> {
  return new Promise((resolve, reject) => {
    const url = new URL(origin);
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash
    )
      throw new ConnectionLost();
    const data = Buffer.from(JSON.stringify(body));
    const req = request(new URL(endpoint(body), url), {
      agent,
      method: 'POST',
      rejectUnauthorized: false,
      headers: {
        Authorization: 'Bearer ' + ticket,
        'Content-Type': 'application/json',
        'Content-Length': data.length,
      },
    });
    const timer = setTimeout(() => req.destroy(new ConnectionLost()), 1100);
    req.on('close', () => clearTimeout(timer));
    req.on('error', (e) => reject(e instanceof XagtError ? e : new ConnectionLost()));
    req.on('socket', (socket) => {
      const tls = socket as TLSSocket;
      const send = () => {
        let raw;
        try {
          raw = tls.getPeerCertificate()?.raw;
        } catch {
          /* reject */
        }
        if (!raw || digest(raw) !== pin) {
          reject(new XagtError('PEER_TLS_MISMATCH', '目标电脑证书不符。', false));
          req.destroy();
          return;
        }
        clearTimeout(timer);
        req.setTimeout(12500, () => req.destroy(new ConnectionLost()));
        req.end(data);
      };
      if (req.reusedSocket) send();
      else tls.once('secureConnect', send);
    });
    req.on('response', (res) => {
      let size = 0;
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => {
        if ((size += chunk.length) > MAX) res.destroy();
        else chunks.push(chunk);
      });
      res.on('error', () => reject(new ConnectionLost()));
      res.on('aborted', () => reject(new ConnectionLost()));
      res.on('end', () => {
        try {
          resolve(response(res.statusCode, JSON.parse(Buffer.concat(chunks).toString())));
        } catch (e) {
          reject(e);
        }
      });
    });
  });
}

class Lane {
  private sequence = 0;
  private idle?: NodeJS.Timeout;
  busy = false;
  constructor(
    readonly ws: RelaySocket,
    private readonly remove: () => void,
  ) {}
  close() {
    clearTimeout(this.idle);
    this.ws.close();
    this.remove();
  }
  send(f: Json) {
    this.ws.send(encode(f));
  }
  async receive() {
    for (;;) {
      const raw = await this.ws.next();
      if (!raw) throw new ConnectionLost();
      const f = validateFrame(decode(raw));
      if (f.type === 'PING') {
        this.send({ type: 'PONG', pingId: f.pingId });
        continue;
      }
      if (f.type === 'ERROR' || f.type === 'CLOSE') throw new ConnectionLost();
      return f;
    }
  }
  async read(route: Json, body: Json, ticket?: string, assignmentId?: string): Promise<Json> {
    this.busy = true;
    clearTimeout(this.idle);
    const timer = setTimeout(() => this.close(), 14000);
    try {
      if (ticket) {
        this.send({ type: 'AUTH', ticket });
        const frame = await this.receive();
        if (frame.type !== 'AUTH_OK' || frame.assignmentId !== assignmentId) throw new ConnectionLost();
      }
      const key = randomUUID(),
        streamId = String(++this.sequence);
      const bytes = Buffer.from(
        JSON.stringify({
          schemaVersion: 'pac-relay/1',
          method: 'POST',
          path: endpoint(body),
          key,
          bearer: route.ticket,
          body,
          ...(isRecord(route.target)
            ? {
                certificateSha256: route.target.certificateSha256,
                personalHostId: route.target.personalHostId,
                storeId: route.target.storeId,
              }
            : {}),
        }),
      );
      this.send({
        type: 'OPEN',
        streamId,
        serviceId: route.serviceId,
        operation: operation(body),
        requestKey: key,
        declaredTotalLength: String(bytes.length),
        bodyDigest: digest(bytes),
      });
      this.send({ type: 'WINDOW', streamId, allowedReceiveBytes: '65536' });
      let sent = 0,
        out = 0,
        received = 0,
        seq = 0;
      const chunks: Buffer[] = [];
      for (;;) {
        const f = await this.receive();
        if (String(f.streamId) !== streamId) throw new ConnectionLost();
        switch (f.type) {
          case 'WINDOW': {
            let n = Number(f.allowedReceiveBytes);
            while (n > 0 && sent < bytes.length) {
              const part = bytes.subarray(sent, sent + Math.min(n, 16384));
              this.send({
                type: 'DATA',
                streamId,
                direction: 'PHONE_TO_PC',
                sequence: String(++out),
                offset: String(sent),
                bodyLength: String(part.length),
                bytes: part.toString('base64'),
              });
              sent += part.length;
              n -= part.length;
            }
            break;
          }
          case 'DATA': {
            const chunk = f._body;
            if (
              !chunk ||
              f.direction !== 'PC_TO_PHONE' ||
              Number(f.offset) !== received ||
              Number(f.sequence) !== ++seq ||
              (received += chunk.length) > MAX * 2
            )
              throw new ConnectionLost();
            chunks.push(chunk);
            this.send({ type: 'ACK', streamId, sequence: f.sequence, receiveStatus: 'RECEIVED' });
            this.send({ type: 'WINDOW', streamId, allowedReceiveBytes: String(chunk.length) });
            break;
          }
          case 'ACK':
          case 'RESULT':
            break;
          case 'END': {
            if (f.requestKey !== key || sent !== bytes.length) throw new ConnectionLost();
            const wire = JSON.parse(Buffer.concat(chunks).toString());
            if (wire.schemaVersion !== 'pac-relay/1' || typeof wire.bodyBase64 !== 'string')
              throw new ConnectionLost();
            const reply = response(wire.status, JSON.parse(Buffer.from(wire.bodyBase64, 'base64').toString()));
            this.busy = false;
            this.idle = setTimeout(() => this.close(), 30000);
            this.idle.unref();
            return reply;
          }
          default:
            throw new ConnectionLost();
        }
      }
    } catch (e) {
      this.close();
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }
}

export class QueryTransport {
  private readonly agent = new Agent({ keepAlive: true, maxCachedSessions: 0, timeout: 30000, maxFreeSockets: 2 });
  private readonly lanes = new Map<string, Lane>();
  private readonly preferred = new Map<string, string>();
  private readonly relayUntil = new Map<string, number>();
  constructor(
    private readonly cluster: MemberCluster,
    private readonly socket: RelaySocketFactory = webSocketFactory,
  ) {}
  clear() {
    this.agent.destroy();
    for (const lane of this.lanes.values()) lane.close();
    this.preferred.clear();
    this.relayUntil.clear();
  }
  async call(instanceId: string, body: Json): Promise<Json> {
    const identity = this.cluster.delegationIdentity();
    const check = () => {
      if (this.cluster.delegationIdentity() !== identity) fail('MEMBER_SESSION_CHANGED', 403);
    };
    const args = { instanceId, digest: digest(Buffer.from(JSON.stringify(body))) };
    let route = await this.cluster.queryRequest('route', args);
    check();
    const pin = isRecord(route.target) ? route.target.certificateSha256 : undefined;
    if (
      typeof pin !== 'string' ||
      !/^[a-f0-9]{64}$/.test(pin) ||
      typeof route.ticket !== 'string' ||
      route.instanceId !== instanceId
    )
      xfail('SOURCE_UNAVAILABLE');
    const origins = Array.isArray(route.origins)
      ? route.origins.filter((o): o is string => typeof o === 'string').slice(0, 8)
      : [];
    const file = operation(body) === 'pac.write';
    // A lost HTTP response can consume the one-use proof. Keep the content and
    // transfer id fixed, but obtain a fresh proof before switching routes.
    const renew = async () => {
      check();
      route = await this.cluster.queryRequest('route', args);
      check();
      if (
        route.instanceId !== instanceId ||
        typeof route.ticket !== 'string' ||
        !isRecord(route.target) ||
        route.target.certificateSha256 !== pin
      )
        xfail('PEER_TLS_MISMATCH');
    };
    const prior = this.preferred.get(instanceId);
    if (
      file &&
      (this.relayUntil.get(instanceId) ?? 0) > Date.now() &&
      Array.isArray(route.routes) &&
      route.routes.length
    )
      origins.length = 0;
    if (prior && origins.includes(prior)) origins.unshift(...origins.splice(origins.indexOf(prior), 1));
    for (const origin of origins) {
      check();
      try {
        const reply = await direct(this.agent, origin, pin, String(route.ticket), body);
        check();
        this.preferred.set(instanceId, origin);
        return { ...reply, route: 'direct' };
      } catch (e) {
        if (!(e instanceof ConnectionLost)) throw e;
        if (file) await renew();
      }
    }
    const routes = Array.isArray(route.routes) ? route.routes.filter(isRecord) : [];
    if (!routes.length) xfail('SOURCE_OFFLINE', '直连不可达，目标电脑没有就绪的 Relay 线路。', true);
    const candidates = routes.slice(0, 4);
    while (candidates.length) {
      const { assignmentId, nodeId } = candidates.shift()!;
      check();
      if (typeof assignmentId !== 'string') continue;
      const key = [identity, instanceId, assignmentId, pin, operation(body)].join('/');
      const lane = this.lanes.get(key);
      let channel = lane && !lane.busy ? lane : undefined;
      let ticket;
      if (!channel) {
        const issued = await this.cluster
          .queryRequest('ticket', {
            assignmentId,
            role: 'client',
            operations: [operation(body)],
            idempotencyKey: randomUUID(),
          })
          .catch((error) => {
            if (
              error instanceof GatewayError &&
              ['RELAY_AGENT_OFFLINE', 'RELAY_NODE_UNAVAILABLE'].includes(error.code)
            )
              return undefined;
            throw error;
          });
        if (!issued) continue;
        const url = new URL(String(issued.endpoint));
        if (
          !['https:', 'wss:'].includes(url.protocol) ||
          url.username ||
          url.password ||
          typeof issued.ticket !== 'string'
        )
          xfail('SOURCE_UNAVAILABLE');
        ticket = issued.ticket;
        const ws = await this.socket('wss://' + url.host + '/relay/v1/sessions').catch(() => undefined);
        if (!ws) continue;
        channel = new Lane(ws, () => {
          if (this.lanes.get(key) === channel) this.lanes.delete(key);
        });
        if (!lane) this.lanes.set(key, channel);
      }
      check();
      try {
        const reply = await channel.read(route, body, ticket, assignmentId);
        check();
        if (file && origins.length) this.relayUntil.set(instanceId, Date.now() + 30000);
        return { ...reply, route: 'relay', nodeId };
      } catch (e) {
        if (!(e instanceof ConnectionLost)) throw e;
        // An idle lane may have expired. Retry it once with a new session and
        // fresh proof, after trying other ready nodes.
        if (lane && channel === lane) candidates.push({ assignmentId, nodeId });
        if (candidates.length === 0) break;
        await renew();
      }
    }
    this.relayUntil.delete(instanceId);
    xfail('SOURCE_OFFLINE', '直连和 Relay 均不可达。', true);
  }
}
