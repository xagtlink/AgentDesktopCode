"""Local ChatGPT app-server -> installed Link MCP -> synthetic loopback source.
Offline by default. --live adds a synthetic ChatGPT subscription test.
No live Reader or persistent MCP registration.
"""
import argparse
import hashlib
import http.server
import json
import os
from pathlib import Path
import queue
import secrets
import signal
import subprocess
import tempfile
import threading
import time
import tomllib
from contextlib import contextmanager
from datetime import datetime, timezone

SERVER = 'xagt_link_p0'
TOOLS = ('xagt_list_targets', 'xagt_list_sessions', 'xagt_get_activity')


def check(condition, message):
    if not condition:
        raise RuntimeError(message)


class Source(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        self.connection.settimeout(3)
        try:
            n = int(self.headers.get('Content-Length', '0'))
            if (self.path != '/api/xagt/v1/read' or not 0 < n <= 8192
                    or self.headers.get('Authorization') != 'Bearer ' + self.server.fake):
                return self.send_error(403)
            req = json.loads(self.rfile.read(n))
            index = len(self.server.calls)
            if index >= len(TOOLS) or req != dict(version=1, tool=TOOLS[index],
                                                   arguments=self.server.inputs[index]):
                return self.send_error(400)
            self.server.calls.append(TOOLS[index])
            result = dict(schemaVersion='xagt-read/1', source={'deviceName': 'P0 Mac'},
                          observedAt=datetime.now(timezone.utc).isoformat(),
                          coverage=dict(level='FULL', limitations=[]), data=self.server.rows[index])
            body = json.dumps(dict(version=1, ok=True, result=result)).encode()
        except (ValueError, OSError):
            return self.send_error(400)
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)


@contextmanager
def host(binary, config):
    with tempfile.TemporaryDirectory(prefix='xagt-p0-') as tmp:
        home = Path(tmp).resolve()
        codex = home / '.codex'
        codex.mkdir(mode=0o700)
        (codex / 'config.toml').write_text(config)
        env = dict(HOME=str(home), CODEX_HOME=str(codex), TMPDIR=str(home),
                   PATH='/usr/bin:/bin:/usr/sbin:/sbin')
        proc = subprocess.Popen([binary, 'app-server'], env=env, cwd=home,
                                stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, text=True, start_new_session=True)
        replies = queue.Queue()

        def read():
            for line in proc.stdout:
                replies.put(line)
            replies.put(None)

        reader = threading.Thread(target=read, daemon=True)
        reader.start()

        def rpc(method, params, notify=False):
            rid = secrets.randbits(30)
            req = dict(method=method, params=params)
            if not notify:
                req['id'] = rid
            print(json.dumps(req), file=proc.stdin, flush=True)
            if notify:
                return
            deadline = time.monotonic() + 30
            while True:
                try:
                    line = replies.get(timeout=max(0, deadline - time.monotonic()))
                except queue.Empty:
                    raise TimeoutError(method) from None
                check(line, 'host exited during ' + method)
                msg = json.loads(line)
                if msg.get('id') == rid:
                    if 'error' in msg:
                        raise RuntimeError(method + ': ' + msg['error']['message'][:300])
                    return msg['result']
                if 'id' in msg:
                    raise RuntimeError('Unexpected server request: ' + msg.get('method', '?'))

        try:
            rpc('initialize', dict(clientInfo=dict(name='xagt_smoke', title='XAGT P0', version='1'),
                                   capabilities=dict(experimentalApi=True)))
            rpc('initialized', {}, True)
            thread = rpc('thread/start', dict(ephemeral=True, cwd=str(home),
                                              approvalPolicy='never', sandbox='read-only'))
            yield rpc, thread['thread']['id']
        finally:
            proc.stdin.close()
            try:
                proc.wait(timeout=4)
            except subprocess.TimeoutExpired:
                os.killpg(proc.pid, signal.SIGKILL)
                proc.wait()
            reader.join(timeout=2)
            proc.stdout.close()


def chat(binary, config, marker):
    """Exercise the signed-in desktop bundle with process-local settings only."""
    settings = tomllib.loads(config)['mcp_servers'][SERVER]
    cmd = [binary, 'exec', '--ignore-user-config', '--ephemeral', '--skip-git-repo-check',
           '--sandbox', 'read-only', '--json', '-c', 'web_search="disabled"',
           '-c', 'features.multi_agent=false', '-c', 'features.apps=false',
           '-c', 'features.plugins=false', '-c', 'features.shell_tool=false']
    for k, v in settings.items():
        if k != 'env':
            cmd += ['-c', f'mcp_servers.{SERVER}.{k}={json.dumps(v)}']
    cmd += ['-c', f'mcp_servers.{SERVER}.env_vars={json.dumps(list(settings["env"]))}']
    cmd.append('只使用 xagt_link_p0 的 XAGT MCP 只读工具，查唯一目标的唯一会话的当前进度。'
               '不要用终端、文件、其他服务或其他代理。仅原样输出活动记录的 goal 值。不可用就回答 UNAVAILABLE。')
    with tempfile.TemporaryDirectory(prefix='xagt-turn-') as cwd:
        env = dict(HOME=str(Path.home()), PATH='/usr/bin:/bin:/usr/sbin:/sbin',
                   TMPDIR=cwd, **settings['env'])
        proc = subprocess.Popen(cmd, cwd=cwd, env=env, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, text=True, start_new_session=True)
        try:
            stdout, _ = proc.communicate(timeout=120)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait()
            raise
    events = [json.loads(line) for line in stdout.splitlines() if line.startswith('{')]
    items = [e['item'] for e in events if e.get('type') == 'item.completed']
    check(proc.returncode == 0, 'ChatGPT test failed')
    trace = [i.get('tool') for i in items if i.get('type') == 'mcp_tool_call']
    check(trace == list(TOOLS), 'missing or unexpected MCP trace')
    check(any(i.get('type')=='agent_message' and i.get('text','').strip()==marker for i in items),
          'live reply did not match hidden marker')


