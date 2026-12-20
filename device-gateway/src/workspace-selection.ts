import {exact, fail, id, isRecord, text, type LaunchScope} from './protocol.js';
import {isAbsolute} from 'node:path';
import {privateWorkspaceIds, workspaceAllowed} from './workspace-groups.js';

export type Directory = LaunchScope & {path:string};
export function directories(value:unknown):Directory[] {
  if (!Array.isArray(value) || !value.length || value.length>11) fail('INVALID_REQUEST',400);
  const seen=new Set<string>();
  return value.map(raw=>{
    const entry=exact(raw,'backendStoreId','projectId','engineId','path');
    const path=text(entry,'path');
    if (!isAbsolute(path) || path.length>1024 || seen.has(path)) fail('INVALID_REQUEST',400);
    seen.add(path);
    const backendStoreId=text(entry,'backendStoreId'), projectId=text(entry,'projectId'), engineId=text(entry,'engineId');
    for (const key of [backendStoreId,projectId,engineId]) id(key);
    return {backendStoreId,projectId,engineId,path};
  });
}

export async function checkDirectories(value:unknown, primary:LaunchScope, device:string|undefined,
  read:(scope:LaunchScope)=>Promise<unknown>, cwd?:unknown) {
  const extras=directories(value);
  const roots=new Set<string>();
  for (const scope of [primary,...extras]) {
    const {backendStoreId,projectId,engineId}=scope;
    if (engineId!==primary.engineId || (!device && privateWorkspaceIds().has(projectId)) ||
        (device && !workspaceAllowed(device,backendStoreId,projectId,engineId))) fail('DEVICE_SCOPE_DENIED',403);
    const spec=await read({backendStoreId,projectId,engineId});
    if (!isRecord(spec) || spec.engineId!==engineId || spec.projectId!==projectId ||
        spec.available===false || spec.multiWorkspace!==true || spec.isolatedPhoneWorkspace ||
        typeof spec.workspaceRoot!=='string' || !isAbsolute(spec.workspaceRoot) ||
        roots.has(spec.workspaceRoot) || (scope===primary ? cwd!==undefined && cwd!==spec.workspaceRoot :
          spec.workspaceRoot!==(scope as Directory).path)) fail('WORKSPACE_CHANGED',409);
    roots.add(spec.workspaceRoot);
  }
  return extras;
}
