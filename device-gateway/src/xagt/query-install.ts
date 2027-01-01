import { dirname, join, resolve } from 'node:path';
import { readFileSync, lstatSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { strToU8, zipSync } from 'fflate';
import { families, type Family } from './query-tools.js';
import { xfail } from './common.js';

// A Link restart may choose another owner port. Only update the locator of a
// previously installed profile. Never carry a new account's grant into it.
export function updatePort(dataDir: string, port: number) {
  const dir = join(dataDir, 'query-mcp');
  for (const family of families) {
    try {
      const path = join(dir, family + '.json'),
        info = lstatSync(path);
      if (
        !lstatSync(dir).isDirectory() ||
        !info.isFile() ||
        info.size > 2048 ||
        (process.platform !== 'win32' && (info.mode & 0o077) !== 0)
      )
        continue;
      const old = JSON.parse(readFileSync(path, 'utf8'));
      if (old.port === port || old.family !== family || !/^[a-f0-9]{64}$/.test(old.token)) continue;
      const temp = path + '.' + randomUUID();
      writeFileSync(temp, JSON.stringify({ ...old, port }), { mode: 0o600, flag: 'wx' });
      renameSync(temp, path);
    } catch {
      /* No installation yet or profile no longer available. */
    }
  }
}

export function installation(
  dataDir: string,
  port: number,
  token: (agent: Family) => string,
  gateway = process.argv[1]!,
  fileToken?: (agent: Family) => string,
) {
  const root = resolve(dataDir, 'query-mcp');
  const script = join(dirname(resolve(gateway)), 'xagt-collab-mcp.mjs');
  if (!lstatSync(script).isFile()) xfail('UNSUPPORTED', '请使用包含 MCP 组件的 Link 安装包。');
  const folder = (...parts: string[]) => {
    let dir = root;
    for (const part of ['', ...parts]) {
      dir = join(dir, part);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const s = lstatSync(dir);
      if (!s.isDirectory() || (process.platform !== 'win32' && (s.mode & 0o077) !== 0)) xfail('SCOPE_DENIED');
    }
    return dir;
  };
  const save = (path: string, value: string | Uint8Array) => {
    const temp = path + '.' + randomUUID();
    writeFileSync(temp, value, { flag: 'wx', mode: 0o600 });
    renameSync(temp, path);
    return path;
  };
  const profile = (agent: Family) => join(root, agent + '.json');
  const command = (agent: Family) => ({
    command: process.execPath,
    args: [script, '--link-query', profile(agent)],
  });
  const spec = (agent: Family) => JSON.stringify({ mcpServers: { 'xagt-link': command(agent) } }, null, 2);
  folder();
  for (const agent of families)
    save(
      profile(agent),
      JSON.stringify({ port, family: agent, token: token(agent), fileToken: fileToken?.(agent) }),
    );
  const name = 'xagt-link',
    version = '1.0.0',
    description = fileToken
      ? 'Query and transfer files between your own Link computers.'
      : 'Read sessions and list files on your own Link computers.';
  const market = save(
    join(folder('market', '.agents', 'plugins'), 'marketplace.json'),
    JSON.stringify({
      name: 'xagt-local',
      interface: { displayName: 'xagt Link' },
      plugins: [
        {
          name,
          source: { source: 'local', path: './plugins/' + name },
          policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
          category: 'Developer Tools',
        },
      ],
    }),
  );
  const base = ['market', 'plugins', name];
  save(
    join(folder(...base, '.codex-plugin'), 'plugin.json'),
    JSON.stringify({
      name,
      version,
      description,
      author: { name: 'xagt Link' },
      mcpServers: './.mcp.json',
      interface: {
        displayName: 'xagt Link',
        shortDescription: description,
        longDescription: description,
        developerName: 'xagt Link',
        category: 'Developer Tools',
      },
    }),
  );
  save(join(folder(...base), '.mcp.json'), spec('codex'));
  const claude = save(
    join(root, 'xagt-link.zip'),
    zipSync({
      '.claude-plugin/plugin.json': strToU8(JSON.stringify({ name, version, description })),
      '.mcp.json': strToU8(spec('claude')),
    }),
  );
  const codex = 'codex://plugins/' + name + '?marketplacePath=' + encodeURIComponent(market);
  const grok =
    'cursor://anysphere.cursor-deeplink/mcp/install?name=' +
    name +
    '&config=' +
    encodeURIComponent(Buffer.from(JSON.stringify(command('grok'))).toString('base64'));
  const guide = save(
    join(root, 'README.md'),
    [
      '# xagt Link 跨机查询',
      '',
      '这是本机安装说明，可直接交给本机 AI。只安装你选择的客户端。保留已有配置，不要上传或展示同目录的凭证文件。换账号后在 Link 重新生成。',
      '',
      ...(fileToken
        ? [
            '已开启同账号文件收发。重启 MCP 后可用 xagt_fetch_files 取件，xagt_send_files 发送。用 xagt_transfer_status 查询保存路径。仅按用户明确指定的范围传输。',
            '',
          ]
        : []),
      '## Codex',
      '在桌面版打开 [安装 xagt Link](' +
        codex +
        ')，核对本地插件来源后确认。若链接未唤起，可从插件市场手动添加本地市场文件。',
      '',
      market,
      '',
      '## Claude',
      '在桌面版 Plugins → Add → Upload plugin 中选择下面的 ZIP，确认启用本地 MCP。Code 和聊天的授权沿用客户端设置。',
      '',
      claude,
      '',
      '## Grok Build',
      '在 Grok Build 打开 [安装 xagt Link](' +
        grok +
        ')。若系统打开其他应用，请取消，在 Grok 的 MCP 设置里添加下列本地 stdio 服务。',
      '',
      spec('grok'),
      '',
      '## 验证',
      '新开会话，输入「请用 xagt_list_cluster 列出我的电脑和 Agent」。在 Link 的 MCP 页查看客户端名称、最近连接和查询时间。没有成功查询前，请核对客户端是否启用插件，Link 是否在线并登录。',
      '',
      '历史只供参考。查询只读，不运行历史命令。关闭全部查询会同时拒绝其他电脑的查询。单项关闭只停用这个安装入口。',
    ].join('\n'),
  );
  return { guide, codex, claude, grok };
}
