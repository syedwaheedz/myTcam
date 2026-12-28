#!/bin/sh
# Rebuild the on-device detection runtime in webos/service/lib/ai/ (committed, so the app
# needs no npm install): TensorFlow.js core + converter + CPU and WASM backends as one file,
# the WASM binaries, and the jpeg-js decoder/encoder. Needs Node.js and npm.
#   sh tools/bundle-ai.sh
set -e
R=$(cd "$(dirname "$0")/.." && pwd); W=$(mktemp -d)
cd "$W"
npm init -y >/dev/null
npm install --silent @tensorflow/tfjs-core@4.22.0 @tensorflow/tfjs-backend-cpu@4.22.0 @tensorflow/tfjs-backend-wasm@4.22.0 \
  @tensorflow/tfjs-converter@4.22.0 jpeg-js@0.4.4 esbuild@0.24.0
cat > entry.js <<'JS'
var tf = require('@tensorflow/tfjs-core');
require('@tensorflow/tfjs-backend-cpu');
var wasm = require('@tensorflow/tfjs-backend-wasm');
var tfconv = require('@tensorflow/tfjs-converter');
module.exports = { tf: tf, loadGraphModel: tfconv.loadGraphModel, setWasmPaths: wasm.setWasmPaths };
JS
npx esbuild entry.js --bundle --platform=node --target=node8 --external:node-fetch --minify --legal-comments=eof --outfile="$R/webos/service/lib/ai/tf-bundle.js"
D=node_modules/@tensorflow/tfjs-backend-wasm/dist
cp "$D/tfjs-backend-wasm.wasm" "$D/tfjs-backend-wasm-simd.wasm" "$R/webos/service/lib/ai/"
cp node_modules/jpeg-js/lib/decoder.js "$R/webos/service/lib/ai/jpeg-decoder.js"
cp node_modules/jpeg-js/lib/encoder.js "$R/webos/service/lib/ai/jpeg-encoder.js"
echo "updated webos/service/lib/ai"
