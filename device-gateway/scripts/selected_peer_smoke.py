import os, pathlib as pl, json, tempfile, subprocess as sp, secrets, socket,time,http.client,urllib.parse,sys,hashlib,contextlib
root=pl.Path(__file__).resolve().parents[1]
dist=pl.Path(os.getenv('XAGT_TEST_DIST',root/'dist'))
bridge={'url':'http://127.0.0.1:1','token':secrets.token_hex(32)}
def port():
 with socket.socket() as s:s.bind(('127.0.0.1',0));return s.getsockname()[1]
@contextlib.contextmanager
def gateway():
 global origin, owner,client
 owner,client=secrets.token_hex(32),secrets.token_hex(32)
 with tempfile.TemporaryDirectory() as h:
  prt=port();origin=f'http://127.0.0.1:{prt}'
  env=dict(HOME=h,PATH=os.environ['PATH'],DEVICE_GATEWAY_BIND='127.0.0.1',DEVICE_GATEWAY_PORT=str(port()),DEVICE_GATEWAY_OWNER_PORT=str(prt),DEVICE_GATEWAY_OWNER_TOKEN=owner,DEVICE_GATEWAY_OWNER_CLIENT_TOKEN=client,WORKER_LOCAL_URL=bridge['url'],WORKER_LOCAL_TOKEN=bridge['token'],WORKER_LOCAL_CONNECTION_ID='codex-test')
  proc=sp.Popen(['node',dist/'device-gateway.mjs'],cwd=h,env=env,stdout=sp.DEVNULL,stderr=sp.PIPE)
  try:
   for i in range(70):
    if proc.poll()!=None:
     import re
     print(re.findall(rb'CONFIG_[A-Z_]+|[a-zA-Z]+Error|[A-Z_]{6,}',proc.stderr.read())[:12]);raise Exception('start failed')
    try:
     api('GET','mcp-readers');break
    except OSError:time.sleep(.2)
   yield
  finally:proc.terminate();proc.wait(timeout=8)
def api(method,route,body=None,reader=None):
 conn=http.client.HTTPConnection('127.0.0.1',int(origin.split(':')[-1]),timeout=10)
 headers={'authorization':'Bearer '+(reader or owner),'Content-Type':'application/json'}
 if not reader:headers['x-client-session']=client
 conn.request(method,('/api/v2/personal-access/' if not reader else '/api/xagt/v1/')+route,json.dumps(body) if body else None,headers)
 r=conn.getresponse();data=json.loads(r.read() or b'{}');conn.close()
 if r.status>=400:raise ValueError((r.status,data.get('code')))
 return data

docker=['docker','--context','colima']
def run(*args):
 return sp.check_output([*docker,*args],text=True,timeout=30).strip()
def post(route,**body):
 return api('POST',route,dict(requestId=secrets.token_hex(12),**body))
def call(g,tool,**args):
 reply=api('POST','read',dict(version=1,tool='xagt_'+tool,arguments=args),g['token'])
 if not reply['ok']: raise RuntimeError(reply['error']['code'])
 return reply['result']['data']
@contextlib.contextmanager
def stdio(g):
 env=dict(PATH=os.environ['PATH'],XAGT_GATEWAY_URL=origin,XAGT_READER_TOKEN=g['token'])
 with sp.Popen(['node',dist/'xagt-collab-mcp.mjs'],env=env,text=True,stdin=sp.PIPE,stdout=sp.PIPE) as m:
  try:
   def rpc(method,params,notify=False):
    q=dict(jsonrpc='2.0',method=method,params=params)
    if not notify:q['id']=secrets.token_hex(6)
    m.stdin.write(json.dumps(q)+'\n');m.stdin.flush()
    if not notify:
     response=json.loads(m.stdout.readline())
     assert response['id']==q['id']
     return response['result']
   rpc('initialize',dict(protocolVersion='2025-06-18',capabilities={},clientInfo=dict(name='test',version='1')))
   rpc('notifications/initialized',{},True)
   def read(tool,**args):
    res=rpc('tools/call',dict(name='xagt_'+tool,arguments=args))['structuredContent']
    if 'error' in res:raise RuntimeError(res['error']['code'])
    return res['data']
   yield read
  finally:m.terminate()
def expect(g,code):
 try:call(g,'list_targets')
 except RuntimeError as e:
  assert str(e)==code,(str(e),code)
  print(code,'OK')
 else:raise AssertionError(code)
