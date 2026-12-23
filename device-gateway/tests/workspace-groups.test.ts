import {describe,it,expect,vi} from 'vitest';
import {workspacePhone,workspaceOwner} from '../src/workspace-groups.js';
// These mailbox tests use synthetic paths. Real directory ACLs are covered in phone-directories.test.ts.
vi.mock('../src/phone-directories.js', async importOriginal => ({ ...await importOriginal<typeof import('../src/phone-directories.js')>(), approved: () => true }));
const body={operation:'save',group:'g',requestId:'r',name:'Demo',paths:['/tmp/demo','/tmp/sub'],engines:['codex','claude-desktop']};
describe('workspace groups',()=>{
 it('acknowledges a Windows group only after the requesting phone has a ready catalog',()=>{
   const key={};
   const row=workspacePhone(key,'a',body);
   workspaceOwner(key,{device:'a',id:'id' in row ? row.id : '',state:'SYNCING'});
   workspaceOwner(key,{synced:true,catalogs:{b:[{group:'g',requestId:'r',ready:true}]}});
   expect(workspacePhone(key,'a')).toMatchObject({state:'SYNCING'});
   workspaceOwner(key,{synced:true,catalogs:{a:[{group:'g',requestId:'r',ready:true}]}});
   expect(workspacePhone(key,'a')).toMatchObject({state:'APPLIED'});
 });
 it('queues absolute drive paths only on Windows',()=>{
   for (const path of ['D:\\qa\\香港 Test', 'D:/qa/香港 Test']) {
     const submit = () => workspacePhone({}, 'phone', {...body,paths:[path]});
     if (process.platform === 'win32') expect(submit()).toMatchObject({state:'PENDING'});
     else expect(submit).toThrow();
   }
   expect(()=>workspacePhone({},'phone',{...body,paths:['D:relative']})).toThrow();
 });
 it('isolates devices and gateway instances and rejects stale replies',()=>{
   const key={};
   const first=workspacePhone(key,'a',body);
   expect(workspacePhone(key,'a',body)).toEqual(first);
   expect(workspacePhone(key,'b')).toMatchObject({state:'IDLE'});
   expect(workspacePhone({},'a')).toMatchObject({state:'IDLE'});
   expect(workspaceOwner(key)).toMatchObject({requests:[first]});
   expect(()=>workspaceOwner(key,{id:'stale',device:'a',state:'APPLIED'})).toThrow();
   expect(()=>workspacePhone(key,'a',{...body,requestId:'r2'})).toThrow();
   workspaceOwner(key,{device:'a',id:'id' in first ? first.id:'',state:'APPLIED'});
   workspaceOwner(key,{catalogs:{a:[body]}});
   expect(workspacePhone(key,'a')).toMatchObject({state:'APPLIED',groups:[body]});
   expect(workspacePhone(key,'b')).toMatchObject({groups:[]});
 });
 it('rejects unsafe input',()=>{
   for(const change of [{paths:['..']},{paths:['/a\nb']},{engines:['shell']},{name:''},{paths:[]}]){
     expect(()=>workspacePhone({},'d',{...body,...change})).toThrow();
   }
 });
 it('requires a prepared catalog before acknowledging an on-demand prepare',()=>{
   const key={}, device='phone', path='/tmp/on-demand';
   const organize={operation:'organize',group:'g',requestId:'organize-1',name:'Demo',paths:[path],engines:[]};
   expect(()=>workspacePhone(key,device,organize)).toThrow();
   workspaceOwner(key,{catalogs:{},onDemand:true});
   const first=workspacePhone(key,device,organize);
   expect(first).toMatchObject({state:'PENDING'});
   workspaceOwner(key,{device,id:'id' in first?first.id:'',state:'SYNCING'});
   const organizeRow={...organize,delegated:true,ready:true,operation:'organize'};
   workspaceOwner(key,{onDemand:true,synced:true,catalogs:{[device]:[organizeRow]}});
   expect(workspacePhone(key,device)).toMatchObject({state:'APPLIED'});

   const prepare={operation:'prepare',group:'g',requestId:'prepare-1',name:'Demo',paths:[path],engines:['codex']};
   expect(()=>workspacePhone(key,'other',prepare)).toThrow();
   const second=workspacePhone(key,device,prepare);
   workspaceOwner(key,{device,id:'id' in second?second.id:'',state:'SYNCING'});
   workspaceOwner(key,{onDemand:true,synced:true,catalogs:{[device]:[{...organizeRow,requestId:'prepare-1',preparedReady:false}]}});
   expect(workspacePhone(key,device)).toMatchObject({state:'SYNCING'});
   workspaceOwner(key,{onDemand:true,synced:true,catalogs:{[device]:[{...organizeRow,requestId:'organize-1',preparedReady:true}]}});
   expect(workspacePhone(key,device)).toMatchObject({state:'SYNCING'});
   workspaceOwner(key,{onDemand:true,synced:true,catalogs:{[device]:[{...organizeRow,requestId:'prepare-1',preparedReady:true}]}});
   expect(workspacePhone(key,device)).toMatchObject({state:'APPLIED'});
 });
});
