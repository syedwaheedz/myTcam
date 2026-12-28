#!/usr/bin/env node
'use strict';
// Run the myTcam bridge on a PC / Raspberry Pi / NAS (no TV needed).
// Useful for development in a desktop browser, or as a fallback if the
// on-TV service is blocked on your webOS version.
//   node tools/bridge.js [--port 8723] [--host 0.0.0.0] [--data ~/.mytcam]
// Then open http://<this-machine>:8723/ in a browser, or set
// "Bridge address" in the TV app settings to http://<this-machine>:8723

var path = require('path');
var os = require('os');
var bridge = require('../webos/service/lib/server');

function arg(name, def) {
  var i = process.argv.indexOf('--' + name);
  return i > 0 ? process.argv[i + 1] : def;
}

var p2pTest = arg('p2p-test-server', null); // e.g. 127.0.0.1:18800 for tools/fake-p2p.js
var hs = require('../webos/service/lib/p2p/handshake');

bridge.createServer({
  p2pCloudConfig: p2pTest ? Object.assign({}, hs.CLOUDS.easy4ip, { server: p2pTest.split(':')[0], port: parseInt(p2pTest.split(':')[1], 10) }) : null,
  host: arg('host', '0.0.0.0'),
  port: parseInt(arg('port', '8723'), 10),
  staticDir: path.join(__dirname, '..', 'webos'),
  // Alerts: watcher settings, event history and clips (set MYTCAM_DATA or --data to move it).
  dataDir: arg('data', process.env.MYTCAM_DATA || path.join(os.homedir() || os.tmpdir(), '.mytcam')),
  log: function () { console.log.apply(console, [new Date().toISOString()].concat([].slice.call(arguments))); }
}).then(function (s) {
  console.log('myTcam bridge ' + bridge.VERSION + ' listening on port ' + s.port);
});
