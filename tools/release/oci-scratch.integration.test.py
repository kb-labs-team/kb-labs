import json
import os
import pathlib
import subprocess
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]


@unittest.skipUnless(os.environ.get('KB_TEST_OCI_SCRATCH') == '1', 'opt-in Docker buildx test')
class ScratchOciTest(unittest.TestCase):
    def test_export_and_verify(self):
        # Colima shares .kb with the host. Only this temporary directory is removed.
        with tempfile.TemporaryDirectory(dir=ROOT / '.kb', prefix='oci-scratch-') as directory:
            fixture = pathlib.Path(directory)
            (fixture / 'Dockerfile').write_text('FROM scratch\nLABEL test=oci\n')
            prefix = ['colima', 'ssh', '--'] if os.environ.get('KB_OCI_COLIMA') == '1' else []
            subprocess.run([*prefix, 'docker', 'buildx', 'build', '--network=none', '--provenance=false',
                            '--file', str(fixture / 'Dockerfile'), '--metadata-file', str(fixture / 'metadata.json'),
                            '--output', 'type=oci,dest=' + str(fixture / 'image.tar'), str(fixture)], check=True, timeout=120)
            digest = json.loads((fixture / 'metadata.json').read_text())['containerimage.digest']
            subprocess.run(['python3', str(ROOT / 'tools/release/verify-oci-archive.py'),
                            str(fixture / 'image.tar'), digest], check=True)


if __name__ == '__main__':
    unittest.main()
