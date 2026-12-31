import {createHash, randomUUID} from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { opendir, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, normalize, parse, relative, sep } from 'node:path';
import { fail, isRecord } from './protocol.js';

type Root = {path:string; engines:string[]; exclude:string[]; create:boolean; system:boolean; remark?:string; browseOnly?:boolean; queryOnly?:boolean};
const blocked = new Set(['node_modules','build','target','dist','deriveddata','vendor','__pycache__','pods']);
const deny = ():never => fail('DEVICE_SCOPE_DENIED',403);
export const delegatedEngine = (engine:unknown):engine is string => typeof engine === 'string' &&
  (['codex','claude','codex-desktop','claude-desktop','grok','devin'].includes(engine) || /^acp-[a-z0-9][a-z0-9-]{0,60}$/.test(engine));
function safeSegment(name:string) {
  return !!name && !name.startsWith('.') && !blocked.has(name.toLowerCase())
    && !/[\\/:*?"<>|\p{Cc}\p{Cf}]/u.test(name) && !/[. ]$/.test(name);
}
export function directory(path:string) {
  try {
    const stat=lstatSync(path);
    return stat.isDirectory() && !stat.isSymbolicLink() && realpathSync.native(path)===path;
  } catch { return false; }
}
// Link writes this policy locally. Never take a grant, exclusion list or engine
// allowance from a phone. An absent/malformed policy means no delegation.
export function rootsFor(device:string):Root[] {
  const file=process.env.DEVICE_GATEWAY_PHONE_GROUPS;
  if(!file) return [];
  try {
    const policies=JSON.parse(readFileSync(file+'.roots.json','utf8'));
    if(!Object.hasOwn(policies,device)) return [];
    return policies[device].filter((root:Root)=>isAbsolute(root.path)
      && root.path!==homedir() && root.path!==parse(root.path).root && directory(root.path)
      && Array.isArray(root.engines) && (root.engines.length || root.browseOnly===true || root.queryOnly===true) && root.engines.every(delegatedEngine)
      && Array.isArray(root.exclude) && root.exclude.every(e=>typeof e==='string')
      && typeof root.create==='boolean' && typeof root.system==='boolean')
      .map((root:Root)=>root.browseOnly ? {...root,engines:[],create:false} : root);
  } catch { return []; }
}
function under(root:Root,path:string) {
  if(path===root.path) return true;
  const rel=relative(root.path,path);
  if(!rel || isAbsolute(rel) || rel.split(sep).some(part=>!safeSegment(part))) return false;
  return !root.exclude.some(e=>{
    const item=e.toLowerCase().replaceAll('\\','/');
    const name=rel.toLowerCase().replaceAll('\\','/');
    return name===item || name.startsWith(item+'/') || name.split('/').includes(item);
  });
}
function resolveRoot(roots:Root[], path:string, engines:string[]=[]) {
  if(!isAbsolute(path) || normalize(path)!==path || !directory(path)) return deny();
  const root=roots.find(r=>under(r,path) && engines.every(e=>r.engines.includes(e)));
  if(!root) return deny();
  for(let current=path;current!==root.path;current=dirname(current)) {
    if(current===dirname(current) || !directory(current)) return deny();
  }
  return root;
}
export function selectableDirectory(roots:Root[],path:unknown):boolean {
  if(typeof path!=='string') return false;
  try {
    const root=resolveRoot(roots,path);
    return !root.system && !root.browseOnly;
  } catch { return false; }
}
export function approved(device:string,request:Record<string,unknown>) {
  const roots=rootsFor(device);
  if(!roots.length || !Array.isArray(request.paths) || !request.paths.length ||
     !Array.isArray(request.engines) || !request.engines.length) return false;
  try {
    for(const path of request.paths) resolveRoot(roots.filter(r=>!r.queryOnly),path,request.engines);
    return true;
  } catch { return false; }
}

const cache=new Map<string,{at:number,mtime:number,children:string[]}>();
let creationRevision=0;
async function children(path:string) {
  const mtime=statSync(path).mtimeMs;
  const entry=cache.get(path);
  if(entry && entry.mtime===mtime && Date.now()-entry.at<30000) return entry.children;
  const revision=creationRevision;
  const names:string[]=[];
  for await(const item of await opendir(path)) {
    if(item.isDirectory() && !item.isSymbolicLink() && safeSegment(item.name)) names.push(item.name);
    if(names.length>=4096) break;
  }
  names.sort();
  // A concurrent mkdir may have invalidated this in-flight directory scan.
  if(revision!==creationRevision) return names;
  if(cache.size>=512) cache.delete(cache.keys().next().value!);
  cache.set(path,{at:Date.now(),mtime,children:names});
  return names;
}
type Node = {path:string,root:Root,depth:number,index:number,mtime?:number,names?:string[]};
const pages = new Map<string,{signature:string,expires:number,queue:Node[]}>();
export const policyVersion=(roots:Root[])=>createHash('sha256').update(JSON.stringify(roots)).digest('hex');
const running=new Set<string>();
export async function browse(device:string,body:Record<string,unknown>) {
  const roots=rootsFor(device);
  if(!roots.length) return deny();
  if(running.has(device)) return fail('DIRECTORY_BUSY',409);
  const query=typeof body.query==='string'?body.query.trim().toLowerCase():'';
  if(query.length>120) return deny();
  const base=typeof body.path==='string'?body.path:'';
  const root=base?resolveRoot(roots,base):undefined;
  if(body.operation==='mkdir') {
    const name=body.name;
    if(!root?.create || typeof name!=='string' || name.length>80 || !safeSegment(name)) return deny();
    const path=join(base,name);
    if(!under(root,path)) return deny();
    try { await mkdir(path,{mode:0o700}); } catch { return fail('DIRECTORY_UNAVAILABLE',409); }
    // Windows can report the same parent mtime across successive creations.
    creationRevision++;
    cache.delete(base);
    resolveRoot(roots,path);
    return {created:path,engines:root.engines};
  }
  running.add(device);
  try {
    const version=policyVersion(roots);
    const signature=JSON.stringify([device,version,base,query]);
    for(const [key,page] of pages) if(page.expires<Date.now()) pages.delete(key);
    const cursor=body.cursor;
    const page=typeof cursor==='string'?pages.get(cursor):undefined;
    if(cursor!==undefined && page?.signature!==signature) return fail('DIRECTORY_PAGE_EXPIRED',409);
    if(typeof cursor==='string') pages.delete(cursor);
    const queue:Node[]=page?.queue ?? roots.filter(r=>!base||r===root).map(r=>({path:base||r.path,root:r,depth:0,index:0}));
    const items:{path:string,engines:string[]}[]=[];
    let remaining=3000, limited=false;
    const deadline=Date.now()+1500;
    outer:while(queue.length && remaining-->0 && Date.now()<deadline) {
      const node=queue[0]!;
      if(!directory(node.path)) { queue.shift(); continue; }
      let names:string[],mtime:number;
      try { mtime=statSync(node.path).mtimeMs; names=await children(node.path); }
      catch { queue.shift(); continue; }
      if(node.mtime!==undefined && node.mtime!==mtime) return fail('DIRECTORY_PAGE_EXPIRED',409);
      // Only a partially scanned directory carries a position into a sorted list.
      const previous=node.names;
      if(previous && previous!==names && (previous.length!==names.length || previous.some((name,i)=>names[i]!==name)))
        return fail('DIRECTORY_PAGE_EXPIRED',409);
      node.mtime=mtime;
      node.names=names;
      if(names.length>=4096) limited=true;
      while(node.index<names.length) {
        if(--remaining<0 || Date.now()>deadline || items.length>=100) break outer;
        if (remaining%64===0) await new Promise<void>(resume=>setImmediate(resume));
        const path=join(node.path,names[node.index++]!);
        if(!under(node.root,path) || !directory(path)) continue;
        if(!query || relative(node.root.path,path).toLowerCase().includes(query)) items.push({path,engines:node.root.engines,...(node.root.queryOnly ? {queryOnly:true} : {})});
        if(query && node.depth<8) {
          if(queue.length<8192) queue.push({path,root:node.root,depth:node.depth+1,index:0});
          else limited=true;
        }
      }
      queue.shift();
    }
    if(version!==policyVersion(rootsFor(device))) return deny();
    const nextCursor=queue.length?randomUUID():undefined;
    if(nextCursor) {
      if(pages.size>=16) pages.delete(pages.keys().next().value!);
      pages.set(nextCursor,{signature,expires:Date.now()+120000,queue});
    }
    return {items,truncated:!!nextCursor || limited,nextCursor,policyVersion:version};
  } finally { running.delete(device); }
}
