#!/usr/bin/env python3
import base64
import hashlib
import json
import os
import re
import socket as socket_module
import struct
import sys
import time
import urllib.request
from pathlib import Path
from urllib.parse import parse_qs, urlparse

SCHEMA = "smart-shadow.managed-codex-host/v1"
ROLE = "supervisor-specialist"
HOST_RECORD = (
    Path.home()
    / "Library/Application Support/SmartShadow/codex-window/host.json"
)


def fail(message):
    print("codex-plus-reload-status: " + message, file=sys.stderr)
    raise SystemExit(1)


def read_host():
    try:
        raw = HOST_RECORD.read_text(encoding="utf-8")
        record = json.loads(raw)
    except (OSError, ValueError):
        fail("无法读取受管宿主 host.json")
    if not isinstance(record, dict) or record.get("schema") != SCHEMA:
        fail("受管宿主 host.json schema 不符")
    port = record.get("port")
    if type(port) is not int or not 1 <= port <= 65535:
        fail("受管宿主端口无效")
    endpoint = record.get("endpoint")
    if not isinstance(endpoint, str):
        fail("受管宿主 endpoint 无效")
    parsed = urlparse(endpoint)
    if parsed.scheme != "ws" or parsed.hostname not in {"127.0.0.1", "localhost", "::1", "[::1]"}:
        fail("受管宿主 endpoint 不是本机 WebSocket")
    if parsed.port != port:
        fail("受管宿主 endpoint 与 port 不一致")
    nonce = record.get("nonce")
    if not isinstance(nonce, str) or not nonce.strip():
        fail("受管宿主 nonce 无效")
    pid = record.get("pid")
    if type(pid) is not int or pid <= 0:
        fail("受管宿主进程未核实")
    try:
        os.kill(pid, 0)
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/version", timeout=2) as response:
            browser = urlparse(json.load(response)["webSocketDebuggerUrl"])
    except (OSError, KeyError, ValueError, TypeError):
        fail("无法核实受管宿主会话")
    if (browser.scheme != "ws" or browser.hostname not in {"localhost", "127.0.0.1"}
            or browser.port != port or not parsed.path.startswith("/devtools/browser/")
            or browser.path != parsed.path):
        fail("受管宿主会话不匹配")
    return record


def target(record):
    port = record["port"]
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list", timeout=2) as response:
            values = json.load(response)
    except (OSError, ValueError):
        fail("无法读取受管页面 target 列表")
    if not isinstance(values, list) or not all(isinstance(row, dict) for row in values):
        fail("受管页面清单无效")
    pages = [item for item in values if item.get("type") == "page" and
             str(item.get("url")).startswith("app://-/index.html")]
    # Other plain windows are outside the host binding. Never connect to them.
    identity = record.get("managedPage")
    if len(pages) > 1 and isinstance(identity, dict) and identity.get("targetId"):
        bound = [p for p in pages if p.get("id") == identity["targetId"]]
        if len(bound) == 1 and all(
            p is bound[0] or (
                p.get("url") == "app://-/index.html"
                and isinstance(p.get("id"), str) and p["id"].strip()
                and isinstance(p.get("webSocketDebuggerUrl"), str)
                and urlparse(p["webSocketDebuggerUrl"]).path == "/devtools/page/" + p["id"]
            ) for p in pages
        ):
            pages = bound
    if len(pages) != 1:
        fail(f"受管主页面必须恰好为 1 个，实际 {len(pages)} 个")
    page = pages[0]
    url = urlparse(page["url"])
    params = parse_qs(url.query, keep_blank_values=True)
    if ((url.scheme, url.netloc, url.path) != ("app", "-", "/index.html")
            or params.get("smart-shadow.managed-codex-role") != [ROLE]
            or params.get("smart-shadow.managed-codex-nonce") != [record["nonce"]]):
        fail("受管主页面角色或 nonce 参数无效")
    if not isinstance(identity, dict) or not all(
        isinstance(identity.get(k), str) and re.fullmatch(r"[A-Za-z0-9._:-]{1,256}", identity[k])
        for k in ("targetId", "windowId", "documentEpoch")
    ):
        fail("宿主未确认目标、窗口或文档代次")
    socket_url = page.get("webSocketDebuggerUrl")
    if not isinstance(socket_url, str):
        fail("受管页面连接缺失")
    ws = urlparse(socket_url)
    if (page.get("id") != identity["targetId"] or ws.scheme != "ws"
            or ws.hostname not in {"localhost", "127.0.0.1"} or ws.port != port
            or ws.path != "/devtools/page/" + identity["targetId"]):
        fail("受管页面目标与宿主或连接不一致")
    return socket_url


