import { linkHost } from './link-host.js';
import { taskFileBinding } from './sage-link-files.js';
/**
 * Standalone entry: `node dist/device-gateway.mjs`.
 *
 * Bootstrap order (fail-fast with CONFIG_* codes on bad env):
 *   data dir → store key (env or generated store.key 0600) → GatewayStore →
 *   Devices (ensureHost inside the constructor; keyCheckOk verifies the seal
 *   key against the persisted host record) → fixed upstream connections
 *   (WORKER_LOCAL_* must be loopback or boot fails LOCAL_ORIGIN_INVALID) →
 *   LocalTransport → LocalTaskAccess → ACS client + ClientAccessService →
 *   PersonalInbox (+ACS source reader) → GatewayContext → TLS material →
 *   phone HTTPS listener + owner loopback HTTP listener → inbox scanner
 *   (Java scheduleWithFixedDelay(5,15,SECONDS)) → SIGTERM/SIGINT graceful
 *   close → store.close() checkpoint.
 *
 * Environment (documented names only — values live in env.properties):
 *   DEVICE_GATEWAY_DATA_DIR            data dir (default ./.device-gateway)
 *   DEVICE_GATEWAY_BIND                REQUIRED phone listener bind (no wildcard default)
 *   DEVICE_GATEWAY_PORT                REQUIRED phone port [1,65535]
 *   DEVICE_GATEWAY_OWNER_TOKEN         REQUIRED gateway owner bearer
 *   DEVICE_GATEWAY_ACS_OWNER_TOKEN     optional distinct ACS upstream bearer (defaults to owner bearer)
 *   DEVICE_GATEWAY_ACS_HANDOFF_BRIDGE  use the Windows LAN Java handoff coordinator (set by Windows Host)
 *   DEVICE_GATEWAY_OWNER_CLIENT_TOKEN  REQUIRED owner X-Client-Session check
 *   DEVICE_GATEWAY_OWNER_BIND          owner listener bind (default 127.0.0.1, loopback only)
 *   DEVICE_GATEWAY_OWNER_PORT          REQUIRED owner listener port [1,65535]
 *   DEVICE_GATEWAY_ACS_URL             optional fixed loopback ACS origin (enables ctx.acs+clientAccess)
 *   DEVICE_GATEWAY_ACS_STORE_ID        ACS store id (default = host storeId; ACS_STORE_ID fallback)
 *   DEVICE_GATEWAY_ORIGIN              public https origin for invitations
 *   DEVICE_GATEWAY_STORE_KEY           32-byte envelope key (base64|hex); else store.key
 *   DEVICE_GATEWAY_PREVIOUS_STORE_KEY  rotation key
 *   WORKER_LOCAL_URL|_TOKEN|_CONNECTION_ID  all-or-none loopback worker-local source
 *   WORKER_LOCAL_EXTRA             optional JSON array (≤8) of additional
 *                                  {url,token,connectionId} loopback worker-local
 *                                  sources — one per extra engine host
 *   PERSONAL_ENV_URL|PERSONAL_ENV_TOKEN     secondary 'env' connection row
 *   DEVICE_GATEWAY_TLS_DIR|TLS_CN|TLS_DAYS|TLS_EXTRA_NAMES  provisioning knobs
 *   DEVICE_GATEWAY_TLS_KEY|TLS_CERT|TLS_CA  inline PEM (or file paths)
 *   DEVICE_GATEWAY_DISPLAY_NAME|DEVICE_GATEWAY_VERSION   log metadata
 *   DEVICE_GATEWAY_ADVERTISE_IP   IPv4 the mDNS A record announces
 *                                  (multi-homed hosts; default = first LAN iface)
 *   DEVICE_GATEWAY_MAX_RAW_BODY        listener drain cap bytes (default 16MiB)
 *   DEVICE_GATEWAY_PAIRING_AUTO_APPROVE  LAN discovery ⇒ instant approval
 *                                  (default on; '0' requires an owner
 *                                  decision). Invite-secret pairing always
 *                                  approves — the QR is the approval.
 *   DEVICE_GATEWAY_HOOKS_PORT        optional loopback agent-hook surface
 *   DEVICE_GATEWAY_HOOKS_TOKEN       local hook bearer (else generated
 *                                  {dataDir}/hooks.token, mode 0600)
 */
import { randomBytes, randomUUID, createHmac } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, hostname, networkInterfaces } from 'node:os';
import { isIP, type Socket } from 'node:net';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BotTasks } from './xagt/bot-tasks.js';
import type { GatewayContext, GatewayConfig, JsonObject } from './context.js';
import { createGatewayListener, createHooksListener, createOwnerListener, createRelayListener } from './http.js';
import { certificateInfo, fingerprintOfCertPem, provisionTlsMaterial, type TlsMaterial } from './tls.js';
import { startMdns } from './mdns.js';
import { tailscaleNames } from './tailscale.js';
import { fail, GatewayError, id, phonePrincipal, resourceKey, text } from './protocol.js';
import type { Device, InboxItem, Resource } from './protocol.js';
import { GatewayStore } from './store.js';
import { Devices } from './devices.js';
import { GatewayApprovals } from './approvals.js';
import { GatewayUsage } from './usage.js';
import { LocalTaskAccess } from './local-tasks.js';
import { hostedPiModel, localPiModel } from './hosted-pi-model.js';
import { hostedPiFiles } from './hosted-pi-files.js';
import { clearCloudOwnerGrant, WindowsCloudLaunch } from './windows-cloud-launch.js';
import { LocalSchedules } from './local-schedules.js';
import { CloudAcs } from './cloud-acs.js';
import { MemberEnrollment, adoptLegacyConnectorSession } from './member-enrollment.js';
import { DeviceKeys, FileDeviceKeyStore } from './device-keys.js';
import { MemberRelay } from './member-relay.js';
import { UpdatePreparation } from './update-preparation.js';
import { ITEM_KIND, PersonalInbox, type InboxSourceReader } from './inbox.js';
import {
  desktopNoticeEnvironment,
  noticeCredentialProvider,
  NOTICE_PUBLISHABLE,
  NOTICE_RESOLVED,
  NOTICE_UNAUTHORIZED,
  noticeSettingsFromEnv,
  NtfyNoticePublisher,
  PairedApnsPublisher,
  PersonalNotices,
  subscriptionAuth,
  TEST_ITEM_PREFIX,
  type NoticeProbe,
} from './notices.js';
import { LocalTransport, type ConnectionRowLite } from './local-transport.js';
import { createAcsClient } from './acs.js';
import { createClientAccess } from './client-access.js';
import { createInboxSourceReader } from './inbox-source.js';
import { bindingFor } from './bindings.js';
import { acsHandoff } from './phone-api.js';
import { AgentSessionAccess, type AgentUpstream } from './agent-sessions.js';
import { ChildMessagesAccess } from './child-messages.js';
import { SessionSync } from './session-sync.js';
import { WorkHandoffAccess } from './work-handoffs.js';
import { CliSupervisor } from './cli-supervisor.js';
import { CommercialAccess } from './commercial.js';
import { ReaderAccess } from './xagt/reader-access.js';
import { PeerStore } from './xagt/peer-reader.js';
import { MaterialStore } from './xagt/materials.js';
import { SourceReader } from './xagt/source-reader.js';
import { LinkQuery } from './xagt/link-query.js';
import { XagtReadService } from './xagt/read-service.js';
import { XagtInteractService } from './xagt/interact.js';
import { OfflineOrigin } from './xagt/offline-origin.js';
import { Workgroups } from './xagt/workgroup.js';
import { OfflineTargetService } from './xagt/offline-target.js';
import { OriginGrants } from './xagt/origin-grants.js';
import { HandoffMcp } from './xagt/handoff-mcp.js';
import { ControlMcp } from './xagt/control.js';
import { createXagtHandlers } from './xagt/rpc.js';
import { MemberCluster } from './member-cluster.js';

// ---------------------------------------------------------------------------
// Env parsing helpers — fail fast with CONFIG_* codes.
// ---------------------------------------------------------------------------

const configError = (code: string, detail: string): never => {
  const error = new Error(detail) as Error & { code?: string };
  error.code = code;
  throw error;
};

const env = (name: string): string | undefined => {
  const value = process.env[name];
  return value !== undefined && value.trim() !== '' ? value.trim() : undefined;
};

const requiredEnv = (name: string): string =>
  env(name) ?? configError('CONFIG_MISSING', `required environment variable ${name} is not set`);

const requiredPort = (name: string): number => {
  const value = requiredEnv(name);
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65_535) {
    configError('CONFIG_INVALID', `${name} must be an integer in [1,65535]`);
  }
  return n;
};

const intEnv = (name: string, fallback: number, min: number, max: number): number => {
  const value = env(name);
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    configError('CONFIG_INVALID', `${name} must be an integer in [${min},${max}]`);
  }
  return n;
};

/** 32-byte key from base64 or hex. */
const parseStoreKey = (value: string, name: string): Uint8Array => {
  let bytes: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(value)) bytes = Buffer.from(value, 'hex');
  else {
    try {
      bytes = Buffer.from(value, 'base64');
    } catch {
      configError('CONFIG_INVALID', `${name} must be 32 bytes as base64 or hex`);
      return undefined as never;
    }
  }
  if (bytes.length !== 32) configError('CONFIG_INVALID', `${name} must decode to exactly 32 bytes`);
  return new Uint8Array(bytes);
};

/** Load or generate the 32-byte envelope key; persisted at {dataDir}/store.key. */
const storeKey = (dataDir: string): Uint8Array => {
  const fromEnv = env('DEVICE_GATEWAY_STORE_KEY');
  if (fromEnv !== undefined) return parseStoreKey(fromEnv, 'DEVICE_GATEWAY_STORE_KEY');
  const keyPath = join(dataDir, 'store.key');
  mkdirSync(dataDir, { recursive: true });
  if (existsSync(keyPath)) {
    const value = readFileSync(keyPath, 'utf8').trim();
    return parseStoreKey(value, `${keyPath} contents`);
  }
  const generated = randomBytes(32);
  writeFileSync(keyPath, generated.toString('base64'), { mode: 0o600 });
  try { chmodSync(keyPath, 0o600); } catch { /* advisory on Windows */ }
  return new Uint8Array(generated);
};

