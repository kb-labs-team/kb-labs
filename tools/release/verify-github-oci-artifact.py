import hashlib
import json
import pathlib
import re
import stat
import subprocess
import sys
import tempfile
import zipfile

IMAGES = ('kb-state-daemon', 'kb-gateway', 'kb-marketplace', 'kb-rest-api', 'kb-studio',
          'kb-workflow', 'kb-mcp', 'kb-marketplace-registry')
REQUIRED = {'oci-sidecar.json'} | {f'{image}.{suffix}' for image in IMAGES for suffix in ('oci.tar', 'metadata.json')}
MAX_ARCHIVE = 32 * 1024**3
MAX_TAR = 8 * 1024**3
MAX_JSON = 1024**2


def checksum(stream, limit):
    digest = hashlib.sha256()
    size = 0
    for chunk in iter(lambda: stream.read(1024 * 1024), b''):
        size += len(chunk)
        if size > limit:
            raise ValueError('Size limit exceeded')
        digest.update(chunk)
    return digest.hexdigest()


def verify(archive, evidence):
    # Evidence must be obtained from an independently authenticated release decision.
    expected = evidence.get('zipSha256', '')
    if not re.fullmatch('[a-f0-9]{64}', expected):
        raise ValueError('Independent ZIP SHA-256 is required')
    with open(archive, 'rb') as source:
        if checksum(source, MAX_ARCHIVE) != expected:
            raise ValueError('GitHub artifact ZIP checksum mismatch')
        source.seek(0)
        # Bound the central directory before ZipFile allocates it. _EndRecData
        # also handles ZIP64 archives used for large OCI exports.
        end = zipfile._EndRecData(source)
        if not end or end[zipfile._ECD_SIZE] > 1024**2 or end[zipfile._ECD_ENTRIES_TOTAL] != len(REQUIRED):
            raise ValueError('Invalid ZIP central directory')
        source.seek(0)
        with zipfile.ZipFile(source) as zipped, tempfile.TemporaryDirectory(prefix='kb-oci-') as temp:
            entries = zipped.infolist()
            names = [entry.filename for entry in entries]
            if len(names) != len(set(names)) or set(names) != REQUIRED:
                raise ValueError('Unexpected, missing or duplicate ZIP members')
            if sum(entry.file_size for entry in entries) > MAX_ARCHIVE:
                raise ValueError('ZIP uncompressed size exceeds limit')
            for entry in entries:
                kind = stat.S_IFMT(entry.external_attr >> 16)
                limit = MAX_TAR if entry.filename.endswith('.oci.tar') else MAX_JSON
                if entry.orig_filename != entry.filename or kind not in (0, stat.S_IFREG) or entry.flag_bits & 1 or entry.file_size > limit:
                    raise ValueError('Unsafe ZIP member')
                if entry.file_size > max(1024**2, entry.compress_size * 2000):
                    raise ValueError('Excessive ZIP compression ratio')
                # Names come exclusively from the exact allowlist above.
                with zipped.open(entry) as item, open(pathlib.Path(temp) / entry.filename, 'xb') as output:
                    written = 0
                    for chunk in iter(lambda: item.read(1024 * 1024), b''):
                        written += len(chunk)
                        if written > limit:
                            raise ValueError('ZIP member exceeds limit')
                        output.write(chunk)
                    if written != entry.file_size:
                        raise ValueError('ZIP member size mismatch')
            with open(pathlib.Path(temp) / 'oci-sidecar.json', 'rb') as sidecar:
                sidecar_hash = checksum(sidecar, MAX_JSON)
            if 'images' in evidence:
                manifest = json.loads((pathlib.Path(temp) / 'oci-sidecar.json').read_text())
                if manifest.get('images') != evidence['images']:
                    raise ValueError('OCI image map differs from build record')
            # The JSON hash is trusted here only because the containing ZIP was verified.
            anchored = {**evidence, 'sidecarSha256': sidecar_hash}
            evidence_file = pathlib.Path(temp) / 'trusted-evidence.json'
            evidence_file.write_text(json.dumps(anchored))
            subprocess.run(['node', str(pathlib.Path(__file__).with_name('verify-oci-sidecar.mjs')),
                            temp, str(evidence_file), '--json'], check=True)


if __name__ == '__main__':
    if len(sys.argv) != 3:
        raise SystemExit('Usage: verify-github-oci-artifact.py <artifact.zip> <trusted-evidence.json>')
    verify(sys.argv[1], json.load(sys.stdin) if sys.argv[2] == '-' else json.loads(pathlib.Path(sys.argv[2]).read_text()))