def artifact():
    root = Path(os.environ.get("CODEX_PLUS_SKILL_ROOT", Path.home()/".agents/skills/codex-plus"))
    try:
        manifest = json.loads((root / "manifest.json").read_text(encoding="utf-8"))
        if (manifest.get("schema") != "smart-shadow.codex-plus-skill/v1"
                or manifest.get("name") != "Codex Plus"
                or manifest.get("source") != "felixlark/codex-plus skill/runtime"
                or manifest.get("runtime") != "runtime/codex-plus.bundle.js"
                or not re.fullmatch(r"[0-9]+[.][0-9]+[.][0-9]+", manifest.get("version", ""))):
            fail("插件清单来源无效")
        digest = hashlib.sha256((root / manifest["runtime"]).read_bytes()).hexdigest()
        return manifest["version"], digest
    except (OSError, TypeError, ValueError, AttributeError):
        fail("无法核实已安装插件清单和制品")


def send_frame(socket, payload):
    data = payload.encode("utf-8")
    mask = os.urandom(4)
    header = bytes([0x81])
    length = len(data)
    if length < 126:
        header += bytes([0x80 | length])
    elif length < 65536:
        header += bytes([0x80 | 126]) + struct.pack("!H", length)
    else:
        header += bytes([0x80 | 127]) + struct.pack("!Q", length)
    masked = bytes(byte ^ mask[index % 4] for index, byte in enumerate(data))
    socket.sendall(header + mask + masked)


def recv_exact(socket, size):
    data = b""
    while len(data) < size:
        chunk = socket.recv(size - len(data))
        if not chunk:
            fail("CDP 连接中断")
        data += chunk
    return data


def recv_frame(socket):
    first, second = recv_exact(socket, 2)
    opcode = first & 0x0F
    length = second & 0x7F
    if length == 126:
        length = struct.unpack("!H", recv_exact(socket, 2))[0]
    elif length == 127:
        length = struct.unpack("!Q", recv_exact(socket, 8))[0]
    if second & 0x80:
        mask = recv_exact(socket, 4)
        data = bytes(byte ^ mask[index % 4] for index, byte in enumerate(recv_exact(socket, length)))
    else:
        data = recv_exact(socket, length)
    if opcode == 0x8:
        fail("CDP 主动关闭连接")
    return data


def evaluate(websocket, expression):
    parsed = urlparse(websocket)
    host = "127.0.0.1" if parsed.hostname in {"localhost", "[::1]"} else parsed.hostname
    socket = socket_module.create_connection((host, parsed.port), timeout=3)
    key = base64.b64encode(os.urandom(16)).decode("ascii")
    request = (
        f"GET {parsed.path} HTTP/1.1\r\n"
        f"Host: {parsed.netloc}\r\n"
        "Upgrade: websocket\r\n"
        "Connection: Upgrade\r\n"
        f"Sec-WebSocket-Key: {key}\r\n"
        "Sec-WebSocket-Version: 13\r\n\r\n"
    )
    try:
        socket.sendall(request.encode("ascii"))
        response = b""
        while b"\r\n\r\n" not in response:
            chunk = socket.recv(4096)
            if not chunk:
                fail("CDP 握手中断")
            response += chunk
        if b" 101 " not in response.split(b"\r\n", 1)[0]:
            fail("CDP WebSocket 握手失败")
        send_frame(
            socket,
            json.dumps(
                {
                    "id": 1,
                    "method": "Runtime.evaluate",
                    "params": {
                        "expression": expression,
                        "returnByValue": True,
                        "awaitPromise": True,
                    },
                }
            ),
        )
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            message = json.loads(recv_frame(socket))
            if message.get("id") == 1:
                if "error" in message:
                    fail("CDP evaluate 返回错误")
                return message.get("result", {}).get("result", {}).get("value")
        fail("CDP evaluate 超时")
    finally:
        socket.close()


