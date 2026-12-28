'use strict';
// The detection model's files, where they come from, and their checksums.
// SSDLite MobileNet v2 trained on COCO (80 kinds of object), TensorFlow.js graph model.

var fs = require('fs');
var path = require('path');
var https = require('https');
var crypto = require('crypto');

var NAME = 'ssdlite_mobilenet_v2';
var BASE = 'https://storage.googleapis.com/tfjs-models/savedmodel/ssdlite_mobilenet_v2/';
var FILES = {
  'model.json': '3770b2528339b1e3340cb74360e1e40401816b009779aeb8d0cce3a4353ea3a9',
  'group1-shard1of5': '0e7af0f713e98521252321f7f84892c31cefccccec3ac64c84e5065b75ed5646',
  'group1-shard2of5': '74cc6cfc2c4510c9cd81b8ad4cebf6f6a8f305119bb365ce0eb96276da38519a',
  'group1-shard3of5': '50383033f893eae136392a403e8f70ade5efd90867df5695c4ca5ac640e14f38',
  'group1-shard4of5': 'd856dc534c780068bbf6c666ce1516df2c8433d87578aa31fcdf197de7058cc2',
  'group1-shard5of5': '3d356f1fb6dfca6af78c56db34d9326706d0196e303f9de6b04f236ca79ed309'
};

function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

function mkdirp(dir) {
  if (fs.existsSync(dir)) return;
  mkdirp(path.dirname(dir));
  try { fs.mkdirSync(dir); } catch (e) { if (!fs.existsSync(dir)) throw e; }
}

// True when every file is present and matches its checksum.
function complete(dir) {
  try {
    return Object.keys(FILES).every(function (f) {
      var p = path.join(dir, f);
      return fs.existsSync(p) && sha256(fs.readFileSync(p)) === FILES[f];
    });
  } catch (e) { return false; }
}

function get(url, redirects) {
  return new Promise(function (resolve, reject) {
    https.get(url, function (res) {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && (redirects || 0) < 3) {
        res.resume();
        return resolve(get(res.headers.location, (redirects || 0) + 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode + ' for ' + url)); }
      var chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () { resolve(Buffer.concat(chunks)); });
      res.on('error', reject);
    }).on('error', reject).setTimeout(120000, function () { this.destroy(new Error('download timed out')); });
  });
}

// Download any missing or damaged file into dir. A file that fails its checksum is never kept.
function fetch(dir, log) {
  log = log || function () {};
  mkdirp(dir);
  return Object.keys(FILES).reduce(function (chain, f) {
    return chain.then(function () {
      var p = path.join(dir, f);
      if (fs.existsSync(p) && sha256(fs.readFileSync(p)) === FILES[f]) return;
      log('downloading ' + f);
      return get(BASE + f).then(function (buf) {
        if (sha256(buf) !== FILES[f]) throw new Error('checksum mismatch for ' + f);
        fs.writeFileSync(p + '.part', buf);
        fs.renameSync(p + '.part', p);
      });
    });
  }, Promise.resolve());
}

// A TensorFlow.js IOHandler that reads the model from local files.
function ioHandler(dir) {
  return {
    load: function () {
      var m = JSON.parse(fs.readFileSync(path.join(dir, 'model.json'), 'utf8'));
      var specs = [], bufs = [];
      m.weightsManifest.forEach(function (g) {
        specs = specs.concat(g.weights);
        g.paths.forEach(function (p) { bufs.push(fs.readFileSync(path.join(dir, p))); });
      });
      var all = Buffer.concat(bufs);
      return Promise.resolve({
        modelTopology: m.modelTopology, weightSpecs: specs, format: m.format,
        weightData: all.buffer.slice(all.byteOffset, all.byteOffset + all.length)
      });
    }
  };
}

module.exports = { NAME: NAME, FILES: FILES, complete: complete, fetch: fetch, ioHandler: ioHandler };
