"""啟動程式的 socket 要同時接 IPv4（Railway 健康檢查）與 IPv6（Railway 內網）。"""
import socket

from core.serve import dual_stack_socket


def test_dual_stack_accepts_ipv4_and_ipv6():
    s = dual_stack_socket(0)
    try:
        port = s.getsockname()[1]
        assert s.getsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY) == 0
        for family, host in ((socket.AF_INET, "127.0.0.1"), (socket.AF_INET6, "::1")):
            with socket.socket(family, socket.SOCK_STREAM) as c:
                c.settimeout(2)
                c.connect((host, port))          # 連不上會丟例外
    finally:
        s.close()
