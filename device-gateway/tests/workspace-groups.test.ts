import {describe,it,expect} from 'vitest';
import {workspacePhone,workspaceOwner} from '../src/workspace-groups.js';
const body={operation:'save',group:'g',requestId:'r',name:'Demo',paths:['/tmp/demo','/tmp/sub'],engines:['codex','claude-desktop']};
describe('workspace groups',()=>{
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
});
