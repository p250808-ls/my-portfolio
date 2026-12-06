"""正式環境的啟動程式：同時接 IPv4 與 IPv6。

Railway 內網（core.railway.internal）走 IPv6，健康檢查走 IPv4。uvicorn `--host ::` 經 asyncio 綁定時會設
IPV6_V6ONLY=1，只收 IPv6，健康檢查永遠連不到。這裡先自己建一個雙協定的 socket 再交給 uvicorn。

    python -m core.serve          # 埠號讀 PORT（預設 8000）
"""
from __future__ import annotations

import os
import socket

import uvicorn


def dual_stack_socket(port: int) -> socket.socket:
    s = socket.socket(socket.AF_INET6, socket.SOCK_STREAM)
    s.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    s.bind(("::", port))
    s.listen(2048)
    s.setblocking(False)
    return s


def main() -> None:
    port = int(os.getenv("PORT") or 8000)
    config = uvicorn.Config("core.main:app", proxy_headers=True)   # 同原本的 --proxy-headers
    uvicorn.Server(config).run(sockets=[dual_stack_socket(port)])


if __name__ == "__main__":
    main()
