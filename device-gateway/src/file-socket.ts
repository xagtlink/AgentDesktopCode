import { createCipheriv, createDecipheriv, createPublicKey, diffieHellman,
  generateKeyPairSync, hkdfSync, sign, X509Certificate } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import { Agent, type Server } from 'node:https';
import { FileSession, type Dispatch } from './file-session.js';

export const FILE_PROTOCOL = 'xagt-file-1';
const PATH = '/personal/v1/file-stream';
const options = { maxPayload: 65568, perMessageDeflate: false, handshakeTimeout: 10000 };
const context = Buffer.from(FILE_PROTOCOL);
const prefix = Buffer.from('302a300506032b656e032100', 'hex');

/** The relay only sees the bounded routing header. Authenticate both ephemeral
 * keys with the paired TLS identity. Per-direction keys and non-recycled
 * (stream, sequence) pairs separate GCM nonces, including cancellation. */
function acceptKey(raw: Buffer, cert: Buffer, key: string | Buffer) {
  if (raw.length !== 32) throw Error();
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  const server = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const transcript = Buffer.concat([context, raw, server]);
  const signature = sign('sha256', transcript, key);
  const secret = diffieHellman({ privateKey, publicKey: createPublicKey({
    key: Buffer.concat([prefix, raw]), format: 'der', type: 'spki',
  }) });
  const keys = Buffer.from(hkdfSync('sha256', secret, transcript, context, 64));
  const len = Buffer.alloc(2);
  len.writeUInt16BE(cert.length);
  return {
    hello: Buffer.concat([server, len, cert, signature]),
    open(packet: Buffer) {
      if (packet.length < 32 || packet.readUInt16BE(2) !== 0) throw Error();
      const cipher = createDecipheriv('aes-256-gcm', keys.subarray(0, 32), packet.subarray(4, 16));
      cipher.setAAD(packet.subarray(0, 16));
      cipher.setAuthTag(packet.subarray(-16));
      return Buffer.concat([cipher.update(packet.subarray(16, -16)), cipher.final()]);
    },
    seal(header: Buffer, data: Buffer) {
      const cipher = createCipheriv('aes-256-gcm', keys.subarray(32), header.subarray(4));
      cipher.setAAD(header);
      return Buffer.concat([header, cipher.update(data), cipher.final(), cipher.getAuthTag()]);
    },
  };
}

export function installFiles(server: Server, tls: { key: string | Buffer; cert: string | Buffer },
    dispatch: (ip: string) => Dispatch) {
  const cert = new X509Certificate(tls.cert).raw;
  const pool = new WebSocketServer({ noServer: true, ...options });
  server.on('upgrade', (req, socket, head) => {
    if (req.url !== PATH || req.method !== 'GET' || req.headers.origin !== undefined ||
        req.headers['sec-websocket-protocol'] !== FILE_PROTOCOL || pool.clients.size >= 32) {
      socket.destroy();
      return;
    }
    pool.handleUpgrade(req, socket, head, ws => {
      let keys: ReturnType<typeof acceptKey> | undefined;
      const session = new FileSession(dispatch(req.socket.remoteAddress ?? ''), (h, b) => {
        if (!keys || ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > 5 * 1024 * 1024) throw Error();
        ws.send(keys.seal(h, b));
      }, () => ws.terminate());
      const timeout = setTimeout(() => ws.terminate(), 15000);
      ws.on('error', () => ws.terminate());
      ws.on('close', () => { clearTimeout(timeout); session.stop(); });
      ws.on('message', (data, binary) => {
        try {
          if (!binary || !Buffer.isBuffer(data)) throw Error();
          if (!keys) {
            keys = acceptKey(data, cert, tls.key);
            ws.send(keys.hello);
            clearTimeout(timeout);
            session.start();
          } else session.receive(data, keys.open(data));
        } catch { ws.terminate(); }
      });
    });
  });
  // Upgraded sockets otherwise keep https.Server.close() pending.
  const close = server.close.bind(server);
  server.close = callback => {
    for (const ws of pool.clients) ws.terminate();
    pool.close();
    return close(callback);
  };
}

/** Fixed loopback and fixed relay addresses only. Never route file sockets
 * through the HTTP proxy or accept a URL supplied by a control frame. */
export function bridgeFiles(node: string, ticket: string, origin: {hostname: string; port: number},
    pem: string, pin: string, done: () => void) {
  const local = new WebSocket(`wss://${origin.hostname}:${origin.port}${PATH}`, FILE_PROTOCOL, {
    ...options, agent: new Agent({ ca: pem, maxCachedSessions: 0,
      checkServerIdentity: (_, cert) => cert.fingerprint256.replaceAll(':', '').toLowerCase() === pin
        ? undefined : Error('TLS_TRUST_FAILED'),
    }),
  });
  const remote = new WebSocket(node, FILE_PROTOCOL, options);
  let closed = false;
  const stop = () => {
    if (closed) return;
    closed = true;
    local.terminate();
    remote.terminate();
    done();
  };
  for (const [source, dest] of [[local, remote], [remote, local]]) {
    source.on('error', stop);
    source.once('close', stop);
    source.on('message', (bytes, binary) => {
      if (!binary || dest.readyState !== WebSocket.OPEN || dest.bufferedAmount > 5 * 1024 * 1024) return stop();
      dest.send(bytes, {binary: true}, err => { if (err) stop(); });
    });
    source.once('open', () => {
      if (source.protocol !== FILE_PROTOCOL) return stop();
      if (dest.readyState === WebSocket.OPEN) remote.send(JSON.stringify({type: 'AUTH', ticket}));
    });
  }
  return stop;
}
