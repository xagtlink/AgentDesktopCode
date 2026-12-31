import {afterEach,beforeEach,describe,it,expect,vi} from 'vitest';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync,symlinkSync,utimesSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {approved,browse,rootsFor} from '../src/phone-directories.js';
import {createHash} from 'node:crypto';
import {workspaceOwner,workspacePhone,workspaceAllowed,requestDirectoryAccess} from '../src/workspace-groups.js';

describe('per-phone directory delegation',()=>{
  let dir:string,path:string,policy:string;
  beforeEach(()=>{
    dir=realpathSync(mkdtempSync(join(tmpdir(),'link-test-')));
    path=join(dir,'repos');
    for(const name of ['DailyAgent','mobile/DailyUI','private','node_modules','build','.git']) mkdirSync(join(path,name),{recursive:true});
    const file=join(dir,'groups');
    vi.stubEnv('DEVICE_GATEWAY_PHONE_GROUPS',file);
    policy=file+'.roots.json';
    writeFileSync(policy,JSON.stringify({phone:[{path,engines:['codex'],exclude:['private'],create:true,system:false}]}));
  });
  afterEach(()=>{vi.unstubAllEnvs();rmSync(dir,{recursive:true,force:true});});
  it('saves paths without grants and authorizes only the exact prepared pair',()=>{
    const key={}, a=join(path,'DailyAgent'), b=join(path,'mobile');
    const metadata={group:'g',name:'Mixed',operation:'organize',requestId:'one',paths:[a,b],engines:[]};
    const rules=[{path:a,engines:['codex'],exclude:[],create:false,system:false},
                 {path:b,engines:['claude'],exclude:[],create:false,system:false}];
    writeFileSync(policy,JSON.stringify({phone:rules}));
    expect(approved('phone',metadata)).toBe(false);
    expect(approved('other',metadata)).toBe(false);
    expect(()=>workspacePhone(key,'phone',metadata)).toThrow();
    workspaceOwner(key,{catalogs:{},onDemand:true});
    const saved=workspacePhone(key,'phone',metadata);
    expect(saved).toMatchObject({state:'PENDING'});
    const group={...metadata,delegated:true,ready:true,prepared:{[a]:['codex']}};
    workspaceOwner(key,{device:'phone',id:'id' in saved?saved.id:'',state:'APPLIED'});
    workspaceOwner(key,{catalogs:{phone:[group]},onDemand:true});
    expect(workspacePhone(key,'phone')).toMatchObject({groups:[group],onDemand:true});
    const prepare={...metadata,requestId:'two',operation:'prepare',paths:[a],engines:['codex']};
    expect(approved('phone',prepare)).toBe(true);
    expect(approved('phone',{...prepare,paths:[b]})).toBe(false);
    expect(()=>workspacePhone(key,'phone',{...prepare,paths:[a,b]})).toThrow();
    expect(()=>workspacePhone(key,'phone',{...prepare,group:'wrong'})).toThrow();
    expect(workspacePhone(key,'phone',prepare)).toMatchObject({state:'PENDING'});
    const id=(engine:string,dir:string)=>'workspace-'+createHash('sha256').update(engine+'\0'+dir).digest('hex').slice(0,10);
    const first=id('codex',a), second=id('claude',b);
    writeFileSync(process.env.DEVICE_GATEWAY_PHONE_GROUPS!,JSON.stringify({groups:{phone:[group]},restricted:[first,second]}));
    expect(workspaceAllowed('phone','store',first,'codex')).toBe(true);
    expect(workspaceAllowed('phone','store',second,'claude')).toBe(false);
    expect(workspaceAllowed('other','store',first,'codex')).toBe(false);
    writeFileSync(policy,JSON.stringify({phone:[{...rules[0],browseOnly:true},rules[1]]}));
    expect(approved('phone',metadata)).toBe(false);
    expect(workspaceAllowed('phone','store',first,'codex')).toBe(true);
    expect(workspaceOwner(key)).toMatchObject({requests:[{request:prepare}]});
    rmSync(a,{recursive:true});
    symlinkSync(b,a,process.platform === 'win32' ? 'junction' : 'dir');
    expect(workspaceAllowed('phone','store',first,'codex')).toBe(false);
  });
  it('allows discovery without authorizing mkdir or legacy execution',async()=>{
    writeFileSync(policy,JSON.stringify({phone:[{path,engines:[],queryOnly:true,create:false,exclude:[],system:false}]}));
    expect(await browse('phone',{query:'DailyAgent'})).toMatchObject({items:[{path:join(path,'DailyAgent'),engines:[]}]});
    expect(approved('phone',{paths:[path],engines:['codex']})).toBe(false);
    await expect(browse('phone',{operation:'mkdir',path,name:'new'})).rejects.toThrow();
  });
  it('keeps display remarks per device without granting paths by label',()=>{
    writeFileSync(policy,JSON.stringify({phone:[{...rootsFor('phone')[0],remark:'Daily projects',system:true}]}));
    expect(rootsFor('phone')[0]).toMatchObject({remark:'Daily projects',path,system:true});
    expect(rootsFor('other')).toEqual([]);
    expect(approved('phone',{paths:['Daily projects'],engines:['codex']})).toBe(false);
    expect(approved('phone',{paths:[path],engines:['codex']})).toBe(true);
    expect(approved('phone',{paths:[path],engines:['claude']})).toBe(false);
  });
  it.each(['acp-example','devin'])('accepts %s only under its owner-granted directory',engine=>{
    writeFileSync(policy,JSON.stringify({phone:[{...rootsFor('phone')[0],engines:[engine]}]}));
    expect(approved('phone',{paths:[path],engines:[engine]})).toBe(true);
    expect(approved('phone',{paths:[path],engines:['acp-other']})).toBe(false);
    expect(approved('other',{paths:[path],engines:[engine]})).toBe(false);
    expect(approved('phone',{paths:[join(path,'private')],engines:[engine]})).toBe(false);
  });
  it('resumes only the same directory query under the same policy',async()=>{
    for(let i=0;i<205;i++) mkdirSync(join(path,'unit-'+i));
    const first=await browse('phone',{query:'unit-'});
    expect(first.items).toHaveLength(100);
    await expect(browse('phone',{cursor:first.nextCursor,query:'other'})).rejects.toThrow();
    const second=await browse('phone',{cursor:first.nextCursor,query:'unit-'});
    expect(new Set([...first.items!,...second.items!].map(i=>i.path)).size).toBe(200);
    await expect(browse('phone',{cursor:first.nextCursor,query:'unit-'})).rejects.toThrow();
    writeFileSync(policy,JSON.stringify({phone:[{...rootsFor('phone')[0],create:false}]}));
    await expect(browse('phone',{cursor:second.nextCursor,query:'unit-'})).rejects.toThrow();
  });
  it('refreshes after mkdir and expires partial listings even when the directory timestamp is unchanged',async()=>{
    for(let i=0;i<101;i++) mkdirSync(join(path,'unit-'+i));
    const stamp=new Date('2026-01-01T00:00:00Z');
    utimesSync(path,stamp,stamp);
    const first=await browse('phone',{query:'unit-'});
    expect(first.nextCursor).toBeTruthy();
    const name='unit-000-new';
    await browse('phone',{operation:'mkdir',path,name});
    utimesSync(path,stamp,stamp);
    expect((await browse('phone',{query:name})).items).toEqual([{path:join(path,name),engines:['codex']}]);
    await expect(browse('phone',{query:'unit-',cursor:first.nextCursor})).rejects.toThrow();
  });
  it('checks live delegated Mac and Windows grants before Link can resync',()=>{
    const file=process.env.DEVICE_GATEWAY_PHONE_GROUPS!;
    const project='workspace-'+createHash('sha256').update('codex\0'+path).digest('hex').slice(0,10);
    const mac={paths:[path],engines:['codex'],delegated:true};
    const win={...mac,device:'phone',grants:[{backendStoreId:'store',projectId:project,engineId:'codex'}]};
    const rules=JSON.stringify({phone:rootsFor('phone')});
    for(const groups of [{phone:[mac]},[win]]) {
      writeFileSync(policy,rules);
      writeFileSync(file,JSON.stringify({restricted:[project],groups}));
      expect(workspaceAllowed('phone','store',project,'codex')).toBe(true);
      expect(workspaceAllowed('other','store',project,'codex')).toBe(false);
      expect(workspaceAllowed('phone','store',project,'claude')).toBe(false);
      writeFileSync(policy,'{}');
      expect(workspaceAllowed('phone','store',project,'codex')).toBe(false);
      expect(workspaceAllowed('phone','store','ordinary','codex')).toBe(true);
    }
  });
  it('authorizes Windows array organize routes only from prepared pairs',()=>{
    const file=process.env.DEVICE_GATEWAY_PHONE_GROUPS!;
    const project='workspace-'+createHash('sha256').update('codex\0'+path).digest('hex').slice(0,10);
    const group={group:'g',name:'Mixed',operation:'organize',requestId:'one',paths:[path],engines:[],
      delegated:true,prepared:{[path]:['codex']},device:'phone'};
    writeFileSync(policy,JSON.stringify({phone:[{path,engines:[],queryOnly:true,exclude:[],create:false,system:false}]}));
    writeFileSync(file,JSON.stringify({restricted:[project],groups:[group]}));
    expect(workspaceAllowed('phone','store',project,'codex')).toBe(true);
    expect(workspaceAllowed('phone','store',project,'claude')).toBe(false);
    expect(workspaceAllowed('other','store',project,'codex')).toBe(false);
    writeFileSync(file,JSON.stringify({restricted:[project],groups:[{...group,prepared:{}}]}));
    expect(workspaceAllowed('phone','store',project,'codex')).toBe(false);
    writeFileSync(file,JSON.stringify({restricted:[project],groups:[{...group,delegated:false}]}));
    expect(workspaceAllowed('phone','store',project,'codex')).toBe(false);
    writeFileSync(file,JSON.stringify({restricted:[project],groups:[{...group,device:'other'}]}));
    expect(workspaceAllowed('phone','store',project,'codex')).toBe(false);
  });
  it('does not apply an older catalog while a replacement group syncs',()=>{
    const key={},request={operation:'save',paths:[path],engines:['codex'],group:'group',name:'group',requestId:'new'};
    const row=workspacePhone(key,'phone',request);
    workspaceOwner(key,{device:'phone',id:'id' in row?row.id:'',state:'SYNCING'});
    for(const requestId of ['old','new']) {
      workspaceOwner(key,{synced:true,catalogs:{phone:[{group:'group',requestId,ready:true}]}});
      expect(workspacePhone(key,'phone')).toMatchObject({state:requestId==='new'?'APPLIED':'SYNCING'});
    }
  });
  it('creates a folder, saves, edits, removes and reopens without losing the files',async()=>{
    const key={}, device='phone';
    const folder=join(path,'Demo');
    await browse(device,{operation:'mkdir',path,name:'Demo'});
    const request={operation:'save',group:'g',name:'Demo',requestId:'initial',paths:[folder],engines:['codex']};
    const catalog=(groups:unknown[])=>workspaceOwner(key,{synced:true,catalogs:{phone:groups}});
    const sync=(body:typeof request)=>{
      const receipt=workspacePhone(key,device,body);
      expect(workspacePhone(key,device,body)).toEqual(receipt);
      expect(()=>workspacePhone(key,device,{...body,name:'changed'})).toThrow();
      expect(workspaceOwner(key)).toMatchObject({requests:[{request:body}]});
      workspaceOwner(key,{device,id:'id' in receipt?receipt.id:'',state:'SYNCING'});
      expect(workspacePhone(key,device)).toMatchObject({state:'SYNCING'});
    };
    sync(request);
    const saved={...request,delegated:true,ready:true};
    catalog([saved]);
    expect(workspacePhone(key,device)).toMatchObject({state:'APPLIED',groups:[saved]});
    expect(workspacePhone(key,'other')).toMatchObject({groups:[]});
    const update={...request,requestId:'edit',name:'Two projects',paths:[folder,join(path,'mobile')]};
    sync(update);
    const edited={...update,delegated:true,ready:true};
    catalog([edited]);
    expect(workspacePhone(key,device)).toMatchObject({state:'APPLIED',groups:[edited]});
    const restarted={};
    workspaceOwner(restarted,{synced:true,catalogs:{phone:[edited]}});
    expect(workspacePhone(restarted,device)).toMatchObject({state:'IDLE',groups:[edited]});
    sync({...update,operation:'remove',requestId:'drop'});
    catalog([edited]);
    expect(workspacePhone(key,device)).toMatchObject({state:'SYNCING'});
    catalog([]);
    expect(workspacePhone(key,device)).toMatchObject({state:'APPLIED',groups:[]});
    expect((await browse(device,{query:'demo'})).items).toContainEqual({path:folder,engines:['codex']});
  });
  it('filters, searches nested repos, refreshes after creation and denies another phone',async()=>{
    expect(rootsFor('other')).toEqual([]);
    await expect(browse('other',{})).rejects.toThrow();
    expect((await browse('phone',{})).items?.map(i=>i.path)).toEqual([join(path,'DailyAgent'),join(path,'mobile')]);
    expect((await browse('phone',{query:'DAILY'})).items).toHaveLength(2);
    await browse('phone',{operation:'mkdir',path,name:'DailyServer'});
    expect((await browse('phone',{query:'daily'})).items).toHaveLength(3);
    for(const name of ['..','../../escape','a/b','.git','a\\b','private'])
      await expect(browse('phone',{operation:'mkdir',path,name})).rejects.toThrow();
  });
  it('allows discovery without workspace or directory creation on a browse-only root',async()=>{
    writeFileSync(policy,JSON.stringify({phone:[{path,engines:['codex'],exclude:[],create:true,system:false,browseOnly:true}]}));
    const listing=await browse('phone',{query:'DailyAgent'});
    expect(listing.items).toEqual([{path:join(path,'DailyAgent'),engines:[]}]);
    expect(approved('phone',{paths:[path],engines:['codex']})).toBe(false);
    await expect(browse('phone',{path,name:'New',operation:'mkdir'})).rejects.toThrow();
  });
  it('checks canonical limits, symlinks, engines and revocation before delivery',async()=>{
    symlinkSync(dir,join(path,'alias'),'junction');
    const body={paths:[path],engines:['codex'],name:'Repo',operation:'save',group:'grp',requestId:'one'};
    expect(approved('phone',body)).toBe(true);
    expect(approved('other',body)).toBe(false);
    expect(approved('phone',{...body,engines:['claude']})).toBe(false);
    for(const p of [dir,join(path,'alias'),join(path,'private'),join(path,'node_modules'),path+'/../repos'])
      expect(approved('phone',{...body,paths:[p]})).toBe(false);
    const key={};
    workspacePhone(key,'phone',body);
    expect(workspaceOwner(key)).toMatchObject({requests:[{delegated:true}]});
    writeFileSync(policy,'{}');
    expect(workspaceOwner(key)).toEqual({requests:[]});
    expect(workspacePhone(key,'phone')).toMatchObject({state:'REJECTED'});
  });
});

it('keeps directory review notices separate from delegated workspace changes',()=>{
  const key={}, request={operation:'requestAccess'};
  expect(()=>requestDirectoryAccess(key,'a',request)).toThrow();
  workspaceOwner(key,{catalogs:{},directoryRequests:true});
  expect(()=>requestDirectoryAccess(key,'a',{...request,paths:['/tmp']})).toThrow();
  const first=requestDirectoryAccess(key,'a',request);
  expect(requestDirectoryAccess(key,'a',request)).toEqual(first);
  expect(workspaceOwner(key)).toEqual({requests:[],accessRequests:['a']});
  expect(workspacePhone(key,'a')).toEqual({state:'IDLE',groups:[]});
  workspaceOwner(key,{operation:'acknowledgeAccess',device:'b'});
  expect(workspaceOwner(key)).toMatchObject({accessRequests:['a']});
  workspaceOwner(key,{operation:'acknowledgeAccess',device:'a'});
  expect(workspaceOwner(key)).toEqual({requests:[]});
});
