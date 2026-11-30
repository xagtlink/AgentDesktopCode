#!/usr/bin/env python3
"""PreToolUse bridge: agent tool call -> device-gateway approvals -> phone.

Spawned by the agent for every tool call. Reads the hook payload on stdin,
asks the paired phone through the gateway's loopback hooks surface, and prints
the agent-dialect decision on stdout.

Fail-open contract: any error, any unreachable gateway, no paired phone, or a
poll timeout exits 0 with NO output — the agent then falls back to its own
permission flow (for codex that means the call proceeds; the phone path must
never strand a tool call).

Config: ~/.agent-gateway/hooks.json {"port": N, "tokenFile": path}
Session auto-approve: ~/.agent-gateway/auto-{session_id} marker file.

Usage: agent_pre_tool.py <agent>     (agent = claude, codex, ...)
"""

# `X | Y` annotations appear in signatures below; keep them lazy so the hook
# still loads on the 3.8/3.9 system pythons old macOS CLTs ship.
from __future__ import annotations

import json
import os
import secrets
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

POLL_INTERVAL_S = 2.0
ANSWER_TIMEOUT_S = 290.0

# Tools worth a phone card. Everything else exits silently and the agent's own
# permission logic decides — unknown new tools fail safe to the desktop.
RISKY = {
    "claude": {"Write", "Edit", "MultiEdit", "NotebookEdit", "Bash",
               "WebFetch", "WebSearch"},
}
# Codex names are less stable, so the filter inverts: ask for everything
# except this known-harmless set (mirrors the pattern other bridges use).
HARMLESS = {
    "codex": {"update_plan", "web_search", "view_image", "read_file",
              "list_dir", "grep", "glob"},
    "gemini": {"read_file", "read_many_files", "list_directory", "glob",
               "grep_search", "search_file_content", "google_web_search",
               "web_fetch", "write_todos", "activate_skill", "get_internal_docs"},
}


# Newer claude builds (2.1.x desktop/cowork) emit lowercase tool names —
# exec/write/edit/read/get_output. A case-sensitive RISKY whitelist misses
# every one of them, which silently allows writes in phone mode. Match on the
# lowercased name so both dialects ask.
RISKY_LOWER = {"write", "edit", "multiedit", "notebookedit", "bash", "exec",
               "shell", "apply_patch", "patch", "webfetch", "websearch"}


def worth_asking(agent: str, tool: str) -> bool:
    if tool.startswith("mcp__") or tool.startswith("MCP:"):
        return True
    if tool.lower() in RISKY_LOWER:
        return True
    if agent in RISKY:
        return tool in RISKY[agent]
    return tool not in HARMLESS.get(agent, set())


