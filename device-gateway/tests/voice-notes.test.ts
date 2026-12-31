import { it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { LocalTaskAccess, type LocalAuthLike, type LocalTransportLike } from '../src/local-tasks';
import { bindVoiceNote } from '../src/voice-notes';
import { fail } from '../src/protocol';

const note = '0123456789abcdef'.repeat(2);
const path = '/personal/v1/local-tasks/backend/voice-notes/' + note + '/';
const audio = Buffer.alloc(128 * 1024 + 80);
audio.write('RIFF'); audio.write('WAVE',8);
const sha256 = createHash('sha256').update(audio).digest('hex');
function fixture() {
  let records = new Map<string, unknown>();
  const store = {
    get<T>(k:string, id:string) {return structuredClone(records.get(k+'/'+id)) as T;},
    list<T>(k:string) {return [...records].filter(([n])=>n.startsWith(k+'/')).map(([,v])=>v as T);},
    put(k:string, id:string, v:unknown) {records.set(k+'/'+id,structuredClone(v));},
    delete(k:string, id:string) {records.delete(k+'/'+id);},
    transaction<T>(action:()=>T) {
      const before = new Map(records);
      try {return action();} catch (e) {records = before; throw e;}
    },
  };
  const device = (id:string) => ({id, actions:['OBSERVE','LAUNCH'],ownerPhone:true,revision:1});
  let restricted = false;
  const gateway = new LocalTaskAccess({
    authenticate: device,
    authorizeLaunch: (token:string,b:string,p:string,e:string) => {
      if (restricted || b !== 'backend' || p !== 'demo' || e !== 'engine') fail('DEVICE_SCOPE_DENIED',403);
      return device(token);
    },
  } as unknown as LocalAuthLike, {} as LocalTransportLike, store);
  gateway.attestHistory('phone','account');
  function upload(index:number, data = audio, id = 'phone') {
    const requestKey = 'voice-'+note+'-'+index;
    return gateway.remote(id,'POST',path+index,{requestKey,projectId:'demo',engineId:'engine',
      mediaType:'audio/wav',durationMs:6150,sha256,size:audio.length,
      dataBase64:data.subarray(index*131072,(index+1)*131072).toString('base64')},requestKey,null,'account');
  }
  return {gateway, upload, store, revoke:()=>{restricted = true;},
    read:(id='phone', i=0)=>gateway.remote(id,'GET',path+i,null,null,null,'account')};
}
it('seals once, replays exact bytes, and never launches a task on retry', async()=>{
  const {upload,read} = fixture();
  expect((await upload(0)).body).toMatchObject({complete:false});
  await expect(read()).rejects.toThrow();
  const wrong = Buffer.from(audio); wrong[wrong.length-1] = 5;
  await expect(upload(1,wrong)).rejects.toThrow();
  expect((await upload(1)).body).toMatchObject({complete:true});
  expect((await upload(1)).body).toMatchObject({complete:true});
  await expect(upload(1,wrong)).rejects.toThrow();
  for (const i of [0,1]) expect((await read('phone',i)).body).toMatchObject({
    sha256, dataBase64: audio.subarray(i*131072,(i+1)*131072).toString('base64')});
});
it('requires a fresh grant and same attested account for another owner phone', async()=>{
  const {gateway,read,upload,revoke} = fixture();
  await upload(0); await upload(1);
  await expect(read('other')).rejects.toThrow();
  gateway.attestHistory('other','account');
  expect((await read('other')).status).toBe(200);
  await expect(upload(0,audio,'other')).rejects.toThrow();
  revoke();
  await expect(read()).rejects.toThrow();
});
it('allows only the uploader to remove the original', async()=>{
  const {gateway,read,upload} = fixture();
  await upload(0); await upload(1);
  const requestKey = 'voice-'+note+'-delete';
  const remove = (id:string)=>gateway.remote(id,'POST',path+'delete',{requestKey},requestKey,null,'account');
  await expect(remove('other')).rejects.toThrow();
  await remove('phone');
  await expect(read()).rejects.toThrow();
});

it('keeps only the exact scoped local attachment route on the local task plan', async()=>{
  const {requiresCommercialAccess} = await import('../src/commercial');
  const request = {method:'POST',path:path+'0'};
  expect(requiresCommercialAccess(request, true)).toBe(false);
  expect(requiresCommercialAccess(request, false)).toBe(true);
  expect(requiresCommercialAccess({...request,path:path+'execute'}, true)).toBe(true);
});

it('binds one sealed recording to one launch in its original workspace', async()=>{
  const {store, upload} = fixture();
  const bind = (key:string, project='demo') => bindVoiceNote(store,'phone','backend',project,
    'engine','[voice:'+note+':6150] example',key,()=>false);
  await upload(0);
  expect(()=>bind('first')).toThrow();
  await upload(1);
  expect(()=>bind('first','another')).toThrow();
  bind('first');
  bind('first');
  expect(()=>bind('second')).toThrow();
});

it('fits a full minute including metadata in legacy relay requests', async () => {
  const {gateway} = fixture();
  const bytes = Buffer.alloc(1_920_044, 255);
  bytes.write('RIFF'); bytes.write('WAVE',8);
  const digest = createHash('sha256').update(bytes).digest('hex');
  const replay: Buffer[] = [];
  for (let i = 0; i < 15; i++) {
    const requestKey = 'voice-' + note + '-' + i;
    const body = {requestKey, projectId:'demo', engineId:'engine', mediaType:'audio/wav',
      durationMs:60000, sha256:digest, size:bytes.length,
      dataBase64:bytes.subarray(i*131072, (i+1)*131072).toString('base64')};
    expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThan(256*1024);
    const result = await gateway.remote('phone','POST',path+i,body,requestKey,null,'account');
    expect(result.body).toMatchObject({complete:i===14});
  }
  for (let i = 0; i < 15; i++) {
    const {body} = await gateway.remote('phone','GET',path+i,null,null,null,'account');
    replay.push(Buffer.from((body as {dataBase64:string}).dataBase64, 'base64'));
  }
  expect(createHash('sha256').update(Buffer.concat(replay)).digest('hex')).toBe(digest);
});
