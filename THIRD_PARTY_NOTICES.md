# Third-party notices

The production extension includes these locally bundled dependencies:

- **Image Safety Classifier XS** (the classifier's model, in `model/`) — MIT License. Copyright (c) 2026 Owen Elliott. Source: <https://huggingface.co/OwenElliott/image-safety-classifier-xs>. It is a fine-tune of **SwiftFormer-XS** (`timm/swiftformer_xs.dist_in1k`) — Apache License 2.0. Source: <https://huggingface.co/timm/swiftformer_xs.dist_in1k>. Changes made for Custos: converted to a TensorFlow.js graph model in half precision, with an adjusted last layer. Details: <https://github.com/PietroFilippo/Custos/blob/main/model/README.md>
- **TensorFlow.js 4.22.0** (`@tensorflow/tfjs-core`, `@tensorflow/tfjs-converter`, `@tensorflow/tfjs-backend-webgl`, `@tensorflow/tfjs-backend-cpu`) — Apache License 2.0. Copyright The TensorFlow Authors. Source: <https://github.com/tensorflow/tfjs>
- **TensorFlow.js WebAssembly backend 4.22.0** (`@tensorflow/tfjs-backend-wasm`, including its prebuilt `.wasm` binaries, which incorporate XNNPACK under the BSD 3-Clause License) — Apache License 2.0. Copyright The TensorFlow Authors. Source: <https://github.com/tensorflow/tfjs/tree/master/tfjs-backend-wasm>
- **long 4.0.0** (transitive dependency of `@tensorflow/tfjs-core`) — Apache License 2.0. Copyright Daniel Wirtz. Source: <https://github.com/dcodeIO/long.js>
- **seedrandom 3.0.5** (transitive dependency of `@tensorflow/tfjs-core`) — MIT License. Copyright David Bau; its Alea generator Copyright (C) 2010 by Johannes Baagøe. Source: <https://github.com/davidbau/seedrandom>

The full license texts ship with the extension in `licenses/`: `Image-Safety-Classifier-MIT.txt`, `TensorFlow.js-Apache-2.0.txt` (the Apache License 2.0, for SwiftFormer-XS and `long` too), `XNNPACK-BSD-3-Clause.txt`, and `seedrandom-MIT.txt`. TensorFlow.js publishes no NOTICE file. No dependency is loaded remotely at runtime.

Custos itself is released under the MIT License (`LICENSE`).

## Replacement paintings

The paintings in `assets/sacred-art/` cover hidden media when the sacred-art option is on. Each comes from a museum open-access program that dedicates its images to the public domain:

- **The Metropolitan Museum of Art**, Open Access (public domain, CC0). <https://www.metmuseum.org/about-the-met/policies-and-documents/open-access>
- **The Cleveland Museum of Art**, Open Access (CC0). <https://www.clevelandart.org/open-access>
- **National Gallery of Art, Washington**, Open Access (CC0). <https://www.nga.gov/artworks/free-images-and-open-access>
- **The Art Institute of Chicago**, public-domain works (CC0). <https://www.artic.edu/open-access/open-access-images>

`assets/sacred-art/CREDITS.json` lists every painting's title, artist, date, museum, and object page; the painting viewer shows the same credit. The packaged copies are re-encoded at a lower JPEG quality; the images are otherwise unchanged.

## Adult-domain data

The compressed data in `data/adult-domains.txt.gz` is derived from [The Block List Project pornography list](https://github.com/blocklistproject/Lists), released under the **Unlicense**. Its complete license is included in `data/ADULT_LIST_LICENSE.txt`. `data/adult-list.json` records the exact source revision, source URL, SHA-256 hashes, entry counts, and exclusions. Changes: validate domain syntax, exclude selected mixed-content parent domains and public suffixes, deduplicate, remove redundant children, sort, and gzip. This list is bundled; it is not fetched remotely while browsing.
