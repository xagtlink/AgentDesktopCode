// Interactive source pairing for headless Linux Link. No bearer in argv or output.
import { createHash, createPublicKey, publicEncrypt, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import { basename, dirname, resolve } from 'node:path';

export const check = (bytes) => createHash('sha256').update(bytes).digest('hex').slice(0, 16);
export function recipient(code) {
  if (!/^L1\.[A-Za-z0-9+/=]{400,600}$/.test(code)) throw Error();
  const der = Buffer.from(code.slice(3), 'base64');
  const key = createPublicKey({ key: der, format: 'der', type: 'pkcs1' });
  if (key.asymmetricKeyType !== 'rsa' || key.asymmetricKeyDetails.modulusLength !== 3072) throw Error();
  return { key, mark: check(der) };
}
export function invite(key, origin, pin, g) {
  const packet = [
    origin,
    pin
      .toLowerCase()
      .replace(/^sha256:/, '')
      .replaceAll(':', ''),
    g.readerId,
    g.token,
    Date.now() + 300000,
  ];
  const encrypted = publicEncrypt({ key, oaepHash: 'sha256' }, Buffer.from(JSON.stringify(packet)));
  return { code: 'L1.' + encrypted.toString('base64'), mark: check(encrypted) };
}
export async function wizard(api, ask, show) {
  const action = await ask('1 新配对 · 2 撤销来源授权 > ');
  if (action === '2') {
    const rows = (await api('mcp-readers')).items.filter(
      (r) => r.sharePolicy?.peerExport && r.state === 'ACTIVE',
    );
    rows.forEach((r, i) => show(i + 1, r.name, r.expiresAt));
    const r = rows[Number(await ask('选择撤销编号 > ')) - 1];
    if (r && (await ask('输入 REVOKE 确认 > ')) === 'REVOKE')
      await api('mcp-readers/' + r.readerId, null, 'DELETE');
    return;
  }
  if (action !== '1') return;
  const { key, mark } = recipient(await ask('粘贴 Mac 临时公钥 > '));
  show('请核对 Mac 公钥码', mark);
  if ((await ask('输入 Mac 显示的公钥码 > ')) !== mark) throw Error();
  const origin = await ask('Mac 可访问的私网 HTTPS 地址，包含端口 > ');
  if (!/^https:\/\/[a-zA-Z0-9.-]+:[0-9]+$/.test(origin) || origin.length > 90 || !new URL(origin).port)
    throw Error();
  const cap = await api('capabilities');
  const rows = (await api('mcp-reader-choices', { query: await ask('搜索会话，可留空 > ') })).items;
  rows.forEach((r, i) => show(i + 1, r.engine, r.backendStoreId, r.taskId ?? r.sessionId));
  const r = rows[Number(await ask('选择一个来源编号 > ')) - 1];
  if (!r) throw Error();
  const { backendStoreId, kind, taskId, sessionId, engine } = r;
  const days = Number(await ask('授权天数 1–30 > '));
  if (!Number.isInteger(days) || days < 1 || days > 30) throw Error();
  const tools = ['xagt_list_targets', 'xagt_list_sessions', 'xagt_get_activity'];
  if ((await ask('额外授权完整历史需输入 HISTORY，默认关闭 > ')) === 'HISTORY')
    tools.push('xagt_read_history', 'xagt_search_history');
  const file = await ask('可选单份文本报告的绝对路径，默认留空 > ');
  if (file && resolve(file) !== file) throw Error();
  if (file) tools.push('xagt_list_materials', 'xagt_read_material');
  show(origin, engine, backendStoreId, taskId ?? sessionId, days + ' 天', tools.join(' '), file);
  if ((await ask('输入 SHARE 确认分享 > ')) !== 'SHARE') return;
  let m, g;
  try {
    if (file)
      m = await api('xagt-materials', {
        selectedOnly: true,
        root: dirname(file),
        files: [basename(file)],
        session: { backendStoreId, kind, ...(taskId ? { taskId } : { engine, sessionId }) },
      });
    g = await api('mcp-readers', {
      name: 'Linux-' + (taskId ?? sessionId).slice(-12) + '-' + mark,
      backends: [backendStoreId],
      ...(taskId ? { tasks: [taskId] } : { vendorSessions: [{ engine, sessionId }] }),
      materials: m ? [m.matId] : [],
      expiresInDays: days,
      sharePolicy: { version: 1, mode: 'selected', tools, includeActivityText: false, peerExport: true },
    });
    if (!g.sharePolicy?.peerExport) throw Error();
    const out = invite(key, origin, cap.certificateSha256, g);
    show('五分钟内导入 Mac，核对邀请码', out.mark);
    show(out.code);
    return g.readerId;
  } catch (e) {
    if (g) await api('mcp-readers/' + g.readerId, null, 'DELETE');
    if (m) await api('xagt-materials/' + m.matId, null, 'DELETE').catch(() => {});
    throw e;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const read = (name) => readFileSync((process.env.DATA_DIR ?? '/data') + '/' + name, 'utf8').trim();
    const { ownerPort } = JSON.parse(read('owner-env.json'));
    if (!Number.isInteger(ownerPort)) throw Error();
    await wizard(
      async (route, body, method = body ? 'POST' : 'GET') => {
        const response = await fetch('http://127.0.0.1:' + ownerPort + '/api/v2/personal-access/' + route, {
          method,
          redirect: 'error',
          headers: {
            authorization: 'Bearer ' + read('owner-token'),
            'x-client-session': read('owner-client-token'),
            'content-type': 'application/json',
          },
          body: body
            ? JSON.stringify({
                ...body,
                ...(route === 'mcp-reader-choices' ? {} : { requestId: randomUUID() }),
              })
            : undefined,
        });
        if (!response.ok) throw Error();
        return response.status === 204 ? {} : response.json();
      },
      (q) => terminal.question(q).then((s) => s.trim()),
      (...args) => console.log(args.join(' ').replace(/[\x00-\x1f\x7f-\x9f]/g, '')),
    );
  } catch {
    console.error('操作未完成，请核对输入、来源授权列表和网关版本。');
    process.exitCode = 1;
  } finally {
    terminal.close();
  }
}
