import { approved, delegatedEngine, directory } from './phone-directories.js';
import { readFileSync } from 'node:fs';
import { fail, isRecord } from './protocol.js';
import { createHash, randomUUID } from 'node:crypto';

// Transient mailbox shared by the two listeners of a single gateway.
// Durable groups and decisions belong to Link. Restart drops pending writes.
type Row = { delegated:true, device:string, id:string, state:string, expires:number, request:Record<string,unknown> };
// Separate, short-lived owner notifications. No paths, engines or grants are accepted.
const accessInbox = new WeakMap<object, Map<string,number>>();
export function requestDirectoryAccess(key:object, device:string, body:unknown) {
  if (!isRecord(body) || body.operation !== 'requestAccess' || Object.keys(body).length !== 1)
    fail('INVALID_REQUEST',400);
  const inbox=accessInbox.get(key);
  if (!inbox) fail('OPERATION_NOT_ALLOWED',403);
  if ((inbox.get(device) ?? 0) <= Date.now()) inbox.set(device,Date.now()+300000);
  return {state:'PENDING',expires:inbox.get(device)};
}
// Only hosts that implement deferred registration can accept these requests.
const deferred = new WeakSet<object>();
export function projectOperation(request:Record<string,unknown>):boolean {
  return request.operation==='organize' || request.operation==='prepare' ||
    (request.operation==='remove' && Array.isArray(request.engines) && request.engines.length===0);
}
function stillValid(device:string,request:Record<string,unknown>) {
  // Only legacy save requests used a directory as an execution grant.
  return projectOperation(request) || approved(device,request);
}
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
  if(current && ['PENDING','SYNCING'].includes(current.state) && !stillValid(device,current.request)) current.state='REJECTED';
  if (body === undefined) {
    const catalog=catalogs.get(key)?.[device];
    const groups=Array.isArray(catalog)?catalog.filter(row=>isRecord(row) && (!row.delegated || row.operation==='organize' || approved(device,row))):[];
    return {...(current ?? {state:'IDLE'}),groups,...(deferred.has(key) ? {onDemand:true} : {})};
  }
  if (!isRecord(body)) fail('INVALID_REQUEST',400);
  const {name, paths, engines, group, operation, requestId} = body;
  const metadata = operation==='organize' || (operation==='remove' && Array.isArray(engines) && engines.length===0);
  if (projectOperation(body) && (!deferred.has(key) || group==='system-default'))
    fail('OPERATION_NOT_ALLOWED',403);
  const clean = (s:unknown,n:number) => typeof s === 'string' && s.trim().length > 0 && s.length <= n && !/[\p{Cc}\p{Cf}]/u.test(s);
  if (!clean(requestId,80) || !clean(group,80) || !clean(name,80)
      || (operation!=='save' && operation!=='remove' && operation!=='organize' && operation!=='prepare')
      || !Array.isArray(paths) || !paths.length || paths.length>12 || !paths.every(p=>clean(p,1024) &&
          (p.startsWith('/') || (process.platform === 'win32' && /^[a-z]:[\\/]/i.test(p))))
      || new Set(paths).size !== paths.length
      || !Array.isArray(engines) || (metadata ? engines.length!==0 : !engines.length)
      || !engines.every(delegatedEngine)
      || paths.length * engines.length>32) fail('INVALID_REQUEST',400);
  if (operation==='prepare') {
    const entries=catalogs.get(key)?.[device];
    if (paths.length!==1 || engines.length!==1 || !Array.isArray(entries) ||
        !entries.some(g=>isRecord(g) && g.group===group && g.operation==='organize' &&
          Array.isArray(g.paths) && g.paths.includes(paths[0]))) fail('DEVICE_SCOPE_DENIED',403);
  }
  const request={requestId,operation,name,paths,engines,group};
  if (current && current.request.requestId===requestId) {
    if (JSON.stringify(current.request)!==JSON.stringify(request)) fail('IDEMPOTENCY_PAYLOAD_MISMATCH',409);
    return current;
  }
  if (current?.state==='PENDING'||current?.state==='SYNCING') fail('WORKSPACE_PENDING',409);
  const row:Row = {device,delegated:true,id:randomUUID(),state:'PENDING',expires:Date.now()+300000,
    request};
  rows.set(device,row);
  return row;
}
export function workspaceOwner(key:object, body?:unknown) {
  const rows=box(key);
  if(body===undefined) {
    for(const row of rows.values()) {
      if(row.state==='PENDING' && !stillValid(row.device,row.request)) row.state='REJECTED';
    }
    const inbox=accessInbox.get(key);
    if(inbox) for (const [device,expires] of inbox) if(expires<=Date.now()) inbox.delete(device);
    return {requests:[...rows.values()].filter(r=>r.state==='PENDING'),
      ...(inbox?.size ? {accessRequests:[...inbox.keys()]} : {})};
  }
  if(isRecord(body) && isRecord(body.catalogs)) {
    if (body.directoryRequests===true && !accessInbox.has(key)) accessInbox.set(key,new Map());
    if (body.onDemand===true) deferred.add(key); else deferred.delete(key);
    catalogs.set(key,body.catalogs);
    if (body.synced === true) {
      for (const row of rows.values()) {
        if (row.state !== 'SYNCING') continue;
        const groups = body.catalogs[row.device];
        const current = Array.isArray(groups) && groups.find(
          item => isRecord(item) && item.group === row.request.group);
        if (row.request.operation==='prepare') {
          if (current?.requestId===row.request.requestId && current?.preparedReady===true) row.state='APPLIED';
          continue;
        }
        if (row.request.operation === 'remove' ? !current : current?.ready === true &&
            current.requestId === row.request.requestId) {
          row.state = 'APPLIED';
        }
      }
    }
    return {ok:true};
  }
  if(!isRecord(body) || typeof body.device!=='string') fail('INVALID_REQUEST',400);
  if (body.operation==='acknowledgeAccess') {
    accessInbox.get(key)?.delete(body.device);
    return {ok:true};
  }
  const row=rows.get(body.device);
  if(!row || row.id!==body.id || row.state!=='PENDING') fail('NOT_FOUND',404);
  row.state=String(body.state);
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

// Close the interval between a local policy edit and the next Link catalog sync.
// Unmanaged host projects keep their normal grant semantics.
export function workspaceAllowed(device:string, backend:string, project:string, engine:string):boolean {
  const file=process.env.DEVICE_GATEWAY_PHONE_GROUPS;
  if (!file) return true;
  try {
    const book=JSON.parse(readFileSync(file,'utf8'));
    if (!Array.isArray(book.restricted)) return false;
    if (!book.restricted.includes(project)) return true;
    const windows=Array.isArray(book.groups);
    const groups=windows ? book.groups : book.groups[device] ?? [];
    return groups.some((group:Record<string,unknown>)=>{
      if (!Array.isArray(group.paths) || !Array.isArray(group.engines)) return false;
      if (group.operation==='organize') {
        const prepared=group.prepared;
        if (group.delegated!==true || !isRecord(prepared) || (windows && group.device!==device)) return false;
        return group.paths.some(path=>typeof path==='string' && Array.isArray(prepared[path]) &&
          prepared[path].includes(engine) &&
          'workspace-'+createHash('sha256').update(engine+'\0'+path).digest('hex').slice(0,10)===project &&
          directory(path));
      }
      if (!group.engines.includes(engine)) return false;
      if (windows) {
        if(group.device!==device || !Array.isArray(group.grants) ||
          !group.grants.some(s=>s.backendStoreId===backend && s.projectId===project && s.engineId===engine)) return false;
      } else if(!group.paths.some(path=>'workspace-'+createHash('sha256').update(engine+'\0'+path).digest('hex').slice(0,10)===project)) return false;
      return group.delegated!==true || approved(device,group);
    });
  } catch(error) { return (error as NodeJS.ErrnoException).code==='ENOENT'; }
}
