'use strict';
// myTcam's own person and vehicle detection, run on the device itself (no outside service).
// A camera picture (JPEG) is checked for change first (cheap); only then the detection model runs.
//
// Model: SSDLite MobileNet v2 (COCO), TensorFlow.js with the WebAssembly backend (falls back to
// plain JavaScript where WebAssembly is missing). Wide pictures are checked as two overlapping
// halves so small people and bikes far away are still found.

var path = require('path');
var model = require('./model');
var decodeJpeg = require('./jpeg-decoder');
var encodeJpeg = require('./jpeg-encoder');

// COCO class ids (1-based) we care about, and what we call them.
var KINDS = { 1: 'person', 2: 'vehicle', 3: 'vehicle', 4: 'vehicle', 6: 'vehicle', 8: 'vehicle' };
var NAMES = { 1: 'person', 2: 'bicycle', 3: 'car', 4: 'motorcycle', 6: 'bus', 8: 'truck' };

function Detector(opts) {
  this.opts = opts || {};
  this.log = this.opts.log || function () {};
  this.ready = null;
  this.backend = null;
  this.lastMs = 0;
}

// Load the runtime and the model once. The model comes from the app package, else from the
// data folder, else it is downloaded into the data folder (checked against fixed checksums).
Detector.prototype.load = function () {
  var self = this;
  if (this.ready) return this.ready;
  this.ready = Promise.resolve().then(function () {
    var B = require('./tf-bundle');
    self.tf = B.tf;
    var dirs = [self.opts.modelDir, path.join(__dirname, '..', '..', 'models', model.NAME)]
      .concat(self.opts.dataDir ? [path.join(self.opts.dataDir, 'models', model.NAME)] : []).filter(Boolean);
    var found = dirs.filter(model.complete)[0];
    var dirP = found ? Promise.resolve(found)
      : self.opts.dataDir ? (self.log('detection model not found; downloading it once (about 18 MB)'),
        model.fetch(dirs[dirs.length - 1], self.log).then(function () { return dirs[dirs.length - 1]; }))
      : Promise.reject(new Error('detection model is missing'));
    return dirP.then(function (dir) {
      B.setWasmPaths(__dirname + path.sep);
      return self.tf.setBackend('wasm').then(function (ok) { return ok; }, function () { return false; }).then(function (ok) {
        if (!ok) return self.tf.setBackend('cpu');
        return true;
      }).then(function () {
        self.backend = self.tf.getBackend();
        return B.loadGraphModel(model.ioHandler(dir));
      });
    }).then(function (m) {
      self.model = m;
      self.log('detection ready (' + self.backend + ')');
      // warm up, so the first real picture isn't slow
      var z = self.tf.zeros([1, 300, 300, 3], 'int32');
      return m.executeAsync(z).then(function (r) { self.tf.dispose(r); z.dispose(); });
    });
  });
  this.ready.catch(function () { self.ready = null; });
  return this.ready;
};

