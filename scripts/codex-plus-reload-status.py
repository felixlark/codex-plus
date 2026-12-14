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
ROLES = ("secretary-office", "supervisor-specialist")
HOST_RECORD = (
    Path.home()
    / "Library/Application Support/SmartShadow/codex-window/host.json"
)


def fail(message):
    print("codex-plus-reload-status: " + message, file=sys.stderr)
    raise SystemExit(1)


def read_host(diagnose=False):
    try:
        raw = HOST_RECORD.read_text(encoding="utf-8")
        record = json.loads(raw)
    except Exception as error:
        fail("无法读取受管宿主 host.json" if diagnose else "无法读取受管宿主 host.json: " + str(error))
    if record.get("schema") != SCHEMA:
        fail("受管宿主 host.json schema 不符")
    port = record.get("port")
    if not isinstance(port, int) or not 1 <= port <= 65535:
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
    if diagnose:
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
    return port, nonce.strip()


def targets(port, nonce, diagnose=False):
    try:
        with urllib.request.urlopen(
            f"http://127.0.0.1:{port}/json/list", timeout=2
        ) as response:
            values = json.load(response)
    except Exception as error:
        fail("无法读取受管页面 target 列表: " + str(error))
    main_pages = [
        item
        for item in values
        if item.get("type") == "page"
        and isinstance(item.get("url"), str)
        and item["url"].startswith("app://-/index.html")
    ]
    if len(main_pages) != len(ROLES):
        fail(f"受管主页面必须恰好为 {len(ROLES)} 个")

    by_role = {}
    seen_targets = set()
    probes = []
    for item in main_pages:
        page_url = urlparse(item["url"])
        query = parse_qs(page_url.query, keep_blank_values=True)
        role_values = query.get("smart-shadow.managed-codex-role", [])
        nonce_values = query.get("smart-shadow.managed-codex-nonce", [])
        if (page_url.scheme, page_url.netloc, page_url.path) != ("app", "-", "/index.html"):
            fail("受管主页面地址无效")
        valid = len(role_values) == 1 and role_values[0] in ROLES and nonce_values == [nonce]
        if not valid and not diagnose:
            fail("受管主页面角色或 nonce 参数无效")
        role = role_values[0] if valid else None
        if role and role in by_role:
            fail(f"受管主页面角色重复: {role}")

        websocket = item.get("webSocketDebuggerUrl")
        if not isinstance(websocket, str):
            fail(f"受管主页面 WebSocket 地址无效: {role}")
        parsed = urlparse(websocket)
        if (
            parsed.scheme != "ws" or
            parsed.hostname not in {"127.0.0.1", "localhost", "::1"} or
            parsed.port != port
        ):
            fail(f"受管主页面 WebSocket 地址无效: {role}")
        target_id = item.get("id")
        if (not isinstance(target_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]+", target_id)
                or parsed.path != f"/devtools/page/{target_id}" or target_id in seen_targets):
            fail("受管页面目标缺失、重复或与连接不一致")
        seen_targets.add(target_id)
        probes.append(websocket)
        if role:
            by_role[role] = websocket

    if diagnose:
        # This probe never invokes the page runtime or selects a fallback writer.
        expression = """location.protocol === 'app:' && location.host === '-' &&
          location.pathname === '/index.html' ? ({
            loaded: document.readyState === 'complete',
            roleMarker: (() => {
              const role = globalThis.__smartShadowCodexWindowRole ?? globalThis.__smartShadowWindowRole;
              const params = new URLSearchParams(location.search);
              const name = params.get('smart-shadow.managed-codex-role');
              return role?.schemaVersion === 1 && role.roleId === name &&
                document.documentElement.dataset.codexPlusWindowRole === name &&
                role.windowBindingId === params.get('smart-shadow.managed-codex-nonce') + '-' + name;
            })(),
            runtime: typeof globalThis.__codexPlusSkill?.status === 'function',
            bridge: typeof globalThis.electronBridge?.sendMessageFromView === 'function',
            bootstrap: typeof globalThis.electronBridge?.getInitialSidebarBootstrap === 'function',
            guard: !!globalThis.__codexPlusProjectPersistence
          }) : null"""
        results = [evaluate(ws, expression) for ws in probes]
        fields = ("loaded", "roleMarker", "runtime", "bridge", "bootstrap", "guard")
        if not all(isinstance(row, dict) and all(type(row.get(k)) is bool for k in fields)
                   for row in results):
            fail("受管页面诊断不完整")
        print(json.dumps({"pages": len(results), "verifiedRoleURLs": len(by_role),
                          "counts": {k: sum(row[k] for row in results) for k in fields}}))
        if set(by_role) != set(ROLES):
            fail("受管主页面角色未唯一映射")
        if not all(row["loaded"] and row["roleMarker"] and row["runtime"] for row in results):
            fail("受管主页面角色或运行时未加载")
        writer = results[probes.index(by_role["supervisor-specialist"])]
        if not (writer["bridge"] and writer["bootstrap"] and writer["guard"]):
            fail("主管页面侧栏初始化能力或持久化入口缺失")
        if read_host(diagnose=True) != (port, nonce) or dict(targets(port, nonce)) != by_role:
            fail("诊断期间受管页面映射发生变化")

    if set(by_role) != set(ROLES):
        fail("受管主页面角色不完整")
    return [(role, by_role[role]) for role in ROLES]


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
            response += socket.recv(4096)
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


def main():
    if sys.argv[1:] == ["--diagnose"]:
        port, nonce = read_host(diagnose=True)
        targets(port, nonce, diagnose=True)
        return
    if len(sys.argv) != 2:
        fail("用法: codex-plus-reload-status.py <expected_version> | --diagnose")
    expected = sys.argv[1]
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", expected):
        fail("安装清单版本格式无效")
    port, nonce = read_host()
    role_pages = targets(port, nonce)
    versions = {}
    for role, websocket in role_pages:
        status = evaluate(
            websocket,
            "globalThis.__codexPlusSkill?.status?.() ?? null",
        )
        if not isinstance(status, dict):
            fail(f"{role} 页面未返回 Codex Plus 状态")
        if status.get("installed") is not True:
            fail(f"{role} 页面 Codex Plus 未安装")
        window_role = status.get("windowRole")
        if (
            not isinstance(window_role, dict)
            or window_role.get("roleId") != role
            or window_role.get("windowBindingId") != f"{nonce}-{role}"
        ):
            fail(f"{role} 页面角色绑定不一致")
        versions[role] = status.get("version")
    if any(version != expected for version in versions.values()):
        summary = ", ".join(
            f"{role}={versions.get(role) or 'unknown'}"
            for role in ROLES
        )
        fail(f"角色页面版本与安装清单不一致: {summary}")
    print(f"Codex Plus {expected} 已重载")


if __name__ == "__main__":
    main()
