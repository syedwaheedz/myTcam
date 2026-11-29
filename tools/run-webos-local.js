#!/usr/bin/env node
'use strict';
// Run the webOS myTcam app (UI + bridge service) on this machine, so you can open it in a
// browser and enter your own DVR / InstaOn credentials. No webOS device needed.
//
//   node tools/run-webos-local.js [--port 8723]
//
// Then open http://127.0.0.1:<port>/ and use the connection form. Your credentials are sent
// only to the bridge running here, which talks to your DVR exactly as the webOS app would.

var path = require('path');
var bridge = require('../webos/service/lib/server');

function arg(n, d) { var i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : d; }
var PORT = +arg('port', 8723);
var STATIC = path.join(__dirname, '..', 'webos');

bridge.createServer({
  host: '127.0.0.1',
  port: PORT,
  staticDir: STATIC,
  log: function () { console.log.apply(console, ['[myTcam]'].concat([].slice.call(arguments))); }
}).then(function (s) {
  console.log('myTcam running at http://127.0.0.1:' + s.port + '/  (bridge v' + bridge.VERSION + ')');
  console.log('Open that URL and enter your DVR account / user / password in the form.');
}).catch(function (e) {
  console.error('Failed to start:', e && e.stack || e);
  process.exit(1);
});