// Small greyscale copy of a picture, for the change check.
function thumb(img, w, h) {
  var out = new Uint8Array(w * h), sx = img.width / w, sy = img.height / h, d = img.data;
  for (var y = 0; y < h; y++) {
    for (var x = 0; x < w; x++) {
      var i = (Math.floor(y * sy) * img.width + Math.floor(x * sx)) * 3;
      out[y * w + x] = (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8;
    }
  }
  return out;
}

// Share of the picture that changed between two thumbnails (0..1). Brightness shifts of the
// whole scene (clouds, auto exposure) are taken out first.
function changed(a, b) {
  if (!a || !b || a.length !== b.length) return 1;
  var ma = 0, mb = 0, n = a.length, i;
  for (i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
  var shift = (mb - ma) / n, count = 0;
  for (i = 0; i < n; i++) if (Math.abs(b[i] - a[i] - shift) > 28) count++;
  return count / n;
}

function iou(a, b) {
  var x1 = Math.max(a[0], b[0]), y1 = Math.max(a[1], b[1]);
  var x2 = Math.min(a[0] + a[2], b[0] + b[2]), y2 = Math.min(a[1] + a[3], b[1] + b[3]);
  var inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  var u = a[2] * a[3] + b[2] * b[3] - inter;
  return u > 0 ? inter / u : 0;
}

// Decode a JPEG into { width, height, data (RGB) }.
Detector.prototype.decode = function (jpeg) {
  return decodeJpeg(jpeg, { useTArray: true, formatAsRGBA: false, maxMemoryUsageInMB: 256 });
};

Detector.prototype.thumb = function (img) { return thumb(img, 64, 36); };
Detector.prototype.changed = changed;

// Find people and vehicles. Returns [{ kind, name, score, box: [x, y, w, h] in pixels }].
Detector.prototype.detect = function (img, minScore) {
  var self = this, tf = this.tf;
  minScore = minScore || 0.5;
  var t0 = Date.now();
  var W = img.width, H = img.height;
  // the whole picture (big, close objects) plus two overlapping halves (small, far objects)
  var tiles = W / H > 1.45
    ? [[0, 0, W, H], [0, 0, Math.round(W * 0.55), H], [Math.round(W * 0.45), 0, W - Math.round(W * 0.45), H]]
    : [[0, 0, W, H]];
  var full = tf.tensor3d(img.data, [H, W, 3], 'int32');
  var found = [];
  return tiles.reduce(function (chain, t) {
    return chain.then(function () {
      var input = tf.tidy(function () {
        var part = t[2] === W && t[3] === H ? full : tf.slice(full, [t[1], t[0], 0], [t[3], t[2], 3]);
        return tf.expandDims(tf.cast(tf.image.resizeBilinear(part, [300, 300]), 'int32'));
      });
      return self.model.executeAsync(input).then(function (res) {
        input.dispose();
        var scores = res[0].dataSync(), boxes = res[1].dataSync();
        var n = res[0].shape[1], k = res[0].shape[2];
        tf.dispose(res);
        // best class per box, only for the kinds we care about
        var cand = [];
        for (var i = 0; i < n; i++) {
          var best = 0, cls = 0;
          for (var j = 0; j < k; j++) if (scores[i * k + j] > best) { best = scores[i * k + j]; cls = j + 1; }
          if (best >= minScore && KINDS[cls]) {
            var y1 = boxes[i * 4], x1 = boxes[i * 4 + 1], y2 = boxes[i * 4 + 2], x2 = boxes[i * 4 + 3];
            cand.push({ cls: cls, score: best, box: [t[0] + x1 * t[2], t[1] + y1 * t[3], (x2 - x1) * t[2], (y2 - y1) * t[3]] });
          }
        }
        found = found.concat(cand);
      });
    });
  }, Promise.resolve()).then(function () {
    full.dispose();
    // merge overlapping boxes of the same kind (within a tile and across the two halves)
    found.sort(function (a, b) { return b.score - a.score; });
    var keep = [];
    found.forEach(function (f) {
      if (f.box[2] < 6 || f.box[3] < 6) return;
      if (keep.some(function (k) { return KINDS[k.cls] === KINDS[f.cls] && iou(k.box, f.box) > 0.45; })) return;
      keep.push(f);
    });
    self.lastMs = Date.now() - t0;
    return keep.slice(0, 20).map(function (f) {
      return { kind: KINDS[f.cls], name: NAMES[f.cls], score: Math.round(f.score * 100) / 100, box: f.box.map(Math.round) };
    });
  });
};

// The picture as a JPEG with a box around everything found (red: people, blue: vehicles).
Detector.prototype.annotate = function (img, objects, quality) {
  var W = img.width, H = img.height;
  var rgba = Buffer.alloc(W * H * 4);
  for (var i = 0, j = 0; i < W * H; i++, j += 3) { rgba[i * 4] = img.data[j]; rgba[i * 4 + 1] = img.data[j + 1]; rgba[i * 4 + 2] = img.data[j + 2]; rgba[i * 4 + 3] = 255; }
  var t = Math.max(2, Math.round(Math.min(W, H) / 270));
  objects.forEach(function (o) {
    var c = o.kind === 'person' ? [255, 59, 92] : [79, 125, 255];
    var x0 = Math.max(0, o.box[0]), y0 = Math.max(0, o.box[1]);
    var x1 = Math.min(W - 1, o.box[0] + o.box[2]), y1 = Math.min(H - 1, o.box[1] + o.box[3]);
    for (var y = y0; y <= y1; y++) {
      for (var x = x0; x <= x1; x++) {
        if (x - x0 < t || x1 - x < t || y - y0 < t || y1 - y < t) {
          var p = (y * W + x) * 4; rgba[p] = c[0]; rgba[p + 1] = c[1]; rgba[p + 2] = c[2];
        }
      }
    }
  });
  return encodeJpeg({ data: rgba, width: W, height: H }, quality || 75).data;
};

module.exports = { Detector: Detector, changed: changed, thumb: thumb, iou: iou, KINDS: KINDS };
