#!/usr/bin/env python3
import json
import os
import socket
import struct
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from socketserver import ThreadingTCPServer

NONCE = "fixture-managed-nonce"


class WebSocketHandler(socketserver.BaseRequestHandler if False else object):
    pass


class ManagedHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_GET(self):
        if self.path == "/json/version":
            body = json.dumps({"webSocketDebuggerUrl":
                f"ws://localhost:{self.server.server_address[1]}/devtools/browser/test"}).encode()
            self.send_response(200)
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if self.path == "/json/list":
            mode = os.environ.get("CDP_STATUS_TARGET_MODE", "valid")

            def page(role, nonce=NONCE):
                target = "shared" if mode == "shared_target" else role
                return {
                    "id": "other" if mode == "wrong_target" else target,
                    "type": "page",
                    "url": (
                        "app://-/index.html?"
                        f"smart-shadow.managed-codex-role={role}"
                        "&smart-shadow.managed-codex-nonce="
                        f"{nonce}"
                    ),
                    "webSocketDebuggerUrl": (
                        f"ws://localhost:{self.server.server_address[1]}"
                        f"/devtools/page/{target}"
                    ),
                }

            managed_pages = [page("supervisor-specialist")]
            if mode == "wrong_nonce":
                managed_pages = [page("supervisor-specialist", "wrong-nonce")]
            if mode in ("duplicate", "unbound_pair"):
                managed_pages.append(page("supervisor-specialist"))
            if mode in ("unbound", "unbound_pair"):
                for item in managed_pages:
                    item["url"] = "app://-/index.html"
            if mode in ("plain_first", "plain_last", "same_id", "same_socket", "alias_socket", "other_claim"):
                extra = page("other")
                if mode != "other_claim":
                    extra["url"] = "app://-/index.html"
                if mode == "same_id":
                    extra["id"] = managed_pages[0]["id"]
                if mode == "same_socket":
                    extra["webSocketDebuggerUrl"] = managed_pages[0]["webSocketDebuggerUrl"]
                if mode == "alias_socket":
                    extra["webSocketDebuggerUrl"] = managed_pages[0]["webSocketDebuggerUrl"].replace("localhost", "127.0.0.1")
                managed_pages.insert(int(mode == "plain_last"), extra)
            if mode == "secretary":
                managed_pages = [page("secretary-office")]
            if mode == "empty":
                managed_pages = []
            body = json.dumps([
                {
                    "type": "page",
                    "url": "https://github.com/",
                    "webSocketDebuggerUrl": "ws://127.0.0.1:1/devtools/page/other",
                },
                *managed_pages,
            ]).encode()
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if self.path in {
            "/devtools/page/secretary-office",
            "/devtools/page/supervisor-specialist",
        }:
            self._upgrade_to_websocket()
            return
        self.send_error(404)

    def _upgrade_to_websocket(self):
        self.wfile.write(
            b"HTTP/1.1 101 Switching Protocols\r\n"
            b"Upgrade: websocket\r\nConnection: Upgrade\r\n\r\n"
        )
        self.wfile.flush()
        self.connection.settimeout(2)
        data = b""
        upgraded = False
        while True:
            chunk = self.connection.recv(4096)
            if not chunk:
                return
            data += chunk
            while len(data) >= 2:
                opcode = data[0] & 0x0F
                masked = bool(data[1] & 0x80)
                length = data[1] & 0x7F
                offset = 2
                if length == 126:
                    if len(data) < offset + 2:
                        break
                    length = struct.unpack("!H", data[offset : offset + 2])[0]
                    offset += 2
                elif length == 127:
                    if len(data) < offset + 8:
                        break
                    length = struct.unpack("!Q", data[offset : offset + 8])[0]
                    offset += 8
                mask = b""
                if masked:
                    if len(data) < offset + 4:
                        break
                    mask = data[offset : offset + 4]
                    offset += 4
                if len(data) < offset + length:
                    break
                raw = data[offset : offset + length]
                data = data[offset + length :]
                if masked:
                    raw = bytes(byte ^ mask[index % 4] for index, byte in enumerate(raw))
                if opcode != 0x1 or b"Runtime.evaluate" not in raw:
                    continue
                mode = os.environ.get("CDP_STATUS_TARGET_MODE")
                self.server.samples = getattr(self.server, "samples", 0) + 1
                identity = dict(targetId="supervisor-specialist", windowId="native-1",
                                documentEpoch="epoch-a", windowBindingId=NONCE+"-supervisor-specialist",
                                bundleSHA256=os.environ["FIXTURE_DIGEST"])
                if mode == "changed_document" and self.server.samples > 1:
                    identity["documentEpoch"] = "epoch-b"
                if mode == "changed_window":
                    identity["windowId"] = "native-2"
                flags = dict(loaded=True, role="supervisor-specialist", bound=mode!="missing_marker",
                             installed=mode!="no_runtime", active=mode!="waiting", version="9.8.7", page=identity,
                             bridge=True, bootstrap=mode!="no_bootstrap", baseline=mode!="no_baseline",
                             ready=mode!="conflict", partial=mode=="partial", private_field="not-for-output")
                body = json.dumps({"id":1,"result":{"result":{"value":flags}}}).encode()
                header = (
                    bytes([0x81, len(body)])
                    if len(body) < 126
                    else bytes([0x81, 126]) + struct.pack("!H", len(body))
                )
                self.wfile.write(header + body)
                self.wfile.flush()

    def log_message(self, *args):
        return


class Server(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True


def main():
    server = Server(("127.0.0.1", 0), ManagedHandler)
    with open(sys.argv[1] + ".tmp", "w", encoding="utf-8") as handle:
        handle.write(f"{server.server_address[1]}:{server.server_address[1]}")
    os.replace(sys.argv[1] + ".tmp", sys.argv[1])
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
