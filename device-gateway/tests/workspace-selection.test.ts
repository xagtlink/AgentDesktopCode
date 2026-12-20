import {expect,it} from 'vitest';
import {checkDirectories} from '../src/workspace-selection.js';
const primary={backendStoreId:'first',projectId:'primary',engineId:'codex'};
const extra={...primary,backendStoreId:'other',projectId:'second',path:'/second'};
const read=async (scope:typeof primary)=>({...scope,workspaceRoot:'/'+scope.projectId,multiWorkspace:true});
it('binds every additional directory to its own live grant and root',async()=>{
  const checks:string[]=[];
  expect(await checkDirectories([extra],primary,'device',async s=>{
    checks.push(s.backendStoreId);
    return read(s);
  })).toEqual([extra]);
  expect(checks).toEqual(['first','other']);
  for(const value of [[extra,extra],[{...extra,path:'/other'}],[{...extra,engineId:'other'}],
      [{...extra,path:'relative'}],[{...extra,unsafe:true}]]) {
    await expect(checkDirectories(value,primary,'device',read)).rejects.toThrow();
  }
  for(const flags of [{available:false},{multiWorkspace:false},{isolatedPhoneWorkspace:true}]) {
    await expect(checkDirectories([extra],primary,'device',async s=>({...await read(s),...flags}))).rejects.toThrow();
  }
});
