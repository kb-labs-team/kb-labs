from __future__ import annotations

import copy
import unittest

from native_source_aligned_index import validate_source_aligned_index_pair


class NativeSourceAlignedIndexTests(unittest.TestCase):
    def setUp(self):
        self.registry = "http://127.0.0.1:49342"
        self.original = {
            "digest": "a" * 64,
            "marketplaceDefaults": [{
                "id": "workflow", "package": "@kb-labs/adapter-workflow", "version": "2.0.0",
                "sha256": "b" * 64, "integrity": "sha512-x",
                "source": {"kind": "npm", "url": "http://verdaccio:4873"},
                "runtimeDependencies": [{"package": "@kb-labs/shared", "owner": "platform",
                                         "version": "2.0.0", "sha256": "c" * 64,
                                         "integrity": "sha512-y"}],
            }],
            "platforms": [{"version": "2.0.0", "runtimeArtifacts": [{
                "package": "@kb-labs/shared", "version": "2.0.0", "sha256": "c" * 64,
                "integrity": "sha512-y", "tarball": "http://verdaccio:4873/@kb-labs/shared/-/shared.tgz",
            }], "binaries": [{"url": "http://origin:8080/binaries/node"}]}],
        }

    def derived(self):
        result = copy.deepcopy(self.original)
        result["digest"] = "d" * 64
        result["marketplaceDefaults"][0]["source"]["url"] = self.registry
        result["platforms"][0]["runtimeArtifacts"][0]["tarball"] = (
            "http://127.0.0.1:49342/@kb-labs/shared/-/shared.tgz")
        return result

    def test_accepts_only_registry_origin_rebind_and_resealed_digest(self):
        validate_source_aligned_index_pair(self.original, self.derived(), self.registry)

    def test_rejects_changed_pin_binary_or_tarball_path(self):
        for mutate in (
                lambda value: value["marketplaceDefaults"][0].update(version="2.0.1"),
                lambda value: value["platforms"][0]["binaries"][0].update(url="http://127.0.0.1:49342/node"),
                lambda value: value["platforms"][0]["runtimeArtifacts"][0].update(
                    tarball="http://127.0.0.1:49342/@kb-labs/shared/-/other.tgz")):
            value = self.derived()
            mutate(value)
            with self.assertRaises(ValueError):
                validate_source_aligned_index_pair(self.original, value, self.registry)

    def test_rejects_source_not_bound_to_exact_registry_url(self):
        value = self.derived()
        value["marketplaceDefaults"][0]["source"]["url"] = "http://127.0.0.1:49343"
        with self.assertRaises(ValueError):
            validate_source_aligned_index_pair(self.original, value, self.registry)

    def test_rejects_non_loopback_registry_targets(self):
        value = self.derived()
        external = "https://registry.example.test:49342"
        value["marketplaceDefaults"][0]["source"]["url"] = external
        value["platforms"][0]["runtimeArtifacts"][0]["tarball"] = (
            external + "/@kb-labs/shared/-/shared.tgz")
        with self.assertRaisesRegex(ValueError, "loopback"):
            validate_source_aligned_index_pair(self.original, value, external)

    def test_rejects_userinfo_in_changed_artifact_urls(self):
        original = copy.deepcopy(self.original)
        original["platforms"][0]["runtimeArtifacts"][0]["tarball"] = (
            "http://user:pass@verdaccio:4873/@kb-labs/shared/-/shared.tgz")
        with self.assertRaisesRegex(ValueError, "credentials"):
            validate_source_aligned_index_pair(original, self.derived(), self.registry)

        derived = self.derived()
        derived["platforms"][0]["runtimeArtifacts"][0]["tarball"] = (
            "http://user:pass@127.0.0.1:49342/@kb-labs/shared/-/shared.tgz")
        with self.assertRaisesRegex(ValueError, "credentials"):
            validate_source_aligned_index_pair(self.original, derived, self.registry)


if __name__ == "__main__":
    unittest.main()