/** Local hook bearer: env override, else generated/persisted at {dataDir}/hooks.token. */
const hooksToken = (dataDir: string): string => {
  const fromEnv = env('DEVICE_GATEWAY_HOOKS_TOKEN');
  if (fromEnv !== undefined) return fromEnv;
  const tokenPath = join(dataDir, 'hooks.token');
  if (existsSync(tokenPath)) return readFileSync(tokenPath, 'utf8').trim();
  mkdirSync(dataDir, { recursive: true });
  const generated = randomBytes(32).toString('base64url');
  writeFileSync(tokenPath, generated, { mode: 0o600 });
  try { chmodSync(tokenPath, 0o600); } catch { /* advisory on Windows */ }
  return generated;
};

/** PEM supplied either as literal content or as a file path. */
const pemFromEnv = (name: string): string | undefined => {
  const value = env(name);
  if (value === undefined) return undefined;
  if (value.includes('-----BEGIN')) return value;
  if (!existsSync(value)) configError('CONFIG_INVALID', `${name} is neither PEM content nor an existing file path`);
  return readFileSync(value, 'utf8');
};

/** Loopback-only upstream check — Java's fixed loopback upstream rule. */
const requireLoopbackHttp = (rawUrl: string, name: string): URL => {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    configError('LOCAL_ORIGIN_INVALID', `${name} is not a valid URL`);
    return undefined as never;
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const loopback = host === 'localhost' || host === '::1' || (isIP(host) === 4 && host.startsWith('127.'));
  if (url.protocol !== 'http:' || !loopback || url.username !== '' || url.password !== ''
    || url.search !== '' || url.hash !== '' || (url.pathname !== '' && url.pathname !== '/')) {
    configError('LOCAL_ORIGIN_INVALID', `${name} must be a plain http://loopback[:port] origin`);
  }
  return url;
};

/** Public commercial issuer only; credentials and provider endpoints are never inferred. */
export const checkedDailyOrigin = (raw: string | undefined): string | undefined => {
  if (raw === undefined) return undefined;
  let url: URL;
  try { url = new URL(raw); }
  catch { return configError('DAILY_ORIGIN_INVALID', 'DEVICE_GATEWAY_DAILY_ORIGIN must be a public issuer origin'); }
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/'
      || !(url.protocol === 'https:' || url.protocol === 'http:' && ['127.0.0.1','localhost','[::1]'].includes(url.hostname))) {
    return configError('DAILY_ORIGIN_INVALID', 'DEVICE_GATEWAY_DAILY_ORIGIN must be a plain HTTPS origin (HTTP is loopback-only)');
  }
  return url.origin;
};

/** The phone /screen routes proxy raw bytes to this upstream — restrict it to
 *  loopback so a bad env can never turn the device listener into an open
 *  outbound relay. */
export const checkedLoopbackOrigin = (raw: string | undefined, envName: string): string | undefined => {
  if (raw === undefined) return undefined;
  let url: URL;
  try { url = new URL(raw); }
  catch { return configError('LOOPBACK_ORIGIN_INVALID', envName + ' must be a loopback http origin'); }
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/'
      || url.protocol !== 'http:' || !['127.0.0.1','localhost','[::1]'].includes(url.hostname)) {
    return configError('LOOPBACK_ORIGIN_INVALID', envName + ' must be a plain loopback http origin');
  }
  return url.origin;
};

// ---------------------------------------------------------------------------
// Config assembly.
// ---------------------------------------------------------------------------

export interface GatewayBootstrapOptions {
  dataDir: string;
  /** Required explicit phone bind — Java PersonalAccessServer takes an explicit InetSocketAddress. */
  bind: string;
  /** Required phone port [1,65535]. */
  port: number;
  /** Required owner bearer — also sent to the ACS upstream. */
  ownerToken: string;
  /** Required owner client-session token (registry-token analogue). */
  ownerClientToken: string;
  /** Owner listener bind — must be loopback. */
  ownerBind: string;
  /** Required owner listener port [1,65535]. */
  ownerPort: number;
  /** Optional connector-only HTTPS ingress; always bound to 127.0.0.1. */
  relayPort?: number;
  /** Optional loopback agent-hook surface (approvals). */
  hooksPort?: number;
  /** Local hook bearer — env override or generated {dataDir}/hooks.token. */
  hooksToken?: string;
  storeKey: Uint8Array;
  previousStoreKey?: Uint8Array;
  acsStoreId?: string;
  /** Fixed loopback ACS origin; undefined → ctx.acs/clientAccess unwired. */
  acsUrl?: string;
  acsOwnerToken?: string;
  acsHandoffBridge?: boolean;
  origin?: string;
  workerLocal?: { url: string; token: string; connectionId: string };
  /** Additional loopback worker-local sources (e.g. per-engine companion hosts). */
  extraWorkerLocals?: { url: string; token: string; connectionId: string }[];
  /**
   * OC-G free path: scan whitelisted local CLIs (pi/codex/claude), spawn one
   * cli-bridge host.mjs per detected engine on loopback, and register each as
   * a worker-local connection — the same source kind WORKER_LOCAL_* produces.
   */
  cliBridge?: {
    bridgePath: string;
    projectDir: string;
    stateDir: string;
    projectId?: string;
    model?: string;
    engines?: string[];
  };
  personalEnv?: { url: string; token: string };
  tls: TlsMaterial;
  displayName?: string;
  version?: string;
  maxRawBody?: number;
  dailyOrigin?: string;
  dailyCA?: string;
  allowUnlicensedDevelopment?: boolean;
  localCliOnly?: boolean;
  pairingAutoApprove?: boolean;
  /** Loopback screen-service origin the phone /screen routes proxy to. */
  screenUrl?: string;
  /** Extra dialable origins (e.g. Tailscale) phones may probe after origin. */
  alternateOrigins?: string[];
}

/** Routable LAN IPv4s become dial candidates: multicast may be filtered
 *  between a wired Mac and a wireless phone while plain TCP still works.
 *  169.254 link-local and 198.18/15 (proxy TUN fake-ip) are never dialable. */
const lanIPv4Addresses = (): string[] => {
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const iface of list ?? []) {
      if (iface.family === 'IPv4' && !iface.internal
          && !iface.address.startsWith('169.254.') && !/^198\.1[89]\./.test(iface.address)
          && !out.includes(iface.address)) {
        out.push(iface.address);
      }
    }
  }
  return out;
};

/** The dial candidate set, best-first: the Bonjour name survives DHCP
 *  renumbering, LAN IPv4s cover the same-subnet case, tailnet names cover
 *  off-LAN. Recomputed at boot and periodically — tailnet join/leave and
 *  lease changes are runtime facts, not boot constants. */
const alternateOriginList = (port: number): string[] => [
  `https://${hostname()}:${port}`,
  ...lanIPv4Addresses().map((ip) => `https://${ip}:${port}`),
  ...tailscaleNames().map((name) => `https://${name}:${port}`),
];

