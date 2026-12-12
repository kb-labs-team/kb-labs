import socket
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from native_preflight import ensure_gateway_port_available


class NativeGatewayPreflightTests(unittest.TestCase):
    def test_preflight_refuses_an_already_owned_local_gateway_port_without_connecting(self):
        listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        port = listener.getsockname()[1]
        try:
            with self.assertRaisesRegex(ValueError, f"Gateway port {port} to be unused"):
                ensure_gateway_port_available(port)
        finally:
            listener.close()

    def test_preflight_accepts_a_free_loopback_port(self):
        reservation = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        reservation.bind(("127.0.0.1", 0))
        port = reservation.getsockname()[1]
        reservation.close()
        ensure_gateway_port_available(port)


if __name__ == "__main__":
    unittest.main()
