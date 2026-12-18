"""Extract exact image archives from an already verified GitHub OCI ZIP."""
import hashlib
import pathlib
import shutil
import sys
import zipfile

IMAGES = ('kb-state-daemon', 'kb-gateway', 'kb-marketplace', 'kb-rest-api', 'kb-studio',
          'kb-workflow', 'kb-mcp', 'kb-marketplace-registry')
archive, expected, target = sys.argv[1:]
with open(archive, 'rb') as source:
    digest = hashlib.file_digest(source, 'sha256').hexdigest()
if digest != expected:
    raise ValueError('OCI ZIP checksum mismatch')
destination = pathlib.Path(target)
destination.mkdir(mode=0o700)
with zipfile.ZipFile(archive) as zipped:
    for image in IMAGES:
        name = image + '.oci.tar'
        entries = [item for item in zipped.infolist() if item.filename == name]
        if len(entries) != 1 or entries[0].file_size > 8 * 1024**3:
            raise ValueError('Invalid OCI archive entry')
        with zipped.open(entries[0]) as source, open(destination / name, 'xb') as output:
            shutil.copyfileobj(source, output, 1024 * 1024)
