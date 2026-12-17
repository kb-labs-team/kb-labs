import hashlib
import json
import sys
import tarfile

archive, digest = sys.argv[1:]
if not digest.startswith('sha256:') or len(digest) != 71:
    raise ValueError('Invalid OCI digest')
with tarfile.open(archive, 'r:') as source:
    names = set()
    for member in source.getmembers():
        if member.name in names or member.name.startswith('/') or '..' in member.name.split('/') or not (member.isfile() or member.isdir()):
            raise ValueError('Unsafe or duplicate OCI archive member')
        names.add(member.name)
    index = json.load(source.extractfile('index.json'))
    if digest not in [entry['digest'] for entry in index['manifests']]:
        raise ValueError('OCI index does not reference the expected digest')
    def verify_blob(descriptor):
        blob_digest = descriptor['digest']
        if not blob_digest.startswith('sha256:') or len(blob_digest) != 71:
            raise ValueError('Invalid OCI blob digest')
        stream = source.extractfile('blobs/sha256/' + blob_digest[7:])
        if stream is None:
            raise ValueError('Missing OCI blob')
        checksum = hashlib.sha256()
        size = 0
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            checksum.update(chunk)
            size += len(chunk)
        if checksum.hexdigest() != blob_digest[7:] or ('size' in descriptor and size != descriptor['size']):
            raise ValueError('OCI blob checksum or size mismatch')
    verify_blob({'digest': digest})
    manifest = json.load(source.extractfile('blobs/sha256/' + digest[7:]))
    layers = manifest.get('layers')
    if layers is None:
        layers = []  # Buildx may export a scratch image with null layers.
    if not isinstance(layers, list):
        raise ValueError('Invalid OCI layers')
    for descriptor in [manifest['config'], *layers]:
        verify_blob(descriptor)