PROBE = """(() => {
  const status = globalThis.__codexPlusSkill?.status?.();
  const role = globalThis.__smartShadowCodexWindowRole ?? globalThis.__smartShadowWindowRole;
  const page = status?.managedPage;
  const persistence = status?.projectPersistence;
  // A page-load receipt never authorizes a thread. The live guard still
  // checks that target independently before each operation.
  const partial = persistence?.phase === "partial" &&
    persistence.mode === "local-read-only" && persistence.baselineVerified === true &&
    persistence.reason === "mapping-unresolved" &&
    Number.isSafeInteger(persistence.unresolved) && persistence.unresolved > 0;
  return {
    loaded: document.readyState === "complete",
    bridge: typeof globalThis.electronBridge?.sendMessageFromView === "function",
    bootstrap: typeof globalThis.__smartShadowManagedSidebar?.read === "function",
    installed: status?.installed === true, active: status?.phase === "ready", version: status?.version,
    role: document.documentElement.dataset.codexPlusWindowRole,
    bound: role?.schemaVersion === 1 && !!page && role.roleId === "supervisor-specialist" &&
      role.roleId === status?.windowRole?.roleId &&
      role.windowBindingId === status.windowRole.windowBindingId &&
      ["targetId","windowId","documentEpoch","windowBindingId","bundleSHA256"]
        .every(k => role[k] === page[k]),
    page,
    baseline: persistence?.baselineVerified === true,
    partial,
    ready: partial || (persistence?.phase === "ready" && persistence.unresolved === 0)
  };
})()"""


def main():
    if len(sys.argv) != 2:
        fail("用法: codex-plus-reload-status.py <expected_version> | --diagnose")
    expected = sys.argv[1]
    diagnose = expected == "--diagnose"
    record = read_host()
    ws = target(record)
    version, digest = artifact()
    if not diagnose and expected != version:
        fail("期望版本与安装清单不一致")
    proof = record["managedPage"]
    identity = {k: proof[k] for k in ("targetId", "windowId", "documentEpoch")}
    identity.update(windowBindingId=record["nonce"]+"-"+ROLE, bundleSHA256=digest)
    if proof.get("bundleSHA256") != digest:
        fail("宿主加载制品与安装文件不一致")
    for sample in range(2):
        result = evaluate(ws, PROBE)
        if not isinstance(result, dict):
            fail("页面未返回可核实状态")
        fields = ("loaded", "bridge", "installed", "active", "bound", "bootstrap", "baseline", "ready")
        flags = {key: result.get(key) is True for key in fields}
        matched = result.get("role") == ROLE and result.get("page") == identity
        if diagnose and (sample or not all(flags.values()) or not matched or result.get("version") != version):
            print(json.dumps(dict(flags, partial=result.get("partial") is True, identityMatched=matched, versionMatched=result.get("version")==version)))
        if not matched or not flags["bound"]:
            fail("受管页面、窗口或文档代次不一致")
        if not flags["loaded"] or not flags["installed"] or not flags["active"] or result.get("version") != version:
            fail("运行时未加载或版本与安装清单不一致")
        if not flags["bridge"] or not flags["bootstrap"]:
            fail("专员页面侧栏初始化能力或消息桥缺失")
        if not flags["baseline"] or not flags["ready"]:
            fail("侧栏授权基线或项目映射未核实")
        latest = read_host()
        if latest != record or target(latest) != ws or artifact() != (version, digest):
            fail("检查期间宿主、页面或制品变化")
    if not diagnose:
        print(f"Codex Plus {version} 已重载")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, TypeError, OSError, OverflowError, AttributeError):
        fail("受管页面检查失败，无法确认当前绑定")
