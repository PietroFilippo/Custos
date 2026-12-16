# The classifier's model

Custos uses this image classifier to hide adult media on X that carries no label. It ships inside the extension and runs on your device.

| File | What it is |
|---|---|
| `model.json` | The network, as a TensorFlow.js graph model |
| `weights.bin` | Its weights in half precision (6 MB) |
| `last-layer.json` | Custos's adjustment of the last layer; already part of `weights.bin`, not packaged |

## Where it comes from

The model is [`OwenElliott/image-safety-classifier-xs`](https://huggingface.co/OwenElliott/image-safety-classifier-xs), revision `2b33625727f94d117e9896bec2521d8fa030caa2` (MIT License): a SwiftFormer-XS with 3.0 million parameters. It is itself a fine-tune of [`timm/swiftformer_xs.dist_in1k`](https://huggingface.co/timm/swiftformer_xs.dist_in1k), revision `ac0196f198e58c82183a67f5f5c0952421b3e6ac` (Apache License 2.0).

It looks at a 224 × 224 picture and returns three probabilities: `NSFL` (gore), `NSFW`, and `SFW`. Custos acts on `NSFW` alone; `x-verdict.js` holds the cutoffs.

Until 0.5.0 Custos used the MobileNetV2 model of NSFWJS. That model gave drawn and 3D-rendered adult media scores near zero, so no sensitivity setting could hide them.

## What Custos changed

`scripts/convert-model.mjs` makes `model.json` and `weights.bin` from the published weights. It is not a build step; the result is committed.

```sh
node scripts/convert-model.mjs <model.safetensors>           # write model.json and weights.bin
node scripts/convert-model.mjs <model.safetensors> --check   # compare with the committed files
```

1. **Format.** The PyTorch weights become a TensorFlow.js graph, with each normalization folded into the layer next to it. On 113 pictures the scores differ from the original's by at most 0.0011.
2. **Last layer.** `last-layer.json` is added to the `NSFW` output: 220 weights and a bias. Everything before it is unchanged.

The adjustment is a logistic regression on the 220 feature values the network computes for a picture, held close to the published layer. It was fitted to:

- **9,148 harmless pictures** from 25 public datasets, listed below, and the paintings in `assets/sacred-art/`;
- **136 adult pictures**: thumbnails of public adult posts on X, found while testing. They were scored in memory. Neither the pictures nor their addresses are kept here.

Two public models labelled them, `SmilingWolf/wd-vit-tagger-v3` and `Freepik/nsfw_image_detector`; nobody sorted them by eye. 2,022 drawings that are suggestive but not explicit (swimsuits, tight clothes) were left out, so the model was not taught either way about them.

<details>
<summary>Datasets on Hugging Face</summary>

`kurumikz/AnimeOmni`, `alfredplpl/anime-with-caption-cc0`, `none-yet/anime-captions`, `Norod78/cartoon-blip-captions`, `Norod78/simpsons-blip-captions`, `diffusers/pokemon-gpt4-captions`, `ayoubkirouane/One-Piece-anime-captions`, `ehristoforu/midjourney-images`, `brivangl/midjourney-v6-llava`, `OpenDatasets/dalle-3-dataset`, `sayakpaul/coco-30-val-2014`, `jxie/flickr8k`, `not-lain/meme-dataset`, `ethz/food101`, `SaffalPoosh/deepFashion-with-masks`, `ashraq/fashion-product-images-small`, `HuggingFaceM4/FairFace`, `mattymchen/celeba-hq`, `KejuMozarella/CelebrityFacesDataset`, `Bingsu/Gameplay_Images`, `taesiri/steam_screenshots_samples_2`, `Bingsu/Human_Action_Recognition`, `HES-XPLAIN/SportsImageClassification`, `rotemvahava/yoga-poses-107`, `SiddharthStarr/indian_dance_forms`

</details>

## How well it works

Measured in Zen through the extension's own code, hidden at **Balanced**:

| | NSFWJS model | This model |
|---|---|---|
| Adult pictures from X (148, of which 136 were used above) | 94 | 145 |
| Photos posted by 49 official accounts (233) | 3 | 1 |
| Videos posted by them (94; 96 for the NSFWJS model) | 22 | 5 |

Each picture judged by a layer fitted without it (five folds), hidden at Balanced:

| | NSFWJS model | This model |
|---|---|---|
| Drawn adult pictures (28) | 21% | 100% |
| Other adult pictures (120) | 83% | 98% |
| Photos, screenshots, and the like (5,512) | 9.6% | 1.0% |
| Ordinary drawings (3,636) | 0.2% | 0.9% |
| Suggestive drawings (2,022) | 0.4% | 6.4% |

This second table was computed outside the browser, where pictures are scaled in another way. That is why the NSFWJS model finds more of the adult pictures here than in the first table.

The gain on drawings has a price: suggestive but not explicit ones are hidden more often than before. The adult test set is small, so treat its percentages as rough. The model will still miss some media and hide some that is harmless.
