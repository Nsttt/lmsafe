# The packed file format

When you compact an archive, LMSafe stores its large files packed. This page
describes what is on disk, so the data stays recoverable without LMSafe.
[`unpack.py`](unpack.py) is a complete reader in about a hundred lines of Python.

Packing is lossless. Before a file's original is removed, LMSafe decodes the
packed copy and checks that its sha256 is the original's.

## Where things are

```
<archive>/.lmsafe.json                      "packed": <container size> on each packed file
<archive>/.lmsafe/packed/<path>.lmpack      one container per packed file
<archive>/.lmsafe/objects/<aa>/<sha256>     tensors, shared between containers
```

`<path>` is the file's path in the repo, and a packed file is no longer present
at `<archive>/<path>`. Files under 8 MiB are never packed, so configs, tokenizers
and the README stay readable in place. `.lmsafe.json` has `"version": 2` while
any file is packed.

An object is named by the sha256 of the bytes it decodes to, and `<aa>` is the
first two characters of that name. A tensor that occurs in several files of an
archive, as most do across the quantizations of one GGUF repo, is one object.

## Containers and objects

Both are a run of blocks followed by a footer:

```
block … block | footer (UTF-8 JSON) | footer length (u32, little-endian) | "LMPACK1\n"
```

A container's footer describes the original file as segments, in order:

```json
{
  "v": 1,
  "kind": "file",
  "size": 9437184,
  "sha256": "<sha256 of the original file>",
  "block": 4194304,
  "segs": [["i", 1024, [[311, 1]]], ["o", 8388608, "<object id>"], ["i", 47552, [[47552, 0]]]]
}
```

- `["i", length, blocks]` is `length` bytes held in this container. Its blocks
  follow the previous inline segment's blocks, from offset 0.
- `["o", length, id]` is `length` bytes held in the object `id`.

An object's footer lists its blocks, which start at offset 0 of the object:

```json
{
  "v": 1,
  "kind": "object",
  "size": 8388608,
  "block": 4194304,
  "blocks": [[2981120, 2], [2979456, 2]]
}
```

## Blocks

A run of `length` bytes is cut into blocks of `block` raw bytes; the last block
holds the remainder. Each entry is `[stored length, method]`:

- method `0`: the block is stored as it is.
- method `n` (1 or more): the block is one zstd frame. Decompressed, it holds
  `n` byte planes: with `count = floor(raw length / n)`, plane `p` is the bytes
  at offsets `p`, `p + n`, `p + 2n`, … of the original, `count` of them, and the
  planes follow each other. Any bytes past `count × n` come last, unchanged.
  Method `1` is plain zstd.

Splitting floats into byte planes is what makes weights compress: the sign and
exponent bytes repeat and the mantissa bytes do not. LMSafe uses the element
width of each tensor (2 for FP16 and BF16, 4 for FP32) and picks a width by
trial for data whose layout it does not know.

Every zstd frame carries a content checksum, so a damaged block fails to
decompress instead of yielding wrong bytes.