export const readEnvConfig = (): GatewayBootstrapOptions => {
  const dataDir = resolve(env('DEVICE_GATEWAY_DATA_DIR') ?? './.device-gateway');
  const port = requiredPort('DEVICE_GATEWAY_PORT');
  const bind = requiredEnv('DEVICE_GATEWAY_BIND');
  if (isIP(bind) === 0 && bind !== 'localhost') {
    configError('CONFIG_INVALID', 'DEVICE_GATEWAY_BIND must be an IP literal or localhost');
  }
  const ownerPort = requiredPort('DEVICE_GATEWAY_OWNER_PORT');
  const relayPort = env('DEVICE_GATEWAY_RELAY_PORT') === undefined
    ? undefined : requiredPort('DEVICE_GATEWAY_RELAY_PORT');
  if (relayPort === port || relayPort === ownerPort) {
    configError('CONFIG_INVALID', 'DEVICE_GATEWAY_RELAY_PORT must use its own port');
  }
  const hooksPort = env('DEVICE_GATEWAY_HOOKS_PORT') === undefined
    ? undefined : requiredPort('DEVICE_GATEWAY_HOOKS_PORT');
  if (hooksPort !== undefined && (hooksPort === port || hooksPort === ownerPort || hooksPort === relayPort)) {
    configError('CONFIG_INVALID', 'DEVICE_GATEWAY_HOOKS_PORT must use its own port');
  }
  const ownerBind = env('DEVICE_GATEWAY_OWNER_BIND') ?? '127.0.0.1';
  const commonName = env('DEVICE_GATEWAY_TLS_CN') ?? hostname();
  const tlsDir = resolve(env('DEVICE_GATEWAY_TLS_DIR') ?? join(dataDir, 'tls'));
  // Detected once per boot for cert SANs (existing material is reused
  // untouched); the periodic refresh in main() keeps live alternates honest.
  const tailscale = tailscaleNames();
  const lanIPv4 = lanIPv4Addresses();

  const inlineKey = pemFromEnv('DEVICE_GATEWAY_TLS_KEY');
  const inlineCert = pemFromEnv('DEVICE_GATEWAY_TLS_CERT');
  const inlineCa = pemFromEnv('DEVICE_GATEWAY_TLS_CA');
  let tls: TlsMaterial;
  if (inlineKey !== undefined || inlineCert !== undefined) {
    if (inlineKey === undefined || inlineCert === undefined) {
      configError('CONFIG_INVALID', 'DEVICE_GATEWAY_TLS_KEY and DEVICE_GATEWAY_TLS_CERT must be set together');
    }
    tls = {
      key: Buffer.from(inlineKey!, 'utf8'),
      cert: Buffer.from(inlineCert!, 'utf8'),
      ...(inlineCa !== undefined ? { ca: Buffer.from(inlineCa, 'utf8') } : {}),
      fingerprints: {
        certSha256: fingerprintOfCertPem(inlineCert!),
        ...(inlineCa !== undefined ? { caSha256: fingerprintOfCertPem(inlineCa) } : {}),
      },
    };
  } else {
    // The phone dials the advertised origin (typically a LAN IP), not the
    // machine hostname — the self-signed SANs must cover the bind address and
    // the origin host or pairing fails TLS verification on-device.
    const originHost = (() => {
      const raw = env('DEVICE_GATEWAY_ORIGIN');
      if (raw === undefined) return undefined;
      try { return new URL(raw).hostname; } catch { return undefined; }
    })();
    // DEVICE_GATEWAY_TLS_EXTRA_NAMES — comma-separated extra SANs so one
    // certificate covers every address the phone may dial. The BYO-network
    // story needs this: a Tailscale/WireGuard name or IP alongside the LAN
    // bind, letting a paired host switch origin without re-pairing.
    const extraNames = (env('DEVICE_GATEWAY_TLS_EXTRA_NAMES') ?? '')
      .split(',').map((n) => n.trim()).filter((n) => n !== '');
    // Self-detected tailnet names ride along in the cert SANs so the
    // advertised alternate origins pass hostname verification too.
    extraNames.push(...tailscale);
    extraNames.push(...lanIPv4);
    tls = provisionTlsMaterial(tlsDir, {
      commonName,
      days: intEnv('DEVICE_GATEWAY_TLS_DAYS', 825, 1, 8250),
      extraNames: [...extraNames, bind, originHost].filter(
        (n): n is string => n !== undefined && n !== 'localhost' && n !== commonName
          && n !== '0.0.0.0' && n !== '::'),
      rsa: env('DEVICE_GATEWAY_PROFILE') === 'LOCAL_CLI',
    });
  }

  const acsUrlRaw = env('DEVICE_GATEWAY_ACS_URL');
  const acsUrl = acsUrlRaw !== undefined ? requireLoopbackHttp(acsUrlRaw, 'DEVICE_GATEWAY_ACS_URL').origin : undefined;

  const workerUrl = env('WORKER_LOCAL_URL');
  const workerToken = env('WORKER_LOCAL_TOKEN');
  const workerConnection = env('WORKER_LOCAL_CONNECTION_ID');
  let workerLocal: GatewayBootstrapOptions['workerLocal'];
  if (workerUrl !== undefined || workerToken !== undefined || workerConnection !== undefined) {
    if (workerUrl === undefined || workerToken === undefined || workerConnection === undefined) {
      configError('CONFIG_MISSING', 'WORKER_LOCAL_URL, WORKER_LOCAL_TOKEN and WORKER_LOCAL_CONNECTION_ID must be set together');
    }
    workerLocal = { url: requireLoopbackHttp(workerUrl!, 'WORKER_LOCAL_URL').origin, token: workerToken!, connectionId: workerConnection! };
  }

  let extraWorkerLocals: GatewayBootstrapOptions['extraWorkerLocals'];
  const extraRaw = env('WORKER_LOCAL_EXTRA');
  if (extraRaw !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(extraRaw);
    } catch {
      configError('CONFIG_INVALID', 'WORKER_LOCAL_EXTRA must be a JSON array of {url,token,connectionId}');
    }
    if (!Array.isArray(parsed) || parsed.length > 8) {
      configError('CONFIG_INVALID', 'WORKER_LOCAL_EXTRA must be an array of at most 8 entries');
    }
    const seen = new Set<string>();
    extraWorkerLocals = (parsed as unknown[]).map((entry, index) => {
      const row = typeof entry === 'object' && entry !== null ? entry as Record<string, unknown> : {};
      if (typeof row.url !== 'string' || typeof row.token !== 'string' || row.token.length === 0
          || row.token.length > 1024 || typeof row.connectionId !== 'string'
          || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(row.connectionId) || !seen.add(row.connectionId)) {
        configError('CONFIG_INVALID', `WORKER_LOCAL_EXTRA[${index}] must be {url,token,connectionId} with a unique id`);
      }
      return {
        url: requireLoopbackHttp(row.url as string, `WORKER_LOCAL_EXTRA[${index}].url`).origin,
        token: row.token as string,
        connectionId: row.connectionId as string,
      };
    });
  }

  const cliBridgeHost = env('CLI_BRIDGE_HOST');
  let cliBridge: GatewayBootstrapOptions['cliBridge'];
  if (cliBridgeHost !== undefined) {
    const project = env('CLI_BRIDGE_PROJECT');
    if (project === undefined) {
      configError('CONFIG_MISSING', 'CLI_BRIDGE_PROJECT is required with CLI_BRIDGE_HOST');
    }
    cliBridge = {
      bridgePath: resolve(cliBridgeHost),
      projectDir: resolve(project!),
      stateDir: resolve(env('CLI_BRIDGE_STATE_DIR') ?? join(dataDir, 'cli-bridge')),
      projectId: env('CLI_BRIDGE_PROJECT_ID'),
      model: env('CLI_BRIDGE_MODEL'),
      engines: env('CLI_BRIDGE_ENGINES')
        ?.split(',').map((s) => s.trim()).filter(Boolean),
    };
  }

  const envUrl = env('PERSONAL_ENV_URL');
  const envToken = env('PERSONAL_ENV_TOKEN');
  const personalEnv = envUrl !== undefined && envToken !== undefined
    ? { url: envUrl, token: envToken }
    : undefined;

  return {
    dataDir,
    bind,
    port,
    ownerToken: requiredEnv('DEVICE_GATEWAY_OWNER_TOKEN'),
    ownerClientToken: requiredEnv('DEVICE_GATEWAY_OWNER_CLIENT_TOKEN'),
    ownerBind,
    ownerPort,
    relayPort,
    hooksPort,
    hooksToken: hooksToken(dataDir),
    storeKey: storeKey(dataDir),
    previousStoreKey: env('DEVICE_GATEWAY_PREVIOUS_STORE_KEY') !== undefined
      ? parseStoreKey(env('DEVICE_GATEWAY_PREVIOUS_STORE_KEY')!, 'DEVICE_GATEWAY_PREVIOUS_STORE_KEY')
      : undefined,
    acsStoreId: env('DEVICE_GATEWAY_ACS_STORE_ID') ?? env('ACS_STORE_ID'),
    acsUrl,
    acsOwnerToken: env('DEVICE_GATEWAY_ACS_OWNER_TOKEN'),
    acsHandoffBridge: env('DEVICE_GATEWAY_ACS_HANDOFF_BRIDGE') === '1',
    origin: env('DEVICE_GATEWAY_ORIGIN'),
    alternateOrigins: alternateOriginList(port),
    workerLocal,
    extraWorkerLocals,
    cliBridge,
    personalEnv,
    dailyOrigin: checkedDailyOrigin(env('DEVICE_GATEWAY_DAILY_ORIGIN')),
    tls,
    displayName: env('DEVICE_GATEWAY_DISPLAY_NAME') ?? 'device-gateway',
    version: env('DEVICE_GATEWAY_VERSION') ?? '0.1.0',
    maxRawBody: env('DEVICE_GATEWAY_MAX_RAW_BODY') !== undefined
      ? intEnv('DEVICE_GATEWAY_MAX_RAW_BODY', 16 * 1024 * 1024, 65_536, 64 * 1024 * 1024)
      : undefined,
    localCliOnly: env('DEVICE_GATEWAY_PROFILE') === 'LOCAL_CLI',
    // Loopback development/e2e escape hatch: skips the Daily commercial
    // control-grant gate for mutations. Never set in deployed configurations.
    allowUnlicensedDevelopment: env('DEVICE_GATEWAY_ALLOW_UNLICENSED_DEVELOPMENT') === '1'
      ? true
      : undefined,
    // Scan-and-pair: a valid invite secret approves immediately; '0' restores
    // the owner decision step for deployments that want explicit consent.
    pairingAutoApprove: env('DEVICE_GATEWAY_PAIRING_AUTO_APPROVE') !== '0',
    screenUrl: checkedLoopbackOrigin(env('DEVICE_GATEWAY_SCREEN_URL'), 'DEVICE_GATEWAY_SCREEN_URL'),
  };
};

// ---------------------------------------------------------------------------
// Context assembly — exported so integration tests can build ctx without the
// listener. Sibling constructors are wired per their documented signatures.
// ---------------------------------------------------------------------------

export interface BuiltGateway {
  ctx: GatewayContext;
  store: GatewayStore;
  devices: Devices;
  localTasks?: LocalTaskAccess;
  inbox: PersonalInbox;
  config: GatewayConfig;
  cliSupervisor?: CliSupervisor;
  cloudLaunch?: WindowsCloudLaunch;
  memberCluster?: MemberCluster;
  memberRelay?: MemberRelay;
  hostedModel?: { server: ReturnType<typeof hostedPiModel>; port: number };
  hostedFiles?: { server: ReturnType<typeof hostedPiFiles>['server']; port: number };
  xagtOfflineOrigin?: OfflineOrigin;
  xagtOfflineTarget?: OfflineTargetService;
}

export function buildContext(opts: GatewayBootstrapOptions): BuiltGateway {
  if (opts.localCliOnly && (opts.acsUrl || opts.personalEnv || opts.allowUnlicensedDevelopment)) {
    configError('CONFIG_INVALID', 'LOCAL_CLI cannot combine with ACS, PERSONAL_ENV or the development bypass');
  }
  const store = new GatewayStore(opts.dataDir);
  try {
    return buildStoredContext(opts, store);
  } catch (error) {
    store.close();
    throw error;
  }
}

