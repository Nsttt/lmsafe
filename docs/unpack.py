#!/usr/bin/env python3
"""Restore files that LMSafe packed, without LMSafe.

    python3 unpack.py <archive-dir>            restore every packed file in place
    python3 unpack.py <archive-dir> <file>     restore one file (path as on the Hub)

<archive-dir> is the directory holding `.lmsafe.json`. Each restored file is
checked against the sha256 recorded when it was packed. This script never
deletes anything packed and never replaces a file that is already there.

Cleaning up is up to you, and only safe once EVERY packed file has been
restored (the first form above): then remove `.lmsafe/packed` and
`.lmsafe/objects` and delete the "packed" entries from `.lmsafe.json`. After
restoring a single file, leave them alone: the other files still live there.
LMSafe's own Unpack does all of this for you.

The format is described in packed-format.md. Decompression uses Python 3.14's
`compression.zstd`, else the `zstandard` package, else the `zstd` command.
"""

import hashlib
import json
import os
import struct
import subprocess
import sys
import tempfile

MAGIC = b"LMPACK1\n"

try:
    from compression import zstd as _zstd  # Python 3.14+

    def decompress(data):
        return _zstd.decompress(data)
except ImportError:
    try:
        import zstandard as _zstandard

        def decompress(data):
            return _zstandard.ZstdDecompressor().decompress(data)
    except ImportError:

        def decompress(data):
            return subprocess.run(
                ["zstd", "-d", "-c", "-q"], input=data, stdout=subprocess.PIPE, check=True
            ).stdout


def read_footer(f):
    """The JSON footer of a container or object, and where its blocks end."""
    f.seek(0, os.SEEK_END)
    size = f.tell()
    f.seek(size - 12)
    trailer = f.read(12)
    if trailer[4:] != MAGIC:
        raise ValueError("not a packed file")
    (length,) = struct.unpack("<I", trailer[:4])
    f.seek(size - 12 - length)
    return json.loads(f.read(length)), size - 12 - length


def join_planes(data, width):
    """Undo the byte-plane split: plane p holds byte p of every element."""
    if width <= 1:
        return data
    count = len(data) // width
    out = bytearray(len(data))
    for p in range(width):
        out[p : count * width : width] = data[p * count : (p + 1) * count]
    out[count * width :] = data[count * width :]
    return bytes(out)


def read_blocks(f, position, length, blocks, block_size):
    """Yield the original bytes of a run of blocks stored from `position`."""
    f.seek(position)
    for i, (stored, method) in enumerate(blocks):
        raw_length = min(block_size, length - i * block_size)
        data = f.read(stored)
        raw = data if method == 0 else join_planes(decompress(data), method)
        if len(raw) != raw_length:
            raise ValueError("a block decoded to the wrong size")
        yield raw


def read_packed(archive, container):
    """Yield the original bytes of a packed file, and return its footer first."""
    with open(container, "rb") as f:
        footer, _ = read_footer(f)
        yield footer
        position = 0
        for seg in footer["segs"]:
            if seg[0] == "i":
                _, length, blocks = seg
                yield from read_blocks(f, position, length, blocks, footer["block"])
                position += sum(stored for stored, _ in blocks)
            else:
                _, length, object_id = seg
                path = os.path.join(archive, ".lmsafe", "objects", object_id[:2], object_id)
                with open(path, "rb") as obj:
                    object_footer, _ = read_footer(obj)
                    yield from read_blocks(
                        obj, 0, length, object_footer["blocks"], object_footer["block"]
                    )


def inside(archive, rel):
    """The path of `rel` under the archive; refuses anything that would leave it.

    Paths come from `.lmsafe.json`, which an archive from someone else controls.
    """
    parts = rel.split("/")
    if not rel or os.path.isabs(rel) or "\\" in rel or any(p in ("", ".", "..") for p in parts):
        raise ValueError(f"refusing unsafe path: {rel!r}")
    if parts[0] == ".lmsafe" or rel == ".lmsafe.json":
        raise ValueError(f"refusing to write LMSafe's own files: {rel!r}")
    root = os.path.realpath(archive)
    dest = os.path.join(root, *parts)
    # A symlinked directory inside the archive must not lead the write elsewhere.
    if os.path.commonpath([root, os.path.realpath(os.path.dirname(dest))]) != root:
        raise ValueError(f"refusing path outside the archive: {rel!r}")
    if os.path.islink(dest):
        raise ValueError(f"refusing to write through a symlink: {rel!r}")
    return dest


def sha256_of(path):
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 22), b""):
            digest.update(chunk)
    return digest.hexdigest()


def publish(staged, dest, rel):
    """Put the restored file in place, never over a file that appeared meanwhile."""
    appeared = f"{rel}: a file appeared at that path during the restore; it was kept"
    try:
        os.link(staged, dest)  # atomic, and fails if `dest` exists
    except FileExistsError:
        raise ValueError(appeared)
    except OSError:
        # No hard links here (exFAT, some SMB shares). Claim the name first with an
        # exclusive create, which fails if anything is there, then move over our own
        # empty placeholder.
        try:
            os.close(os.open(dest, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644))
        except FileExistsError:
            raise ValueError(appeared)
        os.replace(staged, dest)
    else:
        os.remove(staged)


def sync_dirs(dest, archive):
    """fsync the restored file's folders up to the archive, so the result survives a crash.

    Best effort: some filesystems (SMB, exFAT) cannot sync a directory.
    """
    root = os.path.realpath(archive)
    d = os.path.dirname(dest)
    while True:
        try:
            fd = os.open(d, os.O_RDONLY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        except OSError:
            pass
        if d == root or not d.startswith(root):
            break
        d = os.path.dirname(d)


def restore(archive, rel):
    dest = inside(archive, rel)
    container = os.path.join(archive, ".lmsafe", "packed", *rel.split("/")) + ".lmpack"
    chunks = read_packed(archive, container)
    footer = next(chunks)
    if os.path.exists(dest):
        # A plain file is already there. If it is not what the packed copy holds, it
        # may be a newer download that was never recorded: never replace it.
        if sha256_of(dest) == footer["sha256"]:
            print(f"already restored: {rel}")
        else:
            print(f"SKIPPED {rel}: a different file is already at that path; move it away first")
        return
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    digest = hashlib.sha256()
    # A fresh, exclusively created staging file: it can never be a file of the archive.
    handle, staged = tempfile.mkstemp(prefix=".unpacking-", dir=os.path.dirname(dest))
    try:
        with os.fdopen(handle, "wb") as out:
            for chunk in chunks:
                digest.update(chunk)
                out.write(chunk)
            out.flush()
            os.fsync(out.fileno())
        if digest.hexdigest() != footer["sha256"]:
            raise ValueError(f"{rel}: restored bytes do not match the recorded sha256")
        publish(staged, dest, rel)
        sync_dirs(dest, archive)
    except BaseException:
        if os.path.exists(staged):
            os.remove(staged)
        raise
    print(f"restored {rel} ({footer['size']} bytes, sha256 ok)")


def main(argv):
    if len(argv) not in (2, 3):
        sys.exit(__doc__)
    archive = argv[1]
    if len(argv) == 3:
        targets = [argv[2]]
    else:
        with open(os.path.join(archive, ".lmsafe.json")) as f:
            targets = [x["path"] for x in json.load(f)["files"] if x.get("packed") is not None]
    for rel in targets:
        restore(archive, rel)
    if not targets:
        print("nothing is packed in this archive")


if __name__ == "__main__":
    main(sys.argv)
