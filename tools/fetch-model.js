#!/usr/bin/env node
'use strict';
// Download the person/vehicle detection model (SSDLite MobileNet v2, COCO, TensorFlow.js format,
// about 18 MB) into webos/service/models/ssdlite_mobilenet_v2, checking every file's SHA-256.
// The release builds run this so the model ships inside the app; the app can also fetch it itself
// the first time detection is switched on (lib/ai/detect.js uses the same list).
//   node tools/fetch-model.js [target dir]
var path = require('path');
var model = require('../webos/service/lib/ai/model');
var dir = process.argv[2] || path.join(__dirname, '..', 'webos', 'service', 'models', model.NAME);
model.fetch(dir, function (m) { console.log(m); }).then(function () {
  console.log('model ready in ' + dir);
}, function (e) { console.error('model download failed: ' + e.message); process.exit(1); });