def desktop_probe(directory, config, marker, stub):
    """Serve one desktop call sequence. Never edit the host's trust settings."""
    directory = directory.resolve(strict=True)
    check(directory != Path.home() and directory.is_dir(), 'Use a dedicated test folder')
    folder = directory / '.codex'
    folder.mkdir(mode=0o700)  # Refuse to touch any pre-existing .codex.
    path = folder / 'config.toml'
    try:
        with path.open('x') as out:
            out.write(config)
        print('desktop ready, expected SHA-256:', hashlib.sha256(marker.encode()).hexdigest(),
              flush=True)
        print('Ask for the goal of the only XAGT session. Waiting up to 180 seconds.', flush=True)
        deadline = time.monotonic() + 180
        while len(stub.calls) < 3 and time.monotonic() < deadline:
            time.sleep(.2)
        check(stub.calls == list(TOOLS), 'desktop trace incomplete')
        print('RPC trace received. Independently verify the desktop reply digest.', flush=True)
    finally:
        if path.is_file() and not path.is_symlink() and path.read_text() == config:
            path.unlink()
        if not any(folder.iterdir()):
            folder.rmdir()


def smoke(binary, app, live, desktop_dir):
    root = app / 'Contents/Resources'
    node, script = root / 'node', root / 'xagt-collab-mcp.mjs'
    check(node.is_file() and script.is_file(), 'Missing Link resources')
    marker, target, session = [secrets.token_hex(16) for _ in range(3)]
    with http.server.HTTPServer(('127.0.0.1', 0), Source) as stub:
        stub.fake = secrets.token_hex(24)
        stub.calls = []
        stub.inputs = [{}, dict(targetRef=target), dict(sessionRef=session)]
        stub.rows = [dict(targets=[dict(targetRef=target, authorized=True, online=True)]),
                     dict(sessions=[dict(sessionRef=session, kind='MANAGED_TASK')]),
                     dict(state='RUNNING', goal=marker)]
        config = f'''
[mcp_servers.{SERVER}]
command = {json.dumps(str(node))}
args = [{json.dumps(str(script))}]
enabled_tools = {json.dumps(TOOLS)}
env = {{ XAGT_GATEWAY_URL = "http://127.0.0.1:{stub.server_port}", XAGT_READER_TOKEN = "{stub.fake}" }}
'''
        runner = threading.Thread(target=stub.serve_forever, daemon=True)
        runner.start()
        try:
            with host(binary, config) as (rpc, tid):
                for _ in range(50):
                    rows = rpc('mcpServerStatus/list', dict(threadId=tid, serverName=SERVER))['data']
                    if rows and rows[0]['runtimeStatus'] == 'connected':
                        break
                    time.sleep(.1)
                check(rows and rows[0]['name'] == SERVER, 'MCP not registered')
                row = rows[0]
                check(set(row['tools']) == set(TOOLS),
                      f"Unexpected inventory: {row['runtimeStatus']} {list(row['tools'])}")
                args = {}
                for i, tool in enumerate(TOOLS):
                    result = rpc('mcpServer/tool/call', dict(threadId=tid, server=SERVER,
                                                            tool=tool, arguments=args))
                    check(not result.get('isError'), tool + ' failed')
                    data = result['structuredContent']['data']
                    if i == 0:
                        args = dict(targetRef=data['targets'][0]['targetRef'])
                    elif i == 1:
                        args = dict(sessionRef=data['sessions'][0]['sessionRef'])
                    else:
                        check(data['goal'] == marker, 'marker mismatch')
            if live or desktop_dir:
                marker = secrets.token_hex(16)
                stub.rows[2]['goal'] = marker
                check(stub.calls == list(TOOLS), 'incomplete host trace')
                stub.calls.clear()
                if live:
                    chat(binary, config, marker)
                else:
                    desktop_probe(desktop_dir, config, marker, stub)
            with host(binary, '') as (rpc, tid):
                inventory = rpc('mcpServerStatus/list', dict(threadId=tid))['data']
                check(not any(x['name'] == SERVER for x in inventory), 'MCP still present')
                try:
                    denied = rpc('mcpServer/tool/call', dict(threadId=tid, server=SERVER,
                                                             tool=TOOLS[0], arguments={}))
                except RuntimeError as err:
                    check(str(err).startswith('mcpServer/tool/call:'), 'unexpected host failure')
                else:
                    check(denied.get('isError'), 'clean host invoked removed tool')
            check(stub.calls == list(TOOLS), 'unexpected RPC trace')
        finally:
            stub.shutdown()
            runner.join()
    print(json.dumps(dict(app=app.name, sha256=hashlib.sha256(script.read_bytes()).hexdigest(),
                          liveCli=live, desktopTrace=bool(desktop_dir), calls=stub.calls,
                          hostMarkerMatched=True, cleanHost=True)))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--binary', type=Path, default=Path(
        '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'))
    parser.add_argument('--app', type=Path, action='append')
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--desktop-dir', type=Path, help='Temporary MCP in a dedicated test project')
    mode.add_argument('--live', action='store_true', help='Use signed-in ChatGPT for one test turn per app')
    opts = parser.parse_args()
    if opts.desktop_dir and len(opts.app or []) > 1:
        parser.error("Use one bundle per desktop test")
    for bundle in opts.app or [Path('/Applications/xagt link.app')]:
        smoke(opts.binary.resolve(), bundle.resolve(), opts.live, opts.desktop_dir)
