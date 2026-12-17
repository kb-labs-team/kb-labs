import hashlib
from pathlib import Path
import os
import stat
import sys
import zipfile

archive, expected, directory = sys.argv[1:]
digest = hashlib.sha256()
with open(archive, 'rb') as source:
    size = 0
    for chunk in iter(lambda: source.read(1024 * 1024), b''):
        size += len(chunk)
        if size > 32 * 1024**3:
            raise ValueError('Candidate ZIP exceeds size limit')
        digest.update(chunk)
    if digest.hexdigest() != expected:
        raise ValueError('ZIP checksum mismatch')
    source.seek(0)
    end = zipfile._EndRecData(source)
    if not end or end[zipfile._ECD_SIZE] > 64 * 1024**2 or end[zipfile._ECD_ENTRIES_TOTAL] > 100000:
        raise ValueError('Candidate ZIP directory exceeds limits')
    source.seek(0)
    with zipfile.ZipFile(source) as zipped:
        # The parent is a fresh private directory owned by this verification.
        root = Path(directory)
        root.mkdir(mode=0o700)
        total = 0
        for entry in zipped.infolist():
            name = entry.filename
            kind = stat.S_IFMT(entry.external_attr >> 16)
            if (name != entry.orig_filename or not name or len(name) > 4096
                    or any(part in ('', '.', '..') for part in name.split('/'))
                    or any(c in name for c in ('\\', ':', '\n', '\r'))
                    or entry.flag_bits & 1 or kind not in (0, stat.S_IFREG)):
                raise ValueError('Invalid candidate ZIP member')
            total += entry.file_size
            limit = 64 * 1024**2 if name.endswith('.json') else 1024**3
            if entry.file_size > limit or total > 32 * 1024**3:
                raise ValueError('Candidate ZIP exceeds size limits')
            target = root / name
            target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            # Exclusive creation rejects duplicates and case-folding collisions.
            with zipped.open(entry) as stream, target.open('xb') as output:
                written = 0
                for chunk in iter(lambda: stream.read(1024**2), b''):
                    written += len(chunk)
                    if written > entry.file_size:
                        raise ValueError('Candidate member exceeds declared size')
                    output.write(chunk)
                if written != entry.file_size:
                    raise ValueError('Candidate member size mismatch')
                os.fchmod(output.fileno(), 0o644)
