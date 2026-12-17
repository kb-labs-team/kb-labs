import hashlib
import io
import json
import pathlib
import subprocess
import tarfile
import tempfile
import unittest


class VerifyOciArchiveTest(unittest.TestCase):
    def test_scratch_null_layers(self):
        def digest(data):
            return 'sha256:' + hashlib.sha256(data).hexdigest()

        config = b'{}'
        manifest = json.dumps({'config': {'digest': digest(config), 'size': len(config)}, 'layers': None}).encode()
        files = {'index.json': json.dumps({'manifests': [{'digest': digest(manifest)}]}).encode()}
        for data in [config, manifest]:
            files['blobs/sha256/' + digest(data)[7:]] = data
        with tempfile.TemporaryDirectory() as directory:
            archive = pathlib.Path(directory) / 'image.tar'
            with tarfile.open(archive, 'w') as output:
                for name, data in files.items():
                    info = tarfile.TarInfo(name)
                    info.size = len(data)
                    output.addfile(info, io.BytesIO(data))
            subprocess.run(['python3', str(pathlib.Path(__file__).with_name('verify-oci-archive.py')),
                            str(archive), digest(manifest)], check=True)

    def test_valid_archive_and_corrupt_layer(self):
        def blob(data):
            return {'digest': 'sha256:' + hashlib.sha256(data).hexdigest(), 'size': len(data)}

        config, layer = b'{}', b'layer'
        manifest = json.dumps({'config': blob(config), 'layers': [blob(layer)]}).encode()
        with tempfile.TemporaryDirectory() as directory:
            archive = pathlib.Path(directory) / 'image.tar'
            for corrupt in [False, True]:
                files = {'index.json': json.dumps({'manifests': [blob(manifest)]}).encode()}
                for data in [config, layer, manifest]:
                    files['blobs/sha256/' + blob(data)['digest'][7:]] = b'bad' if corrupt and data == layer else data
                with tarfile.open(archive, 'w') as output:
                    for name, data in files.items():
                        info = tarfile.TarInfo(name)
                        info.size = len(data)
                        output.addfile(info, io.BytesIO(data))
                result = subprocess.run(['python3', str(pathlib.Path(__file__).with_name('verify-oci-archive.py')),
                                         str(archive), blob(manifest)['digest']], capture_output=True)
                self.assertEqual(result.returncode == 0, not corrupt)


if __name__ == '__main__':
    unittest.main()
