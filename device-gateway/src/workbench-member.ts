import type {CloudMemberIdentity} from './member-enrollment.js';
import {isRecord,fail} from './protocol.js';

export async function workbenchMember(current:()=>CloudMemberIdentity|undefined, request:typeof fetch=fetch) {
  const identity=current();
  if(!identity)return {signedIn:false};
  const response=await request(new URL('/api/daily/v1/member/agent/self/link-account',identity.origin),{
    headers:{authorization:'Bearer '+identity.bearer},redirect:'error',signal:AbortSignal.timeout(8000)
  });
  if(!response.ok)fail('MEMBER_ACCOUNT_UNAVAILABLE',502);
  const doc:unknown=await response.json();
  const active=current();
  if(!active || active.memberId!==identity.memberId || active.instanceId!==identity.instanceId || active.origin!==identity.origin ||
    !isRecord(doc) || doc.memberId!==identity.memberId)fail('MEMBER_ACCOUNT_CHANGED',409);
  const balances=isRecord(doc.balances)?doc.balances:{};
  const quantity=(key:string)=>typeof balances[key]==='string' && /^\d{1,24}$/.test(balances[key] as string)?balances[key] as string:undefined;
  return {signedIn:true,memberId:identity.memberId,plan:typeof doc.planTitle==='string'?doc.planTitle:undefined,
    credits:quantity('modelCredits'),fileBytes:quantity('fileBytes'),relayBytes:quantity('relayBytes')};
}
