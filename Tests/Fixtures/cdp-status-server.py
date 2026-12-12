#!/usr/bin/env python3
import base64
import json
import os
import socketserver
import struct
import sys
import threading
from http.server import BaseHTTPRequestHandler
import base64


class WebSocketHandler(socketserver.BaseRequestHandler):
    def handle(self):
        data = b""
        upgraded = False
        while True:
            chunk = self.request.recv(4096)
            if not chunk:
                return
            data += chunk
            if not upgraded:
                marker = data.find(b"\r\n\r\n")
                if marker == -1:
                    continue
                data = data[marker + 4 :]
                upgraded = True
                self.request.sendall(
                    b"HTTP/1.1 101 Switching Protocols\r\n"
                    b"Upgrade: websocket\r\nConnection: Upgrade\r\n\r\n"
                )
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
                if masked:
                    raw = bytes(byte ^ mask[index % 4] for index, byte in enumerate(raw))
                data = data[offset + length :]
                if opcode != 0x1:
                    continue
                payload = raw.decode("utf-8", "replace")
                if "Runtime.evaluate" not in payload:
                    continue
                body = json.dumps(
                    {
                        "id": 1,
                        "result": {
                            "result": {
                                "value": {"installed": True, "version": "9.8.7"}
                            }
                        },
                    }
                ).encode()
                if len(body) < 126:
                    header = bytes([0x81, len(body)])
                else:
                    header = bytes([0x81, 126]) + struct.pack("!H", len(body))
                self.request.sendall(header + body)


class TargetsHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path != "/json/list":
            self.send_error(404)
            return
        body = json.dumps(
            [
                {
                    "type": "page",
                    "url": "https://github.com/",
                    "webSocketDebuggerUrl": "ws://127.0.0.1:1/devtools/page/other",
                },
                {
                    "type": "page",
                    "url": "app://-/index.html",
                    "webSocketDebuggerUrl": (
                        f"ws://127.0.0.1:{self.server.socket_server.server_address[1]}"
                        "/devtools/page/managed"
                    ),
                },
            ]
        ).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        return


class ThreadingServer(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True


def main():
    port_file = sys.argv[1]
    server = ThreadingServer(("127.0.0.1", 0), TargetsHandler)
    server.socket_server = ThreadingServer(("127.0.0.1", 0), WebSocketHandler)
    with open(port_file, "w", encoding="utf-8") as handle:
        handle.write(str(server.server_address[1]))
    threading.Thread(target=server.socket_server.serve_forever, daemon=True).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        server.socket_server.server_close()


if __name__ == "__main__":
    main()
