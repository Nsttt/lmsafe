---

title: Your first archive
description: Save one small file from a model, check it on disk and add the weights when you're ready.
section: Getting started
order: 20
---

## Find a model

Open **Discover** and paste [https://huggingface.co/HuggingFaceTB/SmolLM2-135M](https://huggingface.co/HuggingFaceTB/SmolLM2-135M) into the search box. You can also search for `SmolLM2` and pick the 135M model from the results.

## Choose a single file

1. Choose **Add to safe** and leave **Data store** on the default store.
2. Clear **All files** before filtering. The checkbox only affects visible files, so filtering first can leave large weights selected.
3. Select `config.json`. Confirm that the count shows one selected file and choose **Start archiving**.

Open **Jobs** to follow the download and verification. A small file may already be in the history by the time you get there.

## Check the result

Open **Archives** and select the model. With the default Docker volume, you can also inspect its directory from the folder containing `compose.yaml`.

```sh
docker compose exec lmsafe ls -a /data/archives/HuggingFaceTB/SmolLM2-135M
```

Look for `config.json` and `.lmsafe.json`. The first is the original model configuration. The second records the archive so LMSafe can find it again after a [rescan](/docs/stores/#rebuild-the-catalogue).

## Add more files

The configuration alone can't run a model. In the archive’s **Files** section, select **Not on disk** and pick the weights and tokenizer files you need. Review the total size on the **Fetch** button before you start.

For a dataset, switch **Discover** to **Datasets** and follow the same steps. Dataset paths have an extra `datasets/` directory under the store root.
