import { readFileSync } from 'node:fs';
import { fail, isRecord } from './protocol.js';
import { randomUUID } from 'node:crypto';

// Transient mailbox shared by the two listeners of a single gateway.
// Durable groups and decisions belong to Link. Restart drops pending writes.
type Row = { device:string, id:string, state:string, expires:number, request:Record<string,unknown>, waitForCatalog?:boolean };
const catalogs = new WeakMap<object,Record<string,unknown>>();
const boxes = new WeakMap<object, Map<string,Row>>();
function box(key:object) {
  let rows = boxes.get(key);
  if (!rows) boxes.set(key, rows = new Map());
  for (const [k,v] of rows) if(v.expires <= Date.now()) rows.delete(k);
  return rows;
}
export function workspacePhone(key:object, device:string, body?:unknown) {
  const rows = box(key);
  const current = rows.get(device);
  if (body === undefined) return {...(current ?? {state:'IDLE'}),groups:catalogs.get(key)?.[device] ?? []};
  if (!isRecord(body)) fail('INVALID_REQUEST',400);
  const {name, paths, engines, group, operation, requestId} = body;
  const clean = (s:unknown,n:number) => typeof s === 'string' && s.trim().length > 0 && s.length <= n && !/[\p{Cc}\p{Cf}]/u.test(s);
  if (!clean(requestId,80) || !clean(group,80) || !clean(name,80)
      || (operation!=='save' && operation!=='remove')
      || !Array.isArray(paths) || !paths.length || paths.length>12 || !paths.every(p=>clean(p,1024) &&
          (p.startsWith('/') || (process.platform === 'win32' && /^[a-z]:[\\/]/i.test(p))))
      || !Array.isArray(engines) || !engines.length || engines.length>4
      || !engines.every(e=>['claude','codex','claude-desktop','codex-desktop'].includes(e))
      || paths.length * engines.length>32) fail('INVALID_REQUEST',400);
  if (current && current.request.requestId===requestId) return current;
  if (current?.state==='PENDING') fail('WORKSPACE_PENDING',409);
  const row = {device,id:randomUUID(),state:'PENDING',expires:Date.now()+300000,
    request:{requestId,operation,name,paths,engines,group}};
  rows.set(device,row);
  return row;
}
export function workspaceOwner(key:object, body?:unknown) {
  const rows=box(key);
  if(body===undefined) return {requests:[...rows.values()].filter(r=>r.state==='PENDING')};
  if(isRecord(body) && isRecord(body.catalogs)) {
    catalogs.set(key,body.catalogs);
    if (body.synced === true) {
      for (const row of rows.values()) {
        if (row.state !== 'SYNCING') continue;
        const groups = body.catalogs[row.device];
        const current = Array.isArray(groups) && groups.find(
          item => isRecord(item) && item.group === row.request.group);
        if (row.request.operation === 'remove' ? !current : current?.ready === true) {
          row.state = 'APPLIED';
        }
      }
    }
    return {ok:true};
  }
  if(!isRecord(body) || typeof body.device!=='string') fail('INVALID_REQUEST',400);
  const row=rows.get(body.device);
  if(!row || row.id!==body.id || row.state!=='PENDING') fail('NOT_FOUND',404);
  row.state=String(body.state);
  if (body.waitForCatalog === true) row.waitForCatalog = true;
  return {ok:true};
}

// Automatic pairing must never inherit directories approved for another phone.
export function privateWorkspaceIds():Set<string> {
  const file = process.env.DEVICE_GATEWAY_PHONE_GROUPS;
  if (!file) return new Set();
  try {
    const book = JSON.parse(readFileSync(file,'utf8'));
    if (!Array.isArray(book.restricted)) fail('INVALID_SCOPE',409);
    return new Set<string>(book.restricted);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code==='ENOENT') return new Set();
    fail('INVALID_SCOPE',409);
  }
}