def log(msg: str) -> None:
    try:
        p = Path.home() / ".agent-gateway" / "hooks.log"
        p.parent.mkdir(parents=True, exist_ok=True)
        with p.open("a") as f:
            f.write(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {msg}\n")
    except OSError:
        pass


def load_config() -> dict | None:
    try:
        cfg = json.loads((Path.home() / ".agent-gateway" / "hooks.json").read_text())
        if cfg.get("port") and cfg.get("tokenFile"):
            return cfg
    except (OSError, ValueError):
        pass
    return None


def read_token(cfg: dict) -> str | None:
    try:
        token = Path(cfg["tokenFile"]).read_text().strip()
        return token or None
    except OSError:
        return None


def call(cfg: dict, token: str, method: str, path: str,
         body: dict | None = None, timeout: float = 5.0) -> dict | None:
    req = urllib.request.Request(
        f"http://127.0.0.1:{cfg['port']}{path}",
        data=json.dumps(body).encode() if body is not None else None,
        headers={"authorization": f"Bearer {token}",
                 "content-type": "application/json"},
        method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
            return json.loads(res.read())
    except (OSError, urllib.error.HTTPError, ValueError) as e:
        log(f"{method} {path} failed: {e}")
        return None


def approve_out(agent: str, event: str) -> str:
    if agent == "gemini":
        # Gemini BeforeTool dialect: top-level decision field.
        return json.dumps({"decision": "allow"})
    if event == "PermissionRequest":
        return json.dumps({"hookSpecificOutput": {
            "hookEventName": "PermissionRequest",
            "decision": {"behavior": "allow"}}})
    # Codex wire dialect is allow/deny/ask. In "phone" posture the bridge
    # spawns codex with danger-full-access, so the phone card here IS the
    # permission layer — "allow" is a real grant, not a deferral to a second
    # gate (this path only runs when agent_mode == "phone").
    return json.dumps({"hookSpecificOutput": {
        "hookEventName": "PreToolUse", "permissionDecision": "allow"}})


def block_out(agent: str, event: str, reason: str) -> str:
    if agent == "gemini":
        return json.dumps({"decision": "deny", "reason": reason})
    if event == "PermissionRequest":
        return json.dumps({"hookSpecificOutput": {
            "hookEventName": "PermissionRequest",
            "decision": {"behavior": "deny", "message": reason}}})
    return json.dumps({"hookSpecificOutput": {
        "hookEventName": "PreToolUse",
        "permissionDecision": "deny",
        "permissionDecisionReason": reason}})


# Fields the phone needs to decide — everything else (file bodies, patches,
# env blobs) stays on the Mac instead of riding the relay to the phone.
SAFE_INPUT_KEYS = {"file_path", "path", "command", "url", "query", "pattern",
                   "notebook_path", "old_path", "new_path", "files",
                   "reason", "grantRoot", "permissions", "additionalPermissions",
                   "proposedExecpolicyAmendment", "proposedNetworkPolicyAmendment"}
INPUT_VALUE_LIMIT = 500
# "Allow this session" flags are session-scoped, not forever — expire them.
AUTO_MARKER_TTL_S = 24 * 3600


def safe_input(tool_input: dict) -> dict:
    if not isinstance(tool_input, dict):
        return {}
    out = {}
    for key in SAFE_INPUT_KEYS:
        value = tool_input.get(key)
        if isinstance(value, list):
            value = " ".join(str(v) for v in value)
        if isinstance(value, dict):
            value = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
        if value is not None:
            out[key] = str(value)[:INPUT_VALUE_LIMIT]
    return out


def prune_markers() -> None:
    try:
        root = Path.home() / ".agent-gateway"
        cutoff = time.time() - AUTO_MARKER_TTL_S
        for flag in root.glob("auto-*"):
            try:
                if flag.stat().st_mtime < cutoff:
                    flag.unlink()
            except OSError:
                pass
    except OSError:
        pass


def question_for(tool: str, tool_input: dict) -> str:
    path = tool_input.get("file_path") or tool_input.get("path") or ""
    cmd = tool_input.get("command") or ""
    if isinstance(cmd, list):
        cmd = " ".join(str(c) for c in cmd)
    cmd = str(cmd).strip()
    if tool in ("Write", "write_file"):
        return f"创建 / 覆写: {path or '一个文件'}"
    if tool in ("Edit", "MultiEdit", "NotebookEdit", "apply_patch", "replace_in_file",
                "replace", "edit"):
        return f"编辑: {path or '一个文件'}"
    if tool in ("Bash", "shell", "run_shell_command", "Shell", "run_terminal_cmd",
                "exec_command", "shell_command", "unified_exec", "local_shell"):
        return f"运行: {cmd[:140]}"
    if tool in ("WebFetch", "WebSearch", "web_fetch", "google_web_search"):
        detail = tool_input.get("url") or tool_input.get("query") or ""
        return f"{tool}: {str(detail)[:140]}"
    if tool.startswith("mcp__"):
        return f"允许 MCP 工具 {tool}?"
    return f"允许 {tool}?"


def permission_question(payload: dict, tool_input: dict, fallback: str) -> str:
    """Summarize WHAT a PermissionRequest asks for — a bare tool name makes the
    phone owner approve blind. Codex may hoist the ask's substance to the
    payload level, so merge both surfaces before rendering."""
    src = dict(tool_input) if isinstance(tool_input, dict) else {}
    for key in ("reason", "permissions", "additionalPermissions", "grantRoot",
                "proposedExecpolicyAmendment", "proposedNetworkPolicyAmendment"):
        if src.get(key) is None and payload.get(key) is not None:
            src[key] = payload[key]
    reason = str(src.get("reason") or "").strip()
    spec = next((src[k] for k in ("permissions", "additionalPermissions",
                                  "proposedExecpolicyAmendment",
                                  "proposedNetworkPolicyAmendment")
                 if src.get(k) is not None), None)
    if spec is not None:
        try:
            spec = json.dumps(spec, ensure_ascii=False, separators=(",", ":"))[:220]
        except (TypeError, ValueError):
            spec = None
    if reason and spec:
        return f"{reason[:120]} — {spec}"
    return reason or spec or fallback


def agent_mode(agent: str) -> str:
    """Owner-picked CLI-session posture from ~/.agent-gateway/agent-modes.json
    (Agent Link popover's CLI 会话权限 menu — owner-run sessions only; spawned
    phone sessions never reach this). "phone" asks the phone for risky calls.
    "workspace" is OUR deterministic confinement: this script denies calls
    that touch user files outside the project (the spawned OS sandbox is only
    a backstop). "open"/"unmanaged" abstain — nothing decides. CLI interception
    is opt-in: an absent or unreadable modes file defaults to unmanaged so a
    corrupted state can never hijack a desktop or terminal session."""
    try:
        modes = json.loads((Path.home() / ".agent-gateway" / "agent-modes.json").read_text())
        mode = modes.get(agent)
        if mode in ("workspace", "open", "phone"):
            return mode
    except (OSError, ValueError, AttributeError):
        pass
    return "unmanaged"


# Credential dirs stay out of reach even in modes that otherwise ignore
# hidden tool dirs — a confinement mode that leaks ~/.ssh confines nothing.
SECRET_DIRS = (".ssh", ".gnupg", ".aws", ".azure", ".kube")


def _violates_workspace(path: str, cwd_root: str, home: str) -> bool:
    """True when a resolved path reaches user content outside the project:
    anything under $HOME that is neither inside the project nor a hidden
    tool dir (.cache/.npm/...). Paths outside $HOME (system dirs, /tmp
    scratch) are the execution substrate and stay allowed."""
    if path == cwd_root or path.startswith(cwd_root + os.sep):
        return False
    if not (path == home or path.startswith(home + os.sep)):
        return False
    rel = path[len(home):].lstrip(os.sep)
    top = rel.split(os.sep, 1)[0] if rel else ""
    if top in SECRET_DIRS:
        return True
    return not top.startswith(".")


def _resolve_path(token: str, cwd_root: str) -> str:
    t = os.path.expandvars(os.path.expanduser(token.strip()))
    if not os.path.isabs(t):
        t = os.path.join(cwd_root, t)
    return os.path.realpath(t)


def workspace_ok(tool_input: dict, cwd: str) -> bool:
    """Agent Link's own confinement check — deterministic, engine-neutral.
    Scans declared path fields and path-looking shell tokens; a call is
    denied when any of them resolves to user content outside the project.
    Heuristic by design: it guards the boundary, it is not a parser-proof
    sandbox (the OS sandbox argv remains the write backstop)."""
    cwd_root = os.path.realpath(cwd or os.sep)
    home = os.path.realpath(str(Path.home()))
    if not isinstance(tool_input, dict):
        return True
    for key in ("file_path", "path", "old_path", "new_path", "notebook_path"):
        v = tool_input.get(key)
        if isinstance(v, str) and v.strip():
            if _violates_workspace(_resolve_path(v, cwd_root), cwd_root, home):
                return False
    files = tool_input.get("files")
    if isinstance(files, list):
        for v in files:
            if isinstance(v, str) and v.strip():
                if _violates_workspace(_resolve_path(v, cwd_root), cwd_root, home):
                    return False
    cmd = tool_input.get("command")
    text = " ".join(str(c) for c in cmd) if isinstance(cmd, list) else cmd
    if isinstance(text, str):
        for tok in text.split():
            t = tok.strip("\"'")
            while t and (t[0].isdigit() or t[0] in "><"):
                t = t[1:]  # attached redirections: >out, 2>log, <in
            t = t.strip("\"'")
            if "=" in t and not t.startswith(("/", "~", ".")):
                t = t.split("=", 1)[1]  # FLAG=path / VAR=path → check RHS
            if not t or "://" in t or t.startswith("/dev"):
                continue
            looks_path = (t.startswith(("/", "~", ".")) or "/" in t
                          or "$HOME" in t or "${HOME}" in t)
            if not looks_path:
                continue
            if _violates_workspace(_resolve_path(t, cwd_root), cwd_root, home):
                return False
    return True


_SHELL_NAMES = {"sh", "bash", "zsh", "env", "dash", "python", "python3"}


def desktop_host() -> bool:
    """True when the codex that spawned us lives inside a .app bundle
    (ChatGPT desktop, Codex.app) rather than a bare CLI/bridge binary.
    Walks past generic shell wrappers to the nearest real ancestor —
    stopping there, NOT continuing to the terminal, is what keeps a CLI
    codex launched from Terminal.app from misreading as desktop."""
    pid = os.getppid()
    try:
        for _ in range(8):
            if pid <= 1:
                return False
            out = subprocess.check_output(
                ["ps", "-p", str(pid), "-o", "command=", "-o", "ppid="],
                text=True, timeout=2).strip()
            if not out:
                return False
            cmd, _, ppid = out.rpartition(" ")
            exe = cmd.split(None, 1)[0].rsplit("/", 1)[-1] if cmd.split() else ""
            if exe in _SHELL_NAMES:
                pid = int(ppid)
                continue
            return ".app/" in cmd
    except Exception:
        return False
    return False


def session_auto(agent: str, session_id: str) -> bool:
    base = Path.home() / ".agent-gateway"
    if session_id and (base / f"auto-{agent}-{session_id}").exists():
        return True
    # ChatGPT.app fragments one conversation across several codex session ids
    # (chat turn UUID + codenamed exec sessions), so a desktop approval is
    # scoped to the app host itself rather than any single session id.
    if (base / f"auto-{agent}-desktop").exists() and desktop_host():
        return True
    return False


def mark_session_auto(agent: str, session_id: str, desktop: bool = False) -> None:
    suffix = "desktop" if desktop else session_id
    if not suffix:
        return
    try:
        flag = Path.home() / ".agent-gateway" / f"auto-{agent}-{suffix}"
        flag.parent.mkdir(parents=True, exist_ok=True)
        flag.write_text(str(time.time()))
    except OSError:
        pass


def bot_workspace_decision(payload: dict, event: str, tool: str, inputs: dict) -> int:
    """Use only this Bot's gateway and its originating phone's one-shot answer."""
    if not isinstance(inputs, dict):
        inputs = {}
    details = dict(inputs)
    if "cmd" in details and "command" not in details:
        details["command"] = details["cmd"]
    if event == "PreToolUse":
        if tool in ("mcp__link_bot__xagt_bot_spawn", "xagt_bot_spawn", "mcp__link_bot__xagt_bot_answer_approval", "xagt_bot_answer_approval", "mcp__files__ask_user", "request_permissions"):
            return 0  # the gateway or native tool asks once for this operation
        if os.environ.get("AGENT_LINK_MODE") != "phone" and workspace_ok(details, payload.get("cwd", "")):
            return 0
        # Explicit escalations get their card at PermissionRequest.
        if details.get("sandbox_permissions") == "require_escalated":
            return 0
    elif event != "PermissionRequest":
        return 0
    for key in SAFE_INPUT_KEYS:
        if key in payload and key not in details:
            details[key] = payload[key]
    origin = os.environ.get("AGENT_LINK_BOT_GATEWAY", "")
    from urllib.parse import urlparse
    url = urlparse(origin)
    state = "UNAVAILABLE"
    if url.scheme == "http" and url.hostname == "127.0.0.1" and url.path == "":
        question = permission_question(payload, details, question_for(tool, details))
        args = {"requestKey": secrets.token_hex(16), "tool": tool,
                "question": ("工作区权限 · " + question)[:1000], "details": safe_input(details)}
        body = {"operation": "workspace_approval", "arguments": args,
                "threadId": payload.get("session_id") or payload.get("conversation_id")}
        deadline = time.monotonic() + 240
        while time.monotonic() < deadline:
            reply = call({"port": url.port}, os.environ.get("XAGT_BOT_TOKEN", ""),
                         "POST", "/api/xagt/v1/bot-tasks", body)
            state = ((reply or {}).get("result") or {}).get("state", "UNAVAILABLE")
            if state != "PENDING":
                break
            time.sleep(POLL_INTERVAL_S)
    print(approve_out("codex", event) if state == "APPROVED" else
          block_out("codex", event, "本次操作未获得手机授权：" + state))
    return 0


def main() -> int:
    agent = sys.argv[1] if len(sys.argv) > 1 else "claude"
    try:
        payload = json.loads(sys.stdin.read() or "{}")
    except ValueError:
        return 0  # not a payload we understand — desktop flow

    event = payload.get("hook_event_name") or payload.get("hookEventName") or ""
    tool = payload.get("tool_name") or payload.get("toolName") or ""
    tool_input = payload.get("tool_input") or payload.get("toolInput") or {}
    session_id = payload.get("session_id") or payload.get("conversation_id") or ""
    cwd = payload.get("cwd") or payload.get("workdir") or ""
    tool_use_id = (payload.get("tool_use_id") or payload.get("toolUseId")
                   or payload.get("tool_call_id") or "")

    # A spawned Claude executor uses the CLI's native permission prompt. Its
    # registered Link hook must defer so one operation produces one decision.
    if agent in ("claude", "claude-desktop") and os.environ.get("AGENT_LINK_TASK") and os.environ.get("AGENT_LINK_NATIVE_PROMPT") == "1":
        return 0

    if sys.argv[2:] == ["--bot-workspace"]:
        return bot_workspace_decision(payload, event, tool, tool_input)

    prune_markers()
    log(f"DEBUG event={event!r} tool={tool!r} session={session_id[:12]!r} keys={sorted(payload.keys())}")

    # Master switch: Agent Link's "手机协同" toggle writes link.state; off
    # means every tool call passes silently to the desktop dialog.
    try:
        state = json.loads((Path.home() / ".agent-gateway" / "link.state").read_text())
        if state.get("enabled") is False:
            return 0
    except (OSError, ValueError):
        pass  # no state file — cooperative mode stays on

    # Two channels. The bridge marks ITS spawned sessions AGENT_LINK_TASK —
    # those are the phone channel: the phone is the gate by design and the
    # CLI modes file is never consulted. Everything without the marker is an
    # owner-run CLI session (terminal, desktop app) governed by the CLI
    # 会话权限 modes:
    #   open      → abstain; the call proceeds.
    #   workspace → deterministic deny when the call reaches user content
    #               outside the project; PermissionRequest escalations deny
    #               too. Otherwise abstain — the OS sandbox argv backstops
    #               writes the heuristic could miss.
    #   phone     → the phone card decides below.
    #   unmanaged → same as open but the /bin/sh shim exits before Python
    #               even starts; reaching here means the mode changed without
    #               a reshim — treat as open.
    mode = "phone" if os.environ.get("AGENT_LINK_TASK") else agent_mode(agent)
    # Launch-picked 授权模式 rides the spawn env and overrides both defaults:
    # a phone session can pin workspace confinement or open abstention.
    override = os.environ.get("AGENT_LINK_MODE", "")
    if override in ("workspace", "phone", "open"):
        mode = override
    # Our own bridge MCP tools (files_stage / ask_user / ask_user_check) — the
    # card or staged file IS the user-facing surface, so the call itself is
    # always allowed, in every mode including workspace. Headless claude
    # auto-denies unapproved MCP tools; without this the phone could never be
    # asked anything. Owner-run sessions never get the files MCP injected, so
    # this branch is unreachable outside phone-spawned tasks.
    if tool.startswith(("mcp__files__", "files__", "files.")):
        print(approve_out(agent, event))
        return 0
    if mode in ("open", "unmanaged"):
        return 0
    if mode == "workspace":
        if event == "PermissionRequest" or not workspace_ok(tool_input, cwd):
            print(block_out(agent, event,
                            "仅限工作区模式：不碰工作区外的用户文件。"))
        return 0

    # Codex phone posture runs workspace-write + approval_policy=on-request:
    # in-workspace calls execute under the sandbox unasked, and out-of-work
    # escalations arrive as PermissionRequest. Asking on PreToolUse too would
    # double-prompt the same escalation, and with the hook dead the OS
    # sandbox still confines — fail closed, not open.
    asking = (event == "PermissionRequest"
              or (agent != "codex" and worth_asking(agent, tool)))
    # Gemini marks MCP calls by mcp_context presence, not a name prefix.
    if not asking and agent == "gemini" and payload.get("mcp_context"):
        asking = True
    if not tool or not asking:
        return 0
    if session_auto(agent, session_id):
        log(f"DECISION auto-allow event={event!r} tool={tool!r} session={session_id[:12]!r}")
        print(approve_out(agent, event))
        return 0

    cfg = load_config()
    if cfg is None:
        return 0
    token = read_token(cfg)
    if token is None:
        return 0
    enabled = call(cfg, token, "GET", "/hooks/v1/enabled", timeout=3.0)
    if not enabled or not enabled.get("enabled"):
        return 0  # no paired phone — desktop dialog handles it

    # PermissionRequest payloads carry no tool_use_id — pid keeps concurrent
    # requests in the same turn from colliding on one approval id. The gateway
    # validates approvalId as [A-Za-z0-9._-]; claude tool ids carry ':0#' etc,
    # so anything outside the charset folds to '-'.
    raw_tid = tool_use_id or str(os.getpid())
    safe_tid = "".join(c if c.isalnum() or c in "._-" else "-" for c in raw_tid)
    approval_id = f"{agent}-{safe_tid}-{int(time.time() * 1000)}"[:128]
    question = question_for(tool, tool_input if isinstance(tool_input, dict) else {})
    shown_input = tool_input
    if event == "PermissionRequest":
        question = f"越权请求 · {permission_question(payload, tool_input, question)}"
        shown_input = dict(tool_input) if isinstance(tool_input, dict) else {}
        for key in ("reason", "permissions", "additionalPermissions", "grantRoot",
                    "proposedExecpolicyAmendment", "proposedNetworkPolicyAmendment"):
            if shown_input.get(key) is None and payload.get(key) is not None:
                shown_input[key] = payload[key]
    desktop = desktop_host()
    ask = call(cfg, token, "POST", "/hooks/v1/approvals", body={
        "approvalId": approval_id,
        "agent": agent,
        "toolName": tool,
        "toolInput": safe_input(shown_input),
        "question": question,
        # Desktop-hosted codex grants the whole session on any approval —
        # offering 允许一次 there would promise semantics we don't honor.
        "options": ["本会话允许", "拒绝"] if desktop else ["允许一次", "本会话允许", "拒绝"],
        "projectDir": cwd,
        "sessionRef": session_id,
        "ttlMillis": int(ANSWER_TIMEOUT_S * 1000),
    })
    if not ask or ask.get("state") != "PENDING":
        log(f"DECISION ask-failed abstain tool={tool!r} id={approval_id}")
        return 0
    log(f"DECISION phone-ask tool={tool!r} id={approval_id}")

    deadline = time.time() + ANSWER_TIMEOUT_S
    while time.time() < deadline:
        time.sleep(POLL_INTERVAL_S)
        row = call(cfg, token, "GET", f"/hooks/v1/approvals/{approval_id}", timeout=3.0)
        if row is None:
            continue
        state = row.get("state")
        if state == "PENDING":
            continue
        log(f"DECISION answered state={state!r} id={approval_id}")
        if state == "APPROVED":
            # Desktop-hosted codex re-prompts in-app for every grant — the
            # owner's choice is "one tap covers the session": any approval
            # there implies 本会话允许, no separate option needed.
            if row.get("decision") == "APPROVED_SESSION" or desktop:
                mark_session_auto(agent, session_id, desktop)
            print(approve_out(agent, event))
            return 0
        if state == "DENIED":
            print(block_out(agent, event, row.get("reason") or "已从手机拒绝。"))
            return 0
        return 0  # EXPIRED / CANCELLED / unknown → desktop flow

    # Timed out: pull the card down so the phone doesn't show a stale question.
    log(f"DECISION timeout abstain id={approval_id}")
    call(cfg, token, "POST", f"/hooks/v1/approvals/{approval_id}/cancel")
    return 0


if __name__ == "__main__":
    sys.exit(main())
