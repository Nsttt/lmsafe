---

title: Save disk space
description: Skip copies of the same weights when you archive, and compact archives you already have without losing a byte.
section: Managing archives
order: 35
---

## Skip copies of the same weights

Many repositories ship one model several times: `model.safetensors` beside `pytorch_model.bin`, `tf_model.h5` and `flax_model.msgpack`. In the file picker, each weight format gets a toggle with its size. Select a toggle to include or leave out every file of that format.

When files look like the same weights in another framework's format, the picker says how many and how large they are. Choose **Skip them** to leave them out. The match goes by name and size, so treat it as a suggestion. You can fetch a skipped file later from the archive's **Files** list.

## Compact an archive

Open the archive, open its menu and choose **Compact…**. LMSafe packs every file of 8 MiB or more and leaves smaller files, such as configs and tokenizers, as they are. Follow the job in **Jobs**.

What you save depends on the files:

- BF16 weights, which most current models use, shrink by about 29%.
- FP16 and FP32 weights shrink by about 15%.
- Several GGUF quantizations of one model shrink by around half, because the variants reuse each other's tensors.
- A single GGUF quantization shrinks by 2–5%.
- Data that is already compressed, such as Parquet, images and audio, is left alone.

The archive page shows the result under **On disk**.

> **A packed file isn't a plain file.** It moves under `.lmsafe/` in the archive directory. Unpack the archive before you point llama.cpp, Ollama or `from_pretrained` at that directory.

Compacting is lossless. LMSafe packs a file, reads the packed copy back and compares its SHA-256 with the original's before it removes the original. You can pause or cancel the job at any point.

Compacting needs free space for the largest file, since the packed copy is written before the original goes.

## Use a compacted archive

**Verify**, **Update…**, **Move to store…** and **Re-download bad files** work as before. An update fetches changed files as plain files; run **Compact…** again to pack them.

To get the original files back, open the menu and choose **Unpack…**. LMSafe restores each file and checks it against its hash. The archive grows back to its downloaded size, so check the store's free space first.

## Compact every download

Set `LMSAFE_AUTO_COMPACT=true` to compact each archive once its download has verified. Leave it off if other tools read your archive directories directly.

## Read packed files without LMSafe

The format is documented in [`docs/packed-format.md`](https://github.com/Nsttt/lmsafe/blob/main/docs/packed-format.md). [`docs/unpack.py`](https://github.com/Nsttt/lmsafe/blob/main/docs/unpack.py) restores packed files with Python and `zstd`. Stop LMSafe before you run it.
