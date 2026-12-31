import { exact, fail, hashBytes, id, text, type Device } from './protocol';
import type { LocalAuthLike, LocalStoreLike, LocalResult } from './local-tasks';

// A note is private history on this Link, never a task launch. The transcript
// carries only a random handle, not a bearer URL, audio bytes or a local path.
const META = 'voice-note-v1', AUDIO = 'voice-audio-v1';
// Base64 plus metadata must fit a 256 KiB relay request.
const CHUNK = 128 * 1024, MAX = 1_920_044;
interface Note {
  owner: string; member?: string; backend: string; project: string; engine: string;
  size: number; durationMs: number; sha256: string; mediaType: string;
  next: number; updated: number; note: string; launch?: string;
}
type Store = LocalStoreLike & { delete?(kind: string, key: string): void };
function drop(store: Store, m: Note) {
  for (let i = -1; i * CHUNK < m.next; i++) {
    const kind = i === -1 ? META : AUDIO;
    const key = i === -1 ? m.note : m.note + ':' + i;
    if (store.delete) store.delete(kind, key);
    else store.put(kind, key, null);
  }
}
// Called inside the launch ledger transaction. A retry of the same request
// uses the ledger; a second independent launch may not reuse a recording.
export function bindVoiceNote(store: Store, owner: string, backend: string,
    project: string, engine: string, instruction: string, request: string,
    rejected: (key: string) => boolean): void {
  const match = /^\[voice:([a-f0-9]{32}):([0-9]{3,5})\] /.exec(instruction);
  if (!match) return;
  const note = store.get<Note>(META, match[1]!);
  if (!note || note.owner !== owner || note.backend !== backend || note.project !== project ||
      note.engine !== engine || note.durationMs !== Number(match[2]) || note.next !== note.size) {
    fail('VOICE_NOTE_NOT_FOUND', 404);
  }
  if (note.launch && note.launch !== request && !rejected(note.launch)) fail('VOICE_NOTE_ALREADY_SENT', 409);
  store.put(META, note.note, {...note, launch: request});
}

export async function voiceNote(
  store: Store, auth: LocalAuthLike, d: Device, member: string | undefined,
  attested: (owner: string, principal: string) => boolean, token: string,
  backend: string, note: string, action: string, method: string, body: unknown, key: string | null,
): Promise<LocalResult> {
  if (!/^[a-f0-9]{32}$/.test(note) || !d.actions?.includes('OBSERVE')) fail('DEVICE_SCOPE_DENIED', 403);
  const writing = method === 'POST', remove = writing && action === 'delete';
  if (!remove && (!/^(?:[0-9]|1[0-4])$/.test(action) || (!writing && method !== 'GET'))) fail('INVALID_REQUEST', 400);
  const index = Number(action);
  const b = writing ? exact(body, 'requestKey', ...(remove ? [] :
    ['projectId','engineId','size','durationMs','mediaType','sha256','dataBase64'])) : {};
  if (writing && (key !== 'voice-' + note + '-' + action || b.requestKey !== key)) fail('INVALID_REQUEST', 400);
  const prior = store.get<Note>(META, note);
  if (prior && (prior.backend !== backend || (prior.owner !== d.id &&
      (writing || !member || !d.ownerPhone || prior.member !== member || !attested(prior.owner, member))))) {
    fail('VOICE_NOTE_NOT_FOUND', 404);
  }
  if (!prior && (!writing || remove || index !== 0)) fail('VOICE_NOTE_NOT_FOUND', 404);
  const project = prior?.project ?? text(b, 'projectId'), engine = prior?.engine ?? text(b, 'engineId');
  id(project); id(engine);
  const authorized = await auth.authorizeLaunch(token, backend, project, engine);
  if (authorized.id !== d.id || authorized.revision !== d.revision) fail('GRANT_REVISION_CONFLICT', 409);
  return store.transaction(() => {
    const current = store.get<Note>(META, note);
    if (JSON.stringify(current) !== JSON.stringify(prior)) fail('VOICE_NOTE_CHANGED', 409);
    if (remove && current) {
      drop(store, current);
      return {status: 200, body: {deleted: true}};
    }
    const chunk = (i: number) => store.get<string>(AUDIO, note + ':' + i);
    if (!writing && current) {
      if (current.next !== current.size || !chunk(index)) fail('VOICE_NOTE_NOT_FOUND', 404);
      const {size,durationMs,sha256,mediaType} = current;
      return {status: 200, body: {note,size,durationMs,sha256,mediaType,index,dataBase64: chunk(index)}};
    }
    const {size,durationMs,sha256,mediaType,dataBase64} = b;
    if (typeof size !== 'number' || !Number.isInteger(size) || size < 44 || size > MAX ||
        typeof durationMs !== 'number' || !Number.isInteger(durationMs) || durationMs < 200 || durationMs > 61000 ||
        typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256) ||
        (mediaType !== 'audio/wav' && mediaType !== 'audio/mp4') ||
        typeof dataBase64 !== 'string' || dataBase64.length > 4 * Math.ceil(CHUNK / 3)) fail('INVALID_AUDIO', 400);
    const bytes = Buffer.from(dataBase64, 'base64');
    const offset = index * CHUNK;
    if (offset >= size || bytes.length !== Math.min(size - offset, CHUNK) ||
        bytes.toString('base64') !== dataBase64 || (index === 0 && (mediaType === 'audio/wav'
          ? bytes.toString('ascii',0,4) !== 'RIFF' || bytes.toString('ascii',8,12) !== 'WAVE'
          : bytes.toString('ascii',4,8) !== 'ftyp'))) fail('INVALID_AUDIO', 400);
    const now = Date.now();
    if (!current) {
      let reserved = 0;
      for (const row of store.list<Note>(META)) {
        if (!row) continue;
        if (!row.launch && row.updated < now - 86_400_000) drop(store, row);
        else if (row.owner === d.id) reserved += Math.max(row.size, 16384);
      }
      if (reserved + Math.max(size, 16384) > 512 * 1024 * 1024) fail('VOICE_STORAGE_FULL', 413);
    }
    const m: Note = current ?? {owner: d.id, ...(member && d.ownerPhone ? {member} : {}),
      backend,project,engine,size,durationMs,sha256,mediaType,note,next:0,updated:now};
    if (b.projectId !== project || b.engineId !== engine || m.size !== size || m.durationMs !== durationMs ||
        m.sha256 !== sha256 || m.mediaType !== mediaType || offset > m.next ||
        (offset < m.next && chunk(index) !== dataBase64)) fail('VOICE_NOTE_CHANGED',409);
    if (offset === m.next) {
      store.put(AUDIO, note + ':' + index, dataBase64);
      m.next += bytes.length;
      m.updated = now;
      if (m.next === size && hashBytes(Buffer.concat(Array.from({length: index + 1}, (_, i) => Buffer.from(chunk(i)!, 'base64')))) !== sha256) {
        fail('INVALID_AUDIO',400);
      }
      store.put(META, note, m);
    }
    return {status:200,body:{note,index,sha256,complete:m.next === size}};
  });
}
