import {expect,it} from 'vitest';
import {workbenchMember} from '../src/workbench-member.js';

const self={origin:'https://member.example',memberId:'one',instanceId:'host',workspaceId:'work',bearer:'test-only'};
it('projects member balances without sharing the access credential',async()=>{
  const result=await workbenchMember(()=>self,async(url,init)=>{
    expect(String(url)).toBe(self.origin+'/api/daily/v1/member/agent/self/link-account');
    expect(init?.redirect).toBe('error');
    return Response.json({memberId:'one',planTitle:'Pro',balances:{modelCredits:'0',fileBytes:'123',relayBytes:'unavailable'},unknown:'private'});
  });
  expect(result).toEqual({signedIn:true,memberId:'one',plan:'Pro',credits:'0',fileBytes:'123',relayBytes:undefined});
  expect(await workbenchMember(()=>undefined)).toEqual({signedIn:false});
});
it('discards a reply when the active member changes',async()=>{
  let current=self;
  await expect(workbenchMember(()=>current,async()=>{current={...self,memberId:'two'};return Response.json({memberId:'one'})})).rejects.toMatchObject({code:'MEMBER_ACCOUNT_CHANGED'});
});
