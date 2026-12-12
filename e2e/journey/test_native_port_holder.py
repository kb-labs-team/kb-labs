import socket
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from native_port_holder import open_loopback_listener


class NativePortHolderTests(unittest.TestCase):
    def test_occupied_port_fixture_owns_loopback_tcp_only(self):
        with open_loopback_listener(0) as listener:
            address, port = listener.getsockname()
            self.assertEqual(address, "127.0.0.1")
            self.assertGreater(port, 0)
            with socket.create_connection(("127.0.0.1", port), timeout=1):
                pass


if __name__ == "__main__":
    unittest.main()
