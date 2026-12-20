import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFileSync, mkdirSync } from 'node:fs';
import { createInterface } from 'node:readline';
const tasks = ['task-1', 'task-2'].map((taskId) => ({
  taskId,
  projectId: 'p1',
  engineId: 'pi',
  state: 'RUNNING',
  goal: 'HIDDEN',
  generation: 'g1',
  nativeSessionId: 'ns1',
  quiescent: false,
}));
const routes = {
  '/identity': { storeId: 'store-1', storeGuard: 'HEADER_V1' },
  '/engines': { items: [{ engineId: 'pi' }] },
  '/projects': { items: [{ projectId: 'p1' }] },
  '/tasks': { items: tasks },
  '/tasks/task-1': tasks[0],
  '/tasks/task-2': tasks[1],
  '/tasks/task-1/events': { items: [] },
  '/tasks/task-1/input-requests': { items: [] },
  '/tasks/task-1/output': { text: 'HIDDEN' },
};
createServer((req, res) => {
  const key = req.url.split('?')[0].slice('/local/v1'.length);
  if (req.method !== 'GET') process.exit(4);
  if (!routes[key]) res.statusCode = 404;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(routes[key] ?? {}));
}).listen(19290, '127.0.0.1');
const owner = randomUUID(),
  client = randomUUID();
const proc = spawn(process.execPath, ['/tmp/device-gateway.mjs'], {
  cwd: '/tmp',
  env: {
    ...process.env,
    DEVICE_GATEWAY_BIND: '0.0.0.0',
    DEVICE_GATEWAY_PORT: '8443',
    DEVICE_GATEWAY_TLS_CN: '127.0.0.1',
    DEVICE_GATEWAY_OWNER_PORT: '18291',
    DEVICE_GATEWAY_OWNER_TOKEN: owner,
    DEVICE_GATEWAY_OWNER_CLIENT_TOKEN: client,
    WORKER_LOCAL_URL: 'http://127.0.0.1:19290',
    WORKER_LOCAL_TOKEN: randomUUID(),
    WORKER_LOCAL_CONNECTION_ID: 'linux-source',
  },
  stdio: ['ignore', 'ignore', 'pipe'],
});
const audit = [];
proc.stderr.on('data', (d) => audit.push(...(d.toString().match(/"tool":"xagt_\w+"/g) ?? [])));
proc.on('exit', () => process.exit(1));
async function api(route, body, method = body ? 'POST' : 'GET') {
  const r = await fetch('http://127.0.0.1:18291/api/v2/personal-access/' + route, {
    method,
    headers: {
      authorization: 'Bearer ' + owner,
      'x-client-session': client,
      'content-type': 'application/json',
    },
    body: body ? JSON.stringify({ ...body, ...(route==='mcp-reader-choices'?{}:{requestId:randomUUID()}) }) : undefined,
  });
  if (!r.ok) throw Error(route.split('/')[0] + ' ' + r.status + ' ' + (await r.json()).code);
  return r.status === 204 ? {} : r.json();
}
let cap;
for (let i = 0; i < 80 && !cap; i++) {
  try {
    cap = await api('capabilities');
  } catch {
    await new Promise((r) => setTimeout(r, 150));
  }
}
mkdirSync('/tmp/report');
writeFileSync('/tmp/report/report.txt', 'Linux verification 123');
import { wizard } from './pair-chatgpt.mjs';
const input = createInterface({input:process.stdin})[Symbol.asyncIterator]();
const {publicKey,mark,url}=JSON.parse((await input.next()).value);
const answers=['1',publicKey,mark,url,'task-1','1','1','','/tmp/report/report.txt','SHARE'];
let code,check;
const readerId=await wizard(api,()=>answers.shift(),(...parts)=>{
 if(String(parts[0]).startsWith('L1.'))code=parts[0];
 if(String(parts[0]).includes('五分钟'))check=parts[1];
});
if(!readerId||!check||!code)throw Error('pairing failed');
console.log(JSON.stringify({code,check}));
for await (const cmd of input) {
  if (cmd === 'revoke') await api('mcp-readers/' + readerId, null, 'DELETE');
  console.log(JSON.stringify(audit.length));
}
