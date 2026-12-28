# Third-party code in this folder

* `tf-bundle.js`, `tfjs-backend-wasm*.wasm`: TensorFlow.js 4.22.0 (tfjs-core, tfjs-converter,
  tfjs-backend-cpu, tfjs-backend-wasm), Apache License 2.0, © Google LLC. Bundled with esbuild by
  `tools/bundle-ai.sh`; the bundled packages' own license notices are at the end of `tf-bundle.js`.
* `jpeg-decoder.js`, `jpeg-encoder.js`: jpeg-js 0.4.4, BSD 3-Clause License, © 2014 Eugene Ware and
  contributors (decoder based on pdf.js, © Mozilla Foundation, Apache License 2.0; encoder based on
  the JPEG encoder by Andreas Ritter, BSD).
* Detection model (downloaded by `tools/fetch-model.js` into `webos/service/models/`, not committed):
  SSDLite MobileNet v2 trained on COCO, from the TensorFlow.js models (`@tensorflow-models/coco-ssd`),
  Apache License 2.0.