def grant(p,tools):
 return post('mcp-readers',peers=[p['peerId']],sharePolicy=dict(peerImport=True,version=1,mode='selected',includeActivityText=False,tools=tools))
def test():
 cid=run('run','-d','--platform','linux/amd64','-p','127.0.0.1::8443','xagt-a3-local:24.04','sleep','180')
 try:
  run('cp',str(dist/'device-gateway.mjs'),cid+':/tmp/device-gateway.mjs')
  run('cp',str(root/'scripts/selected-linux.mjs'),cid+':/tmp/source.mjs')
  run('cp',str(root.parent/'agent-link-linux/docker/pair-chatgpt.mjs'),cid+':/tmp/pair-chatgpt.mjs')
  run("exec","-u","0",cid,"chmod","644","/tmp/pair-chatgpt.mjs","/tmp/device-gateway.mjs","/tmp/source.mjs")
  url='https://'+run('port',cid,'8443/tcp')
  vm=sp.Popen([*docker,'exec','-i',cid,'node','/tmp/source.mjs'],stdin=sp.PIPE,stdout=sp.PIPE,text=True)
  with tempfile.TemporaryDirectory() as tmp:
   probe=pl.Path(tmp)/'probe'
   sp.run(['swiftc','-enable-bare-slash-regex',root.parent.parent/'AgentMobileCode/agent-link/Sources/AgentLink/LinkPairing.swift',root/'scripts/PairingProbe.swift','-o',probe],check=True)
   with sp.Popen([probe],stdin=sp.PIPE,stdout=sp.PIPE,text=True) as pair:
    publicKey,mark=pair.stdout.readline().split()
    vm.stdin.write(json.dumps(dict(publicKey=publicKey,mark=mark,url=url))+'\n');vm.stdin.flush()
    ticket=json.loads(vm.stdout.readline())
    out,_=pair.communicate(ticket['code']+'\n'+ticket['check']+'\n',timeout=15)
    data=json.loads(out)
    assert data.pop('origin')==url
  print('Linux wizard + Mac pairing, bad checksum and replay OK')
  tools=['xagt_list_targets','xagt_list_sessions','xagt_get_activity','xagt_list_materials','xagt_read_material']
  with gateway():
   p=post('xagt-peers',origin=url,name='VM',**data)
   g=grant(p,tools)
   with stdio(g) as read:
    targets=read('list_targets')['targets']
    assert len(targets)==1
    sessions=read('list_sessions',targetRef=targets[0]['targetRef'])['sessions']
    assert len(sessions)==1
    ref=sessions[0]['sessionRef']
    a=read('get_activity',sessionRef=ref)
    assert a['state']=='RUNNING' and 'HIDDEN' not in str(a)
    print('progress + scope OK')
    files=read('list_materials',sessionRef=ref)['materials']
    assert len(files)==1
    digest=hashlib.sha256(b'Linux verification 123').hexdigest()
    assert digest==files[0]['sha256']
    ans=read('read_material',materialRef=files[0]['materialRef'],expectedSha256=digest)
    assert 'Linux verification 123' in str(ans)
    print('material SHA256 OK')
    try:read('read_history',sessionRef=ref)
    except RuntimeError as e:assert str(e)=='SCOPE_DENIED'
    else:raise AssertionError()
    print('stdio MCP + denied history OK')
   bad=post('xagt-peers',origin=url,**{**data,'certSha256':'0'*64})
   expect(grant(bad,tools),'PEER_TLS_MISMATCH')
   g2=grant(p,tools[:3])
   api('DELETE','mcp-readers/'+g2['readerId'])
   try:call(g2,'list_targets')
   except ValueError as e:assert e.args[0][0]==410
   else:raise AssertionError()
   print('Mac revoke OK')
   vm.stdin.write('revoke\n');vm.stdin.flush()
   print('Linux audit calls',int(vm.stdout.readline()))
   try:call(g,'get_activity',sessionRef=ref)
   except RuntimeError as e:assert str(e)=='GRANT_EXPIRED'
   else:raise AssertionError()
   expect(g,'GRANT_EXPIRED')
   run('stop','-t','1',cid)
   expect(g,'SOURCE_OFFLINE')
   api('DELETE','xagt-peers/'+p['peerId'])
   expect(g,'SCOPE_DENIED')
 finally:
  run('rm','-f',cid)
if __name__=='__main__':test()
