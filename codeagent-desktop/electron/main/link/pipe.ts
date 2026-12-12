import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createConnection } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';

const maxFrame = 131072;
export interface HostRequest {
  operation: 'managedAgents' | 'localUsage' | 'agentSessionList' | 'agentSessionTranscript' | 'agentSessionSend'
    | 'piApprovalPhones' | 'sagePiStatus' | 'startSagePi' | 'sagePiModel' | 'sagePiMemberModels' | 'configureSagePi'
    | 'studioMember' | 'memberLogin' | 'studioBots' | 'devices' | 'studioSchedules' | 'studioBotCreate' | 'studioScheduleCreate' | 'studioSchedulePause'
    | 'agentWorkbenchCompose' | 'agentWorkbenchFiles' | 'agentWorkbenchExtensions' | 'agentWorkbenchAttach'
    | 'agentWorkbenchProviderCompose' | 'agentWorkbenchProviderReceipt'
    | 'agentWorkbenchCapabilities' | 'agentWorkbenchSend' | 'agentWorkbenchRun' | 'agentWorkbenchReview' | 'agentWorkbenchAction'
    | 'memberCancel' | 'piModelPresets' | 'piModelPresetSave' | 'piModelPresetDelete' | 'piModelSelect' | 'piModelRuntime';
  id?: string;
  args?: Record<string, unknown>;
}

// Keep this derivation in sync with AgentLink.Contracts/LinkProtocol.cs.
export function linkInstance(sid: string, root: string): string {
  return createHash('sha256').update(sid + '\n' + path.win32.resolve(root).toUpperCase().replace(/\\+$/, ''))
    .digest('hex').slice(0, 24).toUpperCase();
}

async function currentInstance(): Promise<string> {
  if (process.platform !== 'win32') throw new Error('WINDOWS_REQUIRED');
  const local = process.env.LOCALAPPDATA;
  if (!local || !process.env.SystemRoot) throw new Error('LINK_UNAVAILABLE');
  const whoami = path.join(process.env.SystemRoot, 'System32', 'whoami.exe');
  const { stdout } = await promisify(execFile)(whoami, ['/user', '/fo', 'csv', '/nh'], {windowsHide:true, timeout:3000});
  const sid = stdout.match(/"(S-1-[\d-]+)"\s*$/i)?.[1];
  if (!sid) throw new Error('LINK_UNAVAILABLE');
  const root = process.env.AGENT_LINK_WINDOWS_STATE?.trim() || path.join(local, 'Steercrew', 'AgentLink');
  return linkInstance(sid, root);
}

export function exchange(pipe: string, request: HostRequest): Promise<unknown> {
  const body = Buffer.from(JSON.stringify(request));
  if (body.length > maxFrame) return Promise.reject(new Error('INVALID_REQUEST'));
  const frame = Buffer.alloc(4 + body.length);
  frame.writeUInt32LE(body.length);
  body.copy(frame, 4);
  return new Promise((resolve, reject) => {
    const socket = createConnection(pipe);
    const buffer = Buffer.alloc(maxFrame + 4);
    let used = 0;
    let connected = false;
    const deadline = setTimeout(() => socket.destroy(new Error('LINK_TIMEOUT')), ['agentWorkbenchAttach','studioBotCreate','studioScheduleCreate'].includes(request.operation) ? 120000 : ['studioMember','configureSagePi','sagePiMemberModels'].includes(request.operation) ? 25000 : 10000);
    socket.once('connect', () => {
      connected = true;
      socket.write(frame);
    });
    socket.on('data', (chunk: Buffer) => {
      if (used + chunk.length > buffer.length) { socket.destroy(new Error('LINK_PROTOCOL')); return; }
      chunk.copy(buffer, used);
      used += chunk.length;
      if (used < 4) return;
      const length = buffer.readUInt32LE();
      if (length < 1 || length > maxFrame || used > length + 4) { socket.destroy(new Error('LINK_PROTOCOL')); return; }
      if (used === length + 4) {
        try { resolve(JSON.parse(buffer.toString('utf8', 4, used))); }
        catch { reject(new Error('LINK_PROTOCOL')); }
        socket.destroy();
      }
    });
    socket.on('error', (error: NodeJS.ErrnoException) => {
      // Between accepted clients the .NET Host closes and recreates the only
      // pipe instance. Windows may report either EBUSY or ENOENT in that gap.
      const retryConnect = !connected && (error.code === 'EBUSY' || error.code === 'ENOENT');
      reject(retryConnect ? new Error('LINK_CONNECT_RETRY') : error);
    });
    socket.once('close', () => { clearTimeout(deadline); reject(new Error('LINK_UNAVAILABLE')); });
  });
}

export class LinkHost {
  private instance?: Promise<string>;
  private queue: Promise<unknown> = Promise.resolve();

  identity(): Promise<string> {
    return this.instance ??= currentInstance().catch(error => { this.instance = undefined; throw error; });
  }

  // Host opens one pipe instance. Keep our requests short and serialize them.
  call(request: HostRequest): Promise<unknown> {
    const run = async () => {
      const pipe = '\\\\.\\pipe\\Steercrew.AgentLink.' + await this.identity();
      for (let attempt = 0; ; attempt++) {
        try { return await exchange(pipe, request); }
        catch (error) {
          // Retry only failed connects; never resend a frame after a lost reply.
          if (!(error instanceof Error) || error.message !== 'LINK_CONNECT_RETRY' || attempt >= 4) throw error;
          await new Promise(resolve => setTimeout(resolve, 80 * (attempt + 1)));
        }
      }
    };
    this.queue = this.queue.then(run, run);
    return this.queue;
  }
}