function buildStoredContext(opts: GatewayBootstrapOptions, store: GatewayStore): BuiltGateway {
  const origin = opts.origin ?? `https://${env('DEVICE_GATEWAY_TLS_CN') ?? hostname()}:${opts.port}`;
  // Devices implements the full GatewayAuth surface; origin feeds ownerStatus().
  const devices = new Devices(store, () => opts.storeKey, () => opts.previousStoreKey, undefined, origin, undefined, opts.pairingAutoApprove === true, opts.alternateOrigins ?? []);
  devices.keyCheckOk(); // throws GatewayError('STORE_KEY_INVALID', 500) on mismatch
  const host = devices.hostRecord();

  // Legacy gateways keep the persisted registry. Agent Link assigns fresh
  // loopback endpoints on restart and uses only this boot's registrations.
  const configuredWorkers = new Map<string, ConnectionRowLite>();
  if (opts.workerLocal) {
    const row = {
      connectionId: opts.workerLocal.connectionId, kind: 'worker-local',
      baseUrl: opts.workerLocal.url, tokenRef: 'env:WORKER_LOCAL_TOKEN',
      displayName: 'worker-local',
    };
    if (opts.localCliOnly) configuredWorkers.set(row.connectionId, row);
    else store.upsertConnection(row);
  }
  for (const extra of opts.extraWorkerLocals ?? []) {
    const row = {
      connectionId: extra.connectionId,
      kind: 'worker-local',
      baseUrl: extra.url,
      tokenRef: `env:WORKER_LOCAL_EXTRA:${extra.connectionId}`,
      displayName: `worker-local:${extra.connectionId}`,
    };
    if (opts.localCliOnly) configuredWorkers.set(row.connectionId, row);
    else store.upsertConnection(row);
  }
  if (opts.personalEnv) {
    store.upsertConnection({
      connectionId: 'env',
      kind: 'env',
      envBaseUrl: opts.personalEnv.url,
      envTokenRef: 'env:PERSONAL_ENV_TOKEN',
      displayName: 'env',
    });
  }

  // LocalTaskAccess is wired only when a loopback worker-local source is
  // registered (Java: localTasks == null → LOCAL_SOURCE_NOT_CONFIGURED).
  const registry = opts.localCliOnly ? {
    getConnection: (connectionId: string) => configuredWorkers.get(connectionId),
    listConnections: () => [...configuredWorkers.values()],
  } : {
    getConnection: (connectionId: string): ConnectionRowLite | undefined => store.getConnection(connectionId),
    listConnections: (): ConnectionRowLite[] => store.listConnections(),
  };
  const extraTokens = new Map((opts.extraWorkerLocals ?? []).map((x) => [x.connectionId, x.token]));
  const tokenResolver = (ref: string): string | undefined => {
    if (ref === 'env:WORKER_LOCAL_TOKEN') return opts.workerLocal?.token;
    if (ref.startsWith('env:WORKER_LOCAL_EXTRA:')) return extraTokens.get(ref.slice('env:WORKER_LOCAL_EXTRA:'.length));
    if (ref.startsWith('cli-supervisor:')) {
      return extraTokens.get(`cli:${ref.slice('cli-supervisor:'.length)}`);
    }
    if (ref.startsWith('worker:')) {
      const cached = extraTokens.get(ref);
      if (cached !== undefined) return cached;
      // Registered worker rows survive restart; their bearers now do too.
      const persisted = store.getConnectionToken(ref.slice('worker:'.length));
      if (persisted !== undefined) { extraTokens.set(ref, persisted); return persisted; }
      return undefined;
    }
    if (ref === 'env:PERSONAL_ENV_TOKEN') return opts.personalEnv?.token;
    return undefined;
  };
  // Worker self-registration: minted secrets are single-use and boot-scoped —
  // a restart simply means the owner re-mints, matching invite semantics.
  // Registered rows ride the SAME registry listConnections() reads every
  // catalog build does, so a live worker is probed in on the next request.
  const pendingWorkerInvites = new Map<string, number>();
  const insertWorkerRow = (connectionId: string, url: string, token: string, displayName: string): JsonObject => {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(connectionId)) fail('INVALID_REQUEST', 400);
    let parsed: URL;
    try { parsed = new URL(url); } catch { fail('INVALID_REQUEST', 400); }
    if ((parsed!.protocol !== 'http:' && parsed!.protocol !== 'https:')
        || url.length > 512 || token.length === 0 || token.length > 1024) fail('INVALID_REQUEST', 400);
    const row = {
      connectionId, kind: 'worker-local', baseUrl: parsed!.origin,
      tokenRef: `worker:${connectionId}`, displayName,
    };
    if (opts.localCliOnly) configuredWorkers.set(connectionId, row);
    else {
      store.upsertConnection(row);
      store.updateConnectionBaseUrl(connectionId, parsed!.origin);
    }
    extraTokens.set(`worker:${connectionId}`, token);
    if (!opts.localCliOnly) store.putConnectionToken(connectionId, token);
    return { connectionId, registeredAt: new Date().toISOString() };
  };
  const workers: import('./context.js').GatewayWorkers = {
    mint(requestId: string) {
      id(requestId);
      const workerSecret = randomBytes(24).toString('hex');
      const expiresAt = Date.now() + 30 * 60_000;
      for (const [secret, until] of pendingWorkerInvites) {
        if (until <= Date.now()) pendingWorkerInvites.delete(secret);
      }
      if (pendingWorkerInvites.size >= 8) fail('PAIRING_LIMIT', 429);
      pendingWorkerInvites.set(workerSecret, expiresAt);
      return { workerSecret, expiresAt };
    },
    register(body: JsonObject) {
      const secret = text(body, 'workerSecret');
      const until = pendingWorkerInvites.get(secret);
      if (until === undefined) fail('WORKER_INVITE_UNKNOWN', 401);
      if (until <= Date.now()) { pendingWorkerInvites.delete(secret); fail('WORKER_INVITE_EXPIRED', 410); }
      pendingWorkerInvites.delete(secret);
      const connectionId = text(body, 'connectionId');
      const displayName = body.displayName === undefined ? `worker:${connectionId}` : text(body, 'displayName');
      return insertWorkerRow(connectionId, text(body, 'url'), text(body, 'token'), displayName);
    },
    registerDirect(body: JsonObject) {
      const connectionId = text(body, 'connectionId');
      const displayName = body.displayName === undefined ? `worker:${connectionId}` : text(body, 'displayName');
      return insertWorkerRow(connectionId, text(body, 'url'), text(body, 'token'), displayName);
    },
    remove(connectionId: string) {
      id(connectionId);
      if (opts.localCliOnly) configuredWorkers.delete(connectionId);
      else store.deleteConnection(connectionId);
      extraTokens.delete(`worker:${connectionId}`);
    },
  };
  // One shared LocalTransport — LocalTaskAccess routes and the xagt read
  // service use the same loopback-pinned, bearer-resolved channel.
  const transport = new LocalTransport(registry, tokenResolver, fetch, opts.workerLocal?.connectionId);
  const socket = env('SAGE_LINK_FILE_SOCKET');
  const fileKey = env('SAGE_LINK_FILE_GATEWAY_KEY');
  const fileMcp = env('SAGE_LINK_FILE_MCP');
  // Hosted containers carry no Windows pipe lane: the file worker is a
  // sibling binary, the MCP bridge reaches its dispatch over loopback, and
  // the member credential resolves lazily after enrollment loads.
  const hostedFileWorker = env('SAGE_LINK_FILE_WORKER');
  const hostedFileKey = env('SAGE_LINK_FILE_DISPATCH_KEY');
  const hostedFilePort = Number(env('SAGE_LINK_FILE_PORT') ?? '');
  const hostedWorkspace = env('SAGE_LINK_FILE_WORKSPACE_ROOT');
  const hostedFiles = !socket && hostedFileWorker && isAbsolute(hostedFileWorker)
    && typeof hostedFileKey === 'string' && /^[a-f0-9]{64}$/.test(hostedFileKey)
    && Number.isSafeInteger(hostedFilePort) && hostedFilePort > 0 && hostedFilePort < 65536
    && hostedWorkspace && isAbsolute(hostedWorkspace)
    ? hostedPiFiles({ member: () => member, worker: hostedFileWorker,
        stateDir: join(opts.dataDir, 'link-files'), dispatchToken: hostedFileKey,
        workspaceRoot: hostedWorkspace })
    : undefined;
  const fileBinding = socket && fileKey && /^[a-f0-9]{64}$/.test(fileKey) && fileMcp
    && (socket.startsWith('/') || /^\\\\\.\\pipe\\[a-zA-Z0-9_.-]+$/.test(socket))
    && isAbsolute(fileMcp) ? taskFileBinding(socket, fileKey, fileMcp)
    : hostedFiles?.binding;
  let localTasks: LocalTaskAccess | undefined;
  if (opts.workerLocal !== undefined || (opts.extraWorkerLocals?.length ?? 0) > 0
      || opts.cliBridge !== undefined || workers !== undefined) {
    localTasks = new LocalTaskAccess(devices, transport, store, fileBinding);
  }

  // OC-G: the supervisor's spawned bridges register into the same connection
  // store + token map LocalTransport reads — runtime rows are picked up on the
  // next request; no restart needed. start() runs after listeners are up.
  const cliSupervisor = opts.cliBridge !== undefined
    ? new CliSupervisor(
      {
        bridgePath: opts.cliBridge.bridgePath,
        stateRoot: opts.cliBridge.stateDir,
        projectDir: opts.cliBridge.projectDir,
        ...(opts.cliBridge.projectId !== undefined ? { projectId: opts.cliBridge.projectId } : {}),
        ...(opts.cliBridge.model !== undefined ? { model: opts.cliBridge.model } : {}),
        ...(opts.cliBridge.engines !== undefined ? { engines: opts.cliBridge.engines } : {}),
      },
      {
        // upsertConnection is register-once; supervisor rows get a fresh port
        // per spawn, so re-point the row when it already exists. LOCAL_CLI
        // reads the boot-scoped configuredWorkers map, not the store.
        upsertConnection: (row) => {
          if (opts.localCliOnly) {
            configuredWorkers.set(row.connectionId, row);
            return;
          }
          store.upsertConnection(row);
          if (row.baseUrl !== undefined) {
            store.updateConnectionBaseUrl(row.connectionId, row.baseUrl);
          }
        },
        tokens: extraTokens,
        log: (event, fields) => console.log(JSON.stringify({ listener: 'cli-supervisor', event, ...fields })),
      },
    )
    : undefined;

  const certInfo = certificateInfo(opts.tls.cert.toString('utf8'));
  const config: GatewayConfig = {
    personalHostId:host.id,
    allowUnlicensedDevelopment:opts.allowUnlicensedDevelopment === true,
    localCliOnly:opts.localCliOnly === true,
    storeId: host.storeId,
    acsStoreId: opts.acsStoreId ?? host.storeId,
    bootId: randomUUID(),
    origin,
    certificateSha256: opts.tls.fingerprints.certSha256,
    certificatePem: opts.tls.cert.toString('utf8'),
    certificateNotBefore: certInfo.notBefore,
    certificateNotAfter: certInfo.notAfter,
    certificateNames: certInfo.subjectAltNames,
    bindAddress: opts.bind,
    port: opts.port,
    screenUrl: opts.screenUrl,
    transcriptionReason: 'TRANSCRIPTION_NOT_CONFIGURED',
  };

  const ctx: GatewayContext = {
    auth: devices,
    inbox: undefined as unknown as GatewayContext['inbox'],
    workers,
    config,
    ...(localTasks !== undefined ? { localTasks } : {}),
  };
  if (!opts.allowUnlicensedDevelopment) ctx.commercial=new CommercialAccess(config,opts.tls.key,opts.dailyOrigin,opts.dailyCA);

  // ACS seam — the fixed loopback upstream (Java PersonalAccessServer's
  // upstream). When configured, binding(device) mints per-device
  // client-session tokens on the ctx-keyed bindings map.
  const acs = opts.acsUrl !== undefined
    ? createAcsClient({
      origin: opts.acsUrl,
      ownerToken: opts.acsOwnerToken ?? opts.ownerToken,
      binding: (device: Device) => bindingFor(ctx, device),
    })
    : undefined;
  if (acs !== undefined) {
    ctx.acs = acs;
    if (opts.acsHandoffBridge) ctx.acsHandoffBridge = true;
  }

  // Agent-session ledger + child-messages projection (Java
  // PersonalAgentSessionAccess / PersonalChildMessagesAccess). Java wires
  // them only when the ACS upstream exists; undefined ctx seams are the
  // null-injection equivalent (503 UPSTREAM_UNAVAILABLE per route).
  let agentUpstream: AgentUpstream | undefined;
  if (acs !== undefined) {
    const parseReply = (reply: { status: number; body: Uint8Array }) => {
      try {
        return {
          status: reply.status,
          body: reply.body.length === 0 ? null
            : JSON.parse(Buffer.from(reply.body).toString('utf8')) as unknown,
        };
      } catch {
        return fail('UPSTREAM_UNAVAILABLE', 503);
      }
    };
    agentUpstream = {
      call: async (device, method, path, body, key, beforeDispatch) => {
        const binding = await bindingFor(ctx, device);
        if (beforeDispatch !== undefined) await beforeDispatch();
        return parseReply(await acs.call(method, path,
          body == null ? undefined : new Uint8Array(Buffer.from(JSON.stringify(body), 'utf8')),
          key, binding));
      },
      callBytes: async (device, method, path, body, key) => parseReply(await acs.call(
        method, path, body, key, await bindingFor(ctx, device))),
    };
    // Java namespace = ownerStatus().personalHostId → host.id.
    ctx.agentSessions = new AgentSessionAccess(store, devices, agentUpstream, host.id);
    ctx.childMessages = new ChildMessagesAccess(devices, agentUpstream);
  }

  // The Windows ACS bridge keeps Java as the source coordinator. Its
  // gateway ledger only receives signed ACS imports from peer hosts.
  if (localTasks !== undefined) {
    const acsSourceRecovery = acs && ctx.acsHandoffBridge ? async (body: JsonObject) => {
      const binding = await bindingFor(ctx, { id: '848920e1-ecde-4e1f-8d1f-c0a2daeef703', label: 'Windows Link handoff owner' });
      const reply = await acs.call('POST', '/api/v2/personal-access/gateway-work-handoff-recovery',
        new TextEncoder().encode(JSON.stringify({ ...body, gatewayHostId: host.id })), undefined, binding);
      let value: JsonObject;
      try { value = JSON.parse(Buffer.from(reply.body).toString('utf8')); }
      catch { return fail('UPSTREAM_UNAVAILABLE', 503); }
      if (reply.status !== 200) fail(typeof value.code === 'string' ? value.code : 'UPSTREAM_UNAVAILABLE', reply.status);
      return value;
    } : undefined;
    ctx.workHandoffs = new WorkHandoffAccess(
      store, devices, agentUpstream, localTasks,
      join(opts.dataDir, 'materials'), join(opts.dataDir, 'signing'), host.id, ctx.acsHandoffBridge === true,
      acsSourceRecovery);
    if (agentUpstream === undefined) ctx.nativeLocalHandoffs = true;
  }

  // ClientAccessService is always constructible — its SourcePort fails
  // UPSTREAM_UNAVAILABLE when the ACS upstream is not configured, matching
  // the Java call() I/O error path.
  ctx.clientAccess = createClientAccess({
    auth: devices,
    ...(localTasks !== undefined ? { localTasks } : {}),
    storeId: host.storeId,
    bootId: config.bootId,
    source: async (device: Device, method: string, path: string, body: unknown, key: string | null) => {
      if (acs === undefined) fail('UPSTREAM_UNAVAILABLE', 503);
      return (await acs.callJson(device, method, path, body, key ?? undefined)) as Record<string, unknown>;
    },
  });

  // Inbox SourceReader — Java readInboxSource(): WORKER_LOCAL → localTasks
  // .signal, ACS_SESSION → the ACS call graph; anything else INVALID_SCOPE.
  const acsReader: InboxSourceReader = createInboxSourceReader({
    ...(acs !== undefined ? { acs } : {}),
    ...(localTasks !== undefined ? { localTasks } : {}),
    auth: devices,
    binding: (device: Device) => (acs !== undefined ? bindingFor(ctx, device) : undefined),
  });
  const reader: InboxSourceReader = (device: Device, resource: Resource, deadlineMillis: number) =>
    acsReader(device, resource, deadlineMillis);

  const inbox = new PersonalInbox(
    store,
    devices,
    reader,
    { storeId: host.storeId, refresher: (task) => queueMicrotask(task) },
  );
  ctx.inbox = inbox;

  // Q7 background notices — Java PersonalAccessServer.notices(service): an
  // owner-configured ntfy channel. A disabled or invalid configuration must
  // never stop the personal endpoint (Java warns and leaves
  // capabilities.notifications=false).
  let noticeService: PersonalNotices | undefined;
  try {
    const noticeEnv = desktopNoticeEnvironment(env);
    const noticeSettings = noticeSettingsFromEnv(noticeEnv);
    if (noticeSettings.enabled && noticeSettings.server !== undefined) {
      const credentials = noticeCredentialProvider(noticeEnv);
      noticeService = new PersonalNotices(
        noticeSettings, store,
        new NtfyNoticePublisher(noticeSettings, credentials),
        () => subscriptionAuth(noticeSettings, credentials),
        undefined, new PairedApnsPublisher(() => credentials(noticeSettings.publishCredentialEnv), host.storeId),
      );
    }
  } catch {
    console.error('Device gateway: background notices disabled due to invalid configuration');
  }
  if (noticeService !== undefined) {
    const svc = noticeService;
    const visibleKeys = (device: Device): Set<string> =>
      new Set((device.resources ?? []).map(resourceKey));
    // Java pendingInboxItem(): the current grant-scoped pending item, or
    // undefined when resolved/expired/out of scope. Throws when the device
    // is gone.
    const pendingItem = (device: Device, itemId: string): InboxItem | undefined =>
      store.transaction(() => {
        const fresh = devices.activeDevice(device.id);
        const item = store.get<InboxItem>(ITEM_KIND, itemId);
        if (item === undefined || item.deviceId !== fresh.id
            || item.grantRevision !== fresh.revision) return undefined;
        if (item.expiresAt > 0 && item.expiresAt < Date.now()) return undefined;
        if (!visibleKeys(fresh).has(item.sourceKey)) return undefined;
        return item;
      });
    // Java offerNotices(): committed inbox changes feed the idempotent queue.
    inbox.setNoticeSink((deviceId, items) => {
      for (const item of items) {
        try {
          svc.enqueue(deviceId, {
            itemId: item.itemId,
            sourceRevision: item.sourceRevision,
            revisionObservedAt: item.revisionObservedAt ?? 0,
            kind: item.kind,
            sourceKey: item.sourceKey,
            ...(item.eventKey !== undefined ? { eventKey: item.eventKey } : {}),
            expiresAt: item.expiresAt,
          });
        } catch {
          // One bad target never blocks the rest of the commit batch.
        }
      }
    });
    // Java probeNotice(): test items stay publishable while the device lives;
    // real items publish only while still pending under the live grant.
    const probeNotice: NoticeProbe = (deviceId, itemId) => {
      try {
        if (itemId.startsWith(TEST_ITEM_PREFIX)) {
          devices.activeDevice(deviceId);
          return NOTICE_PUBLISHABLE;
        }
        const device = devices.activeDevice(deviceId);
        return pendingItem(device, itemId) === undefined
          ? NOTICE_RESOLVED : NOTICE_PUBLISHABLE;
      } catch {
        return NOTICE_UNAUTHORIZED;
      }
    };
    // Java reconcileNotices(): rebind routes on grant revision bumps, locally
    // revoke vanished devices, re-feed pending items for enabled routes.
    const reconcileNotices = (): void => {
      for (const route of svc.routes(64)) {
        let device: Device;
        try {
          device = devices.activeDevice(route.deviceId);
        } catch {
          svc.revokeDevice(route.deviceId);
          continue;
        }
        const revision = String(device.revision);
        if (revision !== route.grantRevision) svc.rebindRouteGrant(device.id, revision);
        if (!route.enabled || route.paused) continue;
        let pending: InboxItem[];
        try {
          pending = store.transaction(() => {
            const visible = visibleKeys(device);
            const now = Date.now();
            return store.listOrderedForDevice<InboxItem>(ITEM_KIND, device.id, 500)
              .map((row) => row.value)
              .filter((value) => value.grantRevision === device.revision
                && visible.has(value.sourceKey)
                && (value.expiresAt <= 0 || value.expiresAt > now));
          });
        } catch {
          continue;
        }
        for (const item of pending) {
          try {
            svc.enqueue(device.id, {
              itemId: item.itemId,
              sourceRevision: item.sourceRevision,
              revisionObservedAt: item.revisionObservedAt ?? 0,
              kind: item.kind,
              sourceKey: item.sourceKey,
              ...(item.eventKey !== undefined ? { eventKey: item.eventKey } : {}),
              expiresAt: item.expiresAt,
            });
          } catch {
            // Idempotent re-feed tolerates per-item failures.
          }
        }
      }
    };
    ctx.notices = {
      bindApns: (deviceId, revision, hostId, binding, requestId) =>
        svc.bindApns(deviceId, revision, hostId, binding, requestId),
      subscription: (deviceId, grantRevision, personalHostId) =>
        svc.subscription(deviceId, grantRevision, personalHostId),
      preferencesView: (deviceId) => svc.preferencesView(deviceId) as JsonObject,
      updatePreferences: (deviceId, requestId, enabled, quietStart, quietEnd) => {
        svc.updatePreferences(deviceId, requestId, enabled, quietStart, quietEnd);
      },
      enqueue: (deviceId, target) => svc.enqueue(deviceId, target),
      ref: (deviceId, refValue) => svc.ref(deviceId, refValue),
      pendingItem,
      revokeDevice: (deviceId) => svc.revokeDevice(deviceId),
    };
    // Java noticeScheduler.scheduleWithFixedDelay(5,5,SECONDS): each pass
    // reconciles routes, publishes due deliveries.
    const scheduleNoticePass = (delay: number): void => {
      const timer = setTimeout(() => {
        void (async () => {
          try { reconcileNotices(); } catch { /* one bad route never blocks the pass */ }
          try { await svc.processDue(32, probeNotice); } catch { /* next round retries */ }
          scheduleNoticePass(5_000);
        })();
      }, delay);
      timer.unref();
    };
    scheduleNoticePass(5_000);
  }

  const approvals = new GatewayApprovals(store, opts.localCliOnly ? {
    activeDevices: () => devices.activeDevices().filter((device) => device.actions?.includes('APPROVE')),
  } : devices);
  ctx.approvals = approvals;
  ctx.usage = new GatewayUsage();
  ctx.desktopUsage = async () => (await import('./desktop-account-usage.js')).desktopAccountUsage();
  if (opts.localCliOnly) {
    ctx.updatePreparation = new UpdatePreparation(config.bootId, transport, () =>
      approvals.pending().items.length > 0, () => ctx.hostTerminal?.busy() === true);
  }

  const windowsCloudOrigin = env('DEVICE_GATEWAY_WINDOWS_CLOUD_ORIGIN');
  const cloudOrigin = (env('DEVICE_GATEWAY_CLOUD_ORIGIN') ?? windowsCloudOrigin)?.replace(/\/$/, '');
  const cloudRecoveryOnly = env('DEVICE_GATEWAY_CLOUD_RECOVERY_ONLY') === '1';
  const clusterSession = env('DEVICE_GATEWAY_CLOUD_SESSION')
    ?? env('DEVICE_GATEWAY_WINDOWS_CLOUD_SESSION');
  // In-process member enrollment (spec §10.1) — one identity feeds the
  // cluster, the cloud-launch ledger and the relay connector; the
  // PAC_RELAY_* env file stays only as the externally-injected fallback.
  const hostedPi = process.platform === 'linux' && opts.localCliOnly && env('DEVICE_GATEWAY_HOSTED_PI') === '1';
  const localPi = process.platform === 'win32' && env('DEVICE_GATEWAY_LOCAL_PI_MODEL') === '1';
  const modelKey = hostedPi ? requiredEnv('DEVICE_GATEWAY_HOSTED_MODEL_KEY') : undefined;
  const modelPort = hostedPi ? requiredPort('DEVICE_GATEWAY_HOSTED_MODEL_PORT') : undefined;
  const memberDisabled = env('DEVICE_GATEWAY_MEMBER') === '0' || env('DEVICE_GATEWAY_MEMBER') === 'off';
  // Mac still uses its Swift dispatch loop. Only enrollment and the relay
  // lane run here; the gateway remains recovery-only for cloud dispatch.
  const guiMember = cloudRecoveryOnly && env('DEVICE_GATEWAY_GUI_MEMBER_RELAY') === '1';
  const memberSession = (cloudRecoveryOnly && !guiMember) || memberDisabled ? undefined
    : env('DEVICE_GATEWAY_MEMBER_SESSION') ?? env('DEVICE_GATEWAY_LINUX_MEMBER_SESSION')
      ?? join(opts.dataDir, 'member-session.json');
  // Retired external connector → adopt its PAC_RELAY_* env session into the
  // in-process enrollment before any component reads it (spec §10.1).
  if (!guiMember && memberSession !== undefined && clusterSession !== undefined) {
    adoptLegacyConnectorSession(clusterSession, memberSession,
      join(opts.dataDir, 'pac-device-key.json'), host.id);
  }
  const deviceKeys = memberSession !== undefined && opts.relayPort !== undefined
    && config.certificateSha256 !== undefined && config.certificatePem !== undefined
    ? new DeviceKeys(new FileDeviceKeyStore(join(opts.dataDir, 'pac-device-key.json'))) : undefined;
  const member = memberSession !== undefined
    ? new MemberEnrollment(memberSession, host.id,
      session => clearCloudOwnerGrant(store, session), fetch,
      deviceKeys !== undefined ? {
        device: () => deviceKeys.identity(),
        guiAccess: guiMember,
        pacRelay: {
          personalHostId: host.id, storeId: host.storeId,
          certificateSha256: config.certificateSha256!,
        },
      } : undefined, hostedPi || localPi)
    : undefined;
  if (hostedPi && !member) configError('CONFIG_INVALID', 'Hosted Pi requires member enrollment');
  const hostedModel = member && modelKey && modelPort !== undefined
    ? { server: hostedPiModel(member, modelKey), port: modelPort } : undefined;
  const memberRelay = member !== undefined && deviceKeys !== undefined && opts.relayPort !== undefined
    ? new MemberRelay({
      member, deviceKeys, relayOrigin: `https://127.0.0.1:${opts.relayPort}`,
      // The directory row carries the same dial candidates invites and
      // mDNS advertise — setAlternateOrigins keeps the getter live.
      dialOrigins: () => devices.dialOrigins(),
      trust: {
        personalHostId: host.id, storeId: host.storeId,
        certificateSha256: config.certificateSha256!,
        certificatePem: config.certificatePem!,
      },
    })
    : undefined;
  if (member !== undefined) {
    ctx.member = member;
    devices.setPhoneOwner(id => {
      const identity = member.current();
      return identity && !ctx.botTasks?.selectsWorkspaces?.(id) ? phonePrincipal(identity) : undefined;
    });
  }
  // Encrypted session-blob mirror (PAC-003): ACS-side sessions visible to
  // paired devices are serialized into a sealed envelope and PUT as one
  // blob per session — changed sessions only, 60s flush.
  if (member !== undefined && acs !== undefined) {
    const syncDevice = { id: 'session-sync-owner',
      label: 'Session sync owner' } as Device;
    ctx.sessionSync = new SessionSync({
      member, file: join(opts.dataDir, 'session-sync.json'),
      sessionsSource: async () => {
        const sids = new Set<string>();
        for (const d of store.list<Device>('device')) {
          for (const sid of (d.sessions ?? [])) sids.add(sid);
        }
        const out: { id: string; stamp: string }[] = [];
        for (const sid of sids) {
          try {
            const sum = await acs.callJson(syncDevice, 'GET',
              `/api/v2/sessions/${sid}/summary`, undefined, undefined) as JsonObject;
            out.push({ id: sid, stamp: JSON.stringify(sum ?? {}) });
          } catch { /* session gone upstream → it just stops syncing */ }
        }
        return out;
      },
      envelopeBuilder: async (sid) => {
        const summary = await acs.callJson(syncDevice, 'GET',
          `/api/v2/sessions/${sid}/summary`, undefined, undefined) as JsonObject;
        const messages: JsonObject[] = [];
        let cursor: string | null = null;
        for (let page = 0; page < 50; page++) {
          const p = await acs.callJson(syncDevice, 'GET',
            `/api/v2/sessions/${sid}/messages?limit=200`
            + (cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`),
            undefined, undefined) as JsonObject;
          const items = Array.isArray(p?.items) ? p.items : [];
          for (const item of items.reverse()) messages.unshift(item as JsonObject);
          if (p?.hasOlder !== true || typeof p?.beforeCursor !== 'string') break;
          cursor = p.beforeCursor;
          if (page === 49) throw new Error('session exceeds export bound');
        }
        return { schemaVersion: 1, sessionId: sid, exportedAt: new Date().toISOString(),
          sourceDevice: host.id, sessionTitle: summary?.title ?? null,
          sessionMeta: summary ?? null, messages };
      },
    });
    ctx.sessionSync.start();
  }
  if (member && localPi) ctx.localPiModel = localPiModel(member, opts.ownerClientToken);
  if (guiMember && member !== undefined) ctx.guiMemberAccess = true;
  if (member && process.platform === 'win32' && windowsCloudOrigin) ctx.windowsMemberAccount = true;
  if (memberRelay !== undefined) ctx.memberRelay = memberRelay;
  const readEnabled = env('DEVICE_GATEWAY_XAGT_READ') !== 'off' && env('DEVICE_GATEWAY_XAGT_READ') !== '0';
  // A GUI can own cloud dispatch while the enrolled gateway serves read-only queries.
  // Do not use a recovery session file as the GUI's interactive member identity.
  const directoryCluster = (cloudRecoveryOnly
    ? guiMember && member !== undefined && readEnabled
    : member !== undefined || (clusterSession && cloudOrigin))
    ? new MemberCluster(member !== undefined ? () => member.current() : clusterSession!,
      async () => localTasks
        ? localTasks.linkTargets(await localTasks.ownerCatalog())
        : { targets: [] },
      () => env('DEVICE_GATEWAY_DISPLAY_NAME') ?? hostname(),
      fetch,
      cloudOrigin,
      guiMember ? 'profile' : 'backend')
    : undefined;

  const memberCluster = cloudRecoveryOnly ? undefined : directoryCluster;

  // xagt read-only surface — reader grants + peer records + explicit material
  // entries live in the same store; the cursor key is derived from the store
  // key (a distinct HMAC domain) so cursors can't be minted off-box.
  // DEVICE_GATEWAY_XAGT_READ=off disables ONLY this surface — Agents, local
  // tasks and the old file MCP keep running (design §16).
  const xagtCursorSecret = createHmac('sha256', opts.storeKey)
    .update('xagt-cursor-v1').digest();
  const xagtPeers = new PeerStore(store, () => opts.storeKey);
  const xagtMaterials = new MaterialStore(store);
  const xagtReaders = new ReaderAccess(store);
  const resolveImported = ctx.workHandoffs?.resolveImportedOrigin?.bind(ctx.workHandoffs);
  const origins = memberCluster && resolveImported
    ? new OriginGrants(store, xagtReaders, xagtPeers, resolveImported, () => memberCluster.delegationIdentity()) : undefined;
  const xagtInteract = memberCluster === undefined ? undefined
    : new XagtInteractService({ store, readers: xagtReaders, transport, memberCluster });
  if (readEnabled) {
    ctx.xagtOrigins = origins;
    const readDeps = {
        store,
        transport,
        source: new SourceReader(transport),
        peers: xagtPeers,
        materials: xagtMaterials,
        cursorSecret: new Uint8Array(xagtCursorSecret),
        usage: ctx.usage,
        ...(memberCluster !== undefined ? { cluster: memberCluster } : {}),
        ...(origins === undefined ? {} : { origins }),
    };
    if (directoryCluster) {
      ctx.linkQuery = new LinkQuery(readDeps, directoryCluster, opts.dataDir, opts.ownerPort);
      if (localTasks) localTasks.handoffLink = ctx.linkQuery;
    }
    ctx.xagt = createXagtHandlers({
      readers: xagtReaders,
      peers: xagtPeers,
      materials: xagtMaterials,
      service: new XagtReadService(readDeps),
      ...(xagtInteract === undefined ? {} : { interact: xagtInteract }),
    });
  }

  const cloudSession = clusterSession;
  const cloudAcs = process.platform === 'win32' && agentUpstream
    ? new CloudAcs(config.acsStoreId, agentUpstream) : undefined;
  if (cloudAcs) {
    ctx.ownerCloudAcsTargets = () => cloudAcs.catalog('owner');
  }
  const linuxProfile = process.platform === 'linux' && opts.localCliOnly;
  if (localTasks && (opts.localCliOnly || ctx.acsHandoffBridge)) {
    ctx.localSchedules = new LocalSchedules(store, host.id, localTasks, ctx.updatePreparation, Date.now, devices);
    ctx.workgroups = new Workgroups(store, localTasks, devices, ctx.localSchedules, ctx.updatePreparation, ctx.usage);
    if (opts.localCliOnly && opts.ownerBind === '127.0.0.1') {
      ctx.botTasks = new BotTasks(store, localTasks, devices, approvals, { node: process.execPath,
        script: join(dirname(fileURLToPath(import.meta.url)), 'xagt-collab-mcp.mjs'), origin: 'http://127.0.0.1:' + opts.ownerPort },
        ctx.localSchedules);
      localTasks.controllerHandlesInput = (backend, task, request) => ctx.botTasks!.controllerHandles(backend, task, request);
      localTasks.botSessionInfo = (token, backend, task, facts) => ctx.botTasks!.sessionInfo(token, backend, task, facts);
    }
  }
  const ownerGrantStorage = (member && !guiMember) || (linuxProfile && env('DEVICE_GATEWAY_CLOUD_OWNER_GRANTS') === '1')
    ? 'store' : process.platform === 'win32' && env('DEVICE_GATEWAY_WINDOWS_CLOUD_SESSION') ? 'file' : undefined;
  const hasCloudSession = member || (cloudOrigin && /^https:\/\/[a-z0-9.:-]+$/i.test(cloudOrigin) && cloudSession);
  const cloudLaunch = hasCloudSession && (localTasks || cloudAcs)
    ? new WindowsCloudLaunch(store, localTasks, transport, host.id, cloudOrigin ?? '', cloudSession ?? '',
      join(opts.dataDir, 'windows-cloud-launch.json'), fetch, cloudRecoveryOnly,
      ctx.updatePreparation, ownerGrantStorage, member, cloudAcs, fileBinding,
      hostedPi) : undefined;
  if (ownerGrantStorage && cloudLaunch && !cloudRecoveryOnly) {
    ctx.cloudLaunchGrant = request => cloudLaunch.ownerGrant(request);
    ctx.cloudLaunchWorkspaces = {
      available: () => cloudLaunch.hasWorkspaceSession(),
      directory: () => cloudLaunch.workspaceDirectory(),
      propose: (device, body) => cloudLaunch.proposeScopes(device, body),
      proposal: proposalId => cloudLaunch.proposalStatus(proposalId),
      proposals: () => cloudLaunch.proposalDirectory(),
      resolve: (proposalId, approve) => cloudLaunch.resolveProposal(proposalId, approve),
    };
  }
  const scheduler = ctx.localSchedules;
  if (cloudLaunch && scheduler) {
    ctx.scheduleOwnership = (ruleId, request) => cloudLaunch.transferSchedule(scheduler, ruleId, request);
    ctx.scheduleOwnershipDirectory = () => cloudLaunch.scheduleOwnershipDirectory(scheduler);
  }
  if (memberCluster && ctx.xagt) {
    ctx.xagtOfflineOrigin = new OfflineOrigin(store, transport, memberCluster);
    ctx.xagtOfflineTarget = new OfflineTargetService({ store, transport, memberCluster });
    if (localTasks) ctx.xagtControl = new ControlMcp({ store, local: localTasks, auth: devices,
      membership: () => memberCluster.delegationIdentity(), storeKey: () => opts.storeKey });
    if (ctx.workHandoffs && localTasks) {
      memberCluster.handoffSigningKey(host.id, () => ctx.workHandoffs!.publicSigningKey());
      const handoffUpstream = ctx.acsHandoffBridge ? agentUpstream : undefined;
      ctx.xagtHandoff = new HandoffMcp({ store, handoffs: ctx.workHandoffs, auth: devices,
        local: localTasks, member: memberCluster, storeKey: () => opts.storeKey, hostRef: host.id,
        ...(handoffUpstream === undefined ? {} : { acsSource: {
          round: async (token, sessionId) => handoffUpstream.call(
            await devices.authorize(token, sessionId, 'OBSERVE'), 'GET', `/api/v2/sessions/${sessionId}`, null, undefined),
          remote: async (token, method, tail, body, key, query) => acsHandoff(ctx, {
            method, path: '/personal/v1/work-handoffs' + (tail.length ? `/${tail.join('/')}` : ''),
            query: new URLSearchParams(query ?? ''), rawQuery: query ?? null, body, clientIp: '127.0.0.1',
            ...(key == null ? {} : { idempotencyKey: key, idempotencyKeyCount: 1 }),
          }, token, await devices.authenticate(token)),
        } }),
      });
    }
  }
  return { ctx, store, devices, localTasks, inbox, config, cliSupervisor, cloudLaunch, memberCluster: directoryCluster,
    memberRelay, hostedModel,
    ...(hostedFiles ? { hostedFiles: { server: hostedFiles.server, port: hostedFilePort } } : {}),
    xagtOfflineOrigin: ctx.xagtOfflineOrigin, xagtOfflineTarget: ctx.xagtOfflineTarget };
}

export async function loadHostTerminal(localCliOnly: boolean, cwd = homedir()): Promise<GatewayContext['hostTerminal']> {
  if (!localCliOnly || env('DEVICE_GATEWAY_HOST_TERMINAL') !== '1') return;
  try {
    // Windows ships the PTY driver and its native dependencies in cli-bridge.
    const path = env('DEVICE_GATEWAY_WINDOWS_LINK') === '1'
      ? '../cli-bridge/adapters/terminal/session.mjs'
      : './adapters/terminal/session.mjs';
    const driver = await import(new URL(path, import.meta.url).href);
    const runtime: NonNullable<GatewayContext['hostTerminal']> = driver.terminalSessions(cwd, fail);
    runtime.start();
    return runtime;
  } catch {
    console.warn('Host terminal runtime unavailable');
  }
}

// ---------------------------------------------------------------------------
// main() — never log secrets (tokens, keys, secrets stay out of stdout).
// ---------------------------------------------------------------------------

export async function main(): Promise<void> {
  if (process.argv[2] === '--account-usage') {
    const { desktopAccountUsage } = await import('./desktop-account-usage.js');
    process.stdout.write(JSON.stringify(await desktopAccountUsage()));
    return;
  }
  const updateMarker = env('DEVICE_GATEWAY_STARTUP_UPDATE_FILE');
  const readUpdateMarker = (): string | undefined => {
    if (!updateMarker) return undefined;
    try {
      return readFileSync(updateMarker, 'utf8').trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  };
  const operationId = readUpdateMarker();
  if (operationId !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(operationId)) {
    configError('CONFIG_INVALID', 'invalid installation operation marker');
  }
  const opts = readEnvConfig();
  mkdirSync(opts.dataDir, { recursive: true });
  const built = buildContext(opts);
  const terminal = await loadHostTerminal(opts.localCliOnly === true);
  if (terminal) built.ctx.hostTerminal = terminal;
  const startup = operationId === undefined ? undefined : { operationId, ready: false };
  if (startup) {
    if (!built.ctx.updatePreparation) configError('CONFIG_INVALID', 'installation check requires a local gateway');
    built.ctx.startupUpdate = startup;
  }

  const phoneServer = createGatewayListener({
    tls: { key: opts.tls.key, cert: opts.tls.cert, ...(opts.tls.ca !== undefined ? { ca: opts.tls.ca } : {}) },
    ctx: built.ctx,
    bind: opts.bind,
    port: opts.port,
    ...(opts.maxRawBody !== undefined ? { maxRawBody: opts.maxRawBody } : {}),
  });
  const ownerServer = createOwnerListener({
    ctx: built.ctx,
    ownerToken: opts.ownerToken,
    ownerClientToken: opts.ownerClientToken,
    bind: opts.ownerBind,
    port: opts.ownerPort,
    ...(opts.maxRawBody !== undefined ? { maxRawBody: opts.maxRawBody } : {}),
  });
  const relayServer = opts.relayPort === undefined ? undefined : createRelayListener({
    tls: { key: opts.tls.key, cert: opts.tls.cert, ...(opts.tls.ca !== undefined ? { ca: opts.tls.ca } : {}) },
    ctx: built.ctx,
    port: opts.relayPort,
    ...(opts.maxRawBody !== undefined ? { maxRawBody: opts.maxRawBody } : {}),
  });
  const hooksServer = opts.hooksPort === undefined ? undefined : createHooksListener({
    ctx: built.ctx,
    hooksToken: opts.hooksToken ?? hooksToken(opts.dataDir),
    bind: '127.0.0.1',
    port: opts.hooksPort,
    ...(opts.maxRawBody !== undefined ? { maxRawBody: opts.maxRawBody } : {}),
  });
  const listeners = [
    { server: phoneServer, port: opts.port, bind: opts.bind },
    { server: ownerServer, port: opts.ownerPort, bind: opts.ownerBind },
    ...(built.hostedModel ? [{ ...built.hostedModel, bind: '127.0.0.1' }] : []),
    ...(built.hostedFiles ? [{ ...built.hostedFiles, bind: '127.0.0.1' }] : []),
    ...(relayServer ? [{ server: relayServer, port: opts.relayPort!, bind: '127.0.0.1' }] : []),
    ...(hooksServer ? [{ server: hooksServer, port: opts.hooksPort!, bind: '127.0.0.1' }] : []),
  ];
  const startPhoneEnabled = env('DEVICE_GATEWAY_PHONE_START_DISABLED') !== '1';
  try {
    for (const listener of listeners) {
      if (listener.server === phoneServer && !startPhoneEnabled) continue;
      await new Promise<void>((resolveListen, rejectListen) => {
      listener.server.once('error', rejectListen);
      listener.server.listen(listener.port, listener.bind, () => {
        listener.server.removeListener('error', rejectListen);
        resolveListen();
      });
      });
    }
  } catch (error) {
    await Promise.all(listeners.map(({ server }) => new Promise<void>((resolveClose) => {
      if (!server.listening) return resolveClose();
      server.close(() => resolveClose());
    })));
    built.cloudLaunch?.stop();
    built.ctx.localSchedules?.stop();
    built.ctx.workgroups?.stop();
    void built.ctx.botTasks?.stop();
    built.xagtOfflineOrigin?.stop();
    built.xagtOfflineTarget?.stop();
    built.memberCluster?.stop();
    built.memberRelay?.stop();
    built.store.close();
    throw error;
  }

  let earlyStop: string | undefined;
  let handleStop = (signal: string): void => { earlyStop ??= signal; };
  const stopForTerm = (): void => handleStop('SIGTERM');
  const stopForInterrupt = (): void => handleStop('SIGINT');
  const stopForParent = (): void => handleStop('parent-stdin-closed');
  const watchParent = env('DEVICE_GATEWAY_STOP_ON_STDIN_END') === '1';
  process.on('SIGTERM', stopForTerm);
  process.on('SIGINT', stopForInterrupt);
  if (watchParent) {
    process.stdin.once('end', stopForParent);
    process.stdin.resume();
  }

  if (startup && updateMarker) {
    // All required listeners are bound. Keep requests and background work
    // fenced until the installer commits the program and state transaction.
    startup.ready = true;
    for (let marker = readUpdateMarker(); marker !== undefined && !earlyStop; marker = readUpdateMarker()) {
      if (marker !== startup.operationId) {
        configError('CONFIG_INVALID', 'installation operation changed during startup');
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (earlyStop) {
      // A health process exits while the marker is still present. Never open
      // task intake or start background work just to drain the listeners.
      await Promise.all(listeners.map(({ server }) => new Promise<void>((closed) => {
        server.close(() => closed());
        server.closeAllConnections();
      })));
      built.store.close();
      process.off('SIGTERM', stopForTerm);
      process.off('SIGINT', stopForInterrupt);
      if (watchParent) {
        process.stdin.off('end', stopForParent);
        process.stdin.pause();
      }
      return;
    }
    delete built.ctx.startupUpdate;
  }

  // Master connect switch: the owner can close the phone listener without
  // taking the loopback owner API down with it — Agent Link still manages
  // state while every phone sees the Mac go offline.
  const phoneSockets = new Set<Socket>();
  phoneServer.on('connection', (s) => { phoneSockets.add(s); s.once('close', () => phoneSockets.delete(s)); });
  phoneServer.on('secureConnection', (s) => { phoneSockets.add(s); s.once('close', () => phoneSockets.delete(s)); });
  let phoneEnabled = startPhoneEnabled;
  let changeLink = Promise.resolve();
  built.ctx.link = {
    phoneEnabled: () => phoneEnabled,
    setPhoneEnabled: (on) => {
      const change = changeLink.then(async () => {
        if (on === phoneEnabled) return;
        if (on) {
          await new Promise<void>((resolveListen, rejectListen) => {
            phoneServer.once('error', rejectListen);
            phoneServer.listen(opts.port, opts.bind, () => {
              phoneServer.removeListener('error', rejectListen);
              resolveListen();
            });
          });
        } else {
          for (const s of phoneSockets) s.destroy();
          if (phoneServer.listening) await new Promise<void>((r) => phoneServer.close(() => r()));
        }
        phoneEnabled = on;
      });
      changeLink = change.catch(() => {});
      return change;
    },
  };

  // Java: scheduleWithFixedDelay(scanAll, 5, 15, SECONDS) — first scan after
  // 5s, then a fixed 15s delay measured after each scan completes.
  let scanTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleScan = (delay: number): void => {
    scanTimer = setTimeout(() => {
      void (async () => {
        try {
          await built.inbox.scanAll();
        } catch {
          // Java swallows scan failures per round.
        }
        scheduleScan(15_000);
      })();
    }, delay);
    scanTimer.unref();
  };
  scheduleScan(5_000);

  const address = phoneServer.address();
  const boundPort = typeof address === 'object' && address !== null ? address.port : opts.port;
  const ownerAddress = ownerServer.address();
  const boundOwnerPort = typeof ownerAddress === 'object' && ownerAddress !== null
    ? ownerAddress.port : opts.ownerPort;
  console.log(JSON.stringify({
    listener: 'device-gateway',
    bind: opts.bind,
    port: boundPort,
    owner: { bind: opts.ownerBind, port: boundOwnerPort },
    ...(relayServer ? { relay: { bind: '127.0.0.1', port: opts.relayPort } } : {}),
    ...(hooksServer ? { hooks: { bind: '127.0.0.1', port: opts.hooksPort } } : {}),
    fingerprint: opts.tls.fingerprints.certSha256,
    localTasks: built.localTasks !== undefined,
    acs: built.ctx.acs !== undefined,
    ownerApi: true,
    cliSupervisor: built.cliSupervisor !== undefined,
  }));

  // OC-G: scan + spawn detected local-CLI bridges now that the HTTPS listener
  // accepts traffic; bridge rows land in the live connection registry.
  if (built.cliSupervisor !== undefined) {
    void built.cliSupervisor.start();
  }
  built.cloudLaunch?.start();
  built.ctx.localSchedules?.start();
  built.ctx.workgroups?.start();
  built.ctx.botTasks?.start();
  built.xagtOfflineOrigin?.start();
  built.xagtOfflineTarget?.start();
  built.memberCluster?.start();
  built.memberRelay?.start();
  const handoffProgress = built.ctx.nativeLocalHandoffs ? setInterval(() => {
    if (built.ctx.updatePreparation?.preparing) return;
    const finish = built.ctx.updatePreparation?.admit();
    void Promise.resolve(built.ctx.workHandoffs?.advanceConfirmedLocalHandoffs?.()).catch(() => {
      console.error(JSON.stringify({ listener: 'device-gateway', action: 'handoff-background', state: 'ERROR' }));
    }).finally(() => finish?.());
  }, 1000) : undefined;
  handoffProgress?.unref();

  // Bonjour advertisement — phones discover this host as "_agentlink._tcp".
  // The advert is public discovery facts only; pairing still needs owner
  // approval (discovery requests land PENDING). Opt out via env.
  const altsTxt = (origins: string[]): string | undefined =>
    origins.length === 0 ? undefined : origins.map((o) => new URL(o).host).join(',');
  // Multi-homed hosts (VMware/Hyper-V adapters enumerate before Wi-Fi) need
  // an explicit dial address for the Bonjour A record; without it the advert
  // announces whichever interface the OS listed first — often undialable.
  const advertiseIp = env('DEVICE_GATEWAY_ADVERTISE_IP');
  if (advertiseIp !== undefined && (isIP(advertiseIp) !== 4)) {
    configError('CONFIG_INVALID', 'DEVICE_GATEWAY_ADVERTISE_IP must be an IPv4 literal');
  }
  const mdns = env('DEVICE_GATEWAY_MDNS') === '0'
    ? { stop: () => {}, update: () => {} }
    : startMdns({
      instance: env('DEVICE_GATEWAY_MDNS_NAME') ?? hostname(),
      port: boundPort,
      address: advertiseIp ?? opts.bind,
      txt: {
        v: '1',
        host: built.config.personalHostId ?? '',
        store: built.config.storeId,
        cert: opts.tls.fingerprints.certSha256,
        ...((opts.alternateOrigins ?? []).length === 0 ? {}
          : { alts: altsTxt(opts.alternateOrigins ?? []) }),
      },
      log: (event, fields) => console.log(JSON.stringify({ listener: 'mdns', event, ...fields })),
    });

  // Live-network refresh: DHCP leases move and the tailnet joins/leaves
  // without a gateway restart. Recomputing keeps fresh invites, the host
  // view, and the mDNS alternates honest so late Tailscale setups still
  // reach already-paired phones.
  let currentAlternates = [...(opts.alternateOrigins ?? [])];
  const refreshNetwork = (force = false): void => {
    try {
      const origins = alternateOriginList(boundPort);
      if (!force && origins.join('|') === currentAlternates.join('|')) return;
      currentAlternates = origins;
      built.devices.setAlternateOrigins(origins);
      built.memberRelay?.originsChanged();
      mdns.update({
        // Only an explicit pin overrides the per-interface A record —
        // refreshing with lan[0] would re-pin to whatever enumerates first
        // (on this machine: a VMware host-only subnet phones cannot dial).
        ...(advertiseIp !== undefined ? { address: advertiseIp } : {}),
        txt: { alts: altsTxt(origins) ?? '' },
      });
    } catch { /* interface flap mid-scan — retry next round */ }
  };
  const networkEvent = (message: unknown): void => {
    if (message === 'link-network-changed') refreshNetwork(true);
  };
  if (linkHost() && process.connected) process.on('message', networkEvent);
  const refreshAlternates = setInterval(() => refreshNetwork(), linkHost() ? 5_000 : 30_000);
  refreshAlternates.unref();

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(JSON.stringify({ listener: 'device-gateway', signal, action: 'shutdown' }));
    if (scanTimer !== undefined) clearTimeout(scanTimer);
    clearInterval(refreshAlternates);
    process.off('message', networkEvent);
    if (handoffProgress) clearInterval(handoffProgress);
    built.cloudLaunch?.stop();
    built.ctx.localSchedules?.stop();
    built.ctx.workgroups?.stop();
    void built.ctx.botTasks?.stop();
    built.xagtOfflineOrigin?.stop();
    built.xagtOfflineTarget?.stop();
    built.memberCluster?.stop();
    built.memberRelay?.stop();
    mdns.stop();
    let pending = listeners.length;
    const done = (): void => {
      if (--pending === 0) {
        void built.cliSupervisor?.stop();
        built.store.close();
        process.exit(0);
      }
    };
    for (const { server } of listeners) server.close(done);
    setTimeout(() => process.exit(1), 5_000).unref();
  };
  handleStop = shutdown;
  if (earlyStop) shutdown(earlyStop);
}

const isMain = process.argv[1] !== undefined
  && (process.argv[1].endsWith('device-gateway.mjs') || process.argv[1].endsWith('gateway-main.js'));

if (isMain) {
  // Node's default for unhandled rejection is process death; a supervised
  // long-lived connector must survive transient async faults instead. Log to
  // a file (Host drains but does not persist stdout/stderr) and keep running.
  const crashLog = join(
    process.env.DEVICE_GATEWAY_DATA_DIR ?? join(process.env.LOCALAPPDATA ?? '.', 'Steercrew', 'AgentLink'),
    'gateway-fatal.log',
  );
  const logCrash = (kind: string) => (error: unknown) => {
    try {
      appendFileSync(crashLog, `${new Date().toISOString()} ${kind} ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    } catch { /* logging must never throw */ }
  };
  process.on('unhandledRejection', logCrash('REJECTION'));
  process.on('uncaughtException', logCrash('EXCEPTION'));
  main().catch((error: unknown) => {
    const code = error instanceof GatewayError ? error.code
      : error instanceof Error && 'code' in error ? String((error as Error & { code?: unknown }).code)
        : 'CONFIG_INVALID';
    console.error(JSON.stringify({ fatal: code, detail: error instanceof Error ? error.message : String(error) }));
    process.exit(1);
  });
}
