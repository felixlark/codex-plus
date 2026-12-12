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


def read_host():
    try:
        raw = HOST_RECORD.read_text(encoding="utf-8")
        record = json.loads(raw)
    except Exception as error:
        fail("无法读取受管宿主 host.json: " + str(error))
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
    return port, nonce.strip()


def targets(port, nonce):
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
    for item in main_pages:
        page_url = urlparse(item["url"])
        query = parse_qs(page_url.query)
        role_values = query.get("smart-shadow.managed-codex-role", [])
        nonce_values = query.get("smart-shadow.managed-codex-nonce", [])
        if (
            page_url.scheme != "app"
            or page_url.netloc != "-"
            or page_url.path != "/index.html"
            or len(role_values) != 1
            or role_values[0] not in ROLES
            or nonce_values != [nonce]
        ):
            fail("受管主页面角色或 nonce 参数无效")
        role = role_values[0]
        if role in by_role:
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
        by_role[role] = websocket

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
    if len(sys.argv) != 2:
        fail("用法: codex-plus-reload-status.py <expected_version>")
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
