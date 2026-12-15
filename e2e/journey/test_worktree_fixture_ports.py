from __future__ import annotations

import base64
import json
import socket
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))

from worktree_fixture_ports import reserve_gateway_ports, service_port_offsets
from worktree_steps import _marketplace_registry_source


class WorktreeFixturePortsTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.platform = Path(temp.name)
        receipt = self.platform / ".kb/v2/receipt.json"
        receipt.parent.mkdir(parents=True)
        receipt.write_text(json.dumps({
            "plan": {"serviceGraph": {"services": [
                {"id": "gateway", "port": 45000}, {"id": "host", "port": 43000},
                {"id": "other", "port": 47500}, {"id": "no-port"},
            ]}},
            "verification": {"hostHealthUrl": "http://127.0.0.1:45000/health"},
        }))

    def test_shifted_ports_are_normalized_and_held_until_release(self):
        self.assertEqual(service_port_offsets(self.platform), (0, -2000, 2500))
        with reserve_gateway_ports(self.platform) as url:
            gateway = int(url.rsplit(":", 1)[1])
            for offset in (0, -2000, 2500):
                self.assertTrue(1024 <= gateway + offset <= 65535)
                with socket.socket() as probe:
                    with self.assertRaises(OSError):
                        probe.bind(("127.0.0.1", gateway + offset))
        for offset in (0, -2000, 2500):
            with socket.socket() as probe:
                probe.bind(("127.0.0.1", gateway + offset))

    def test_signed_registry_uses_primary_gateway_and_public_key(self):
        env = {"KB_JOURNEY_MARKETPLACE_REGISTRY_URL": "http://registry.test",
               "KB_JOURNEY_MARKETPLACE_PUBLIC_KEY_B64": base64.b64encode(b"public-key").decode()}
        source = _marketplace_registry_source(self.platform, env)
        self.assertEqual(source, ("http://127.0.0.1:45000/api/v1/marketplace-registry",
                                  "KB_JOURNEY_MARKETPLACE_PUBLIC_KEY", "KB_JOURNEY_MARKETPLACE_TOKEN"))
        self.assertEqual(env["KB_JOURNEY_MARKETPLACE_PUBLIC_KEY"], "public-key")
        self.assertEqual(env["KB_JOURNEY_MARKETPLACE_TOKEN"], "")
        with self.assertRaises(ValueError):
            _marketplace_registry_source(self.platform, {"KB_JOURNEY_MARKETPLACE_REGISTRY_URL": "http://registry.test"})


if __name__ == "__main__":
    unittest.main()
