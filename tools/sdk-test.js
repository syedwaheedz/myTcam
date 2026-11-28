#!/usr/bin/env node
'use strict';
// One-command InstaOn test for Termux / any PC (no TV needed).
//   node tools/sdk-test.js <SERIAL> <PASSWORD> [USER=admin]
// Connects through CP Plus InstaOn, logs in to the DVR SDK (DHIP, 37777) the way gCMOB
// does, then retries RTSP video while the login is held. Prints the full trace.
var P2PTarget = require('../webos/service/lib/p2p/target');
var hs = require('../webos/service/lib/p2p/handshake');
var serial = (process.argv[2] || '').trim().toUpperCase();
var pass = process.argv[3] || '';
var user = process.argv[4] || 'admin';
var test = process.env.P2P_TEST_SERVER; // dev only: host:port of tools/fake-p2p.js
if (!serial) { console.log('usage: node tools/sdk-test.js <SERIAL> <PASSWORD> [USER]'); process.exit(2); }
var cfg = { mode: 'p2p', serial: serial, user: user, pass: pass, cloud: 'instaon', trace: true };
if (test) { cfg.cloud = 'custom'; cfg.cloudConfig = Object.assign({}, hs.CLOUDS.easy4ip, { server: test.split(':')[0], port: +test.split(':')[1] }); }
var t = new P2PTarget(cfg, function (m) { console.log(new Date().toISOString().slice(11, 23) + ' ' + m); });
console.log('myTcam SDK test — ' + serial + ' as ' + user + ' (password hidden)');
t.sdkDiag().then(function (r) {
  console.log('\n===== RESULT: ' + JSON.stringify(r) + ' =====');
  if (r.rtsp) console.log('VIDEO UNLOCKED by SDK login. Send this screenshot — next build switches live view to this method.');
  else if (r.login) console.log('Login works over the relay, but RTSP stays closed. Send this — next step is SDK video.');
  else console.log('Login did not complete. Send a screenshot of the lines above.');
}, function (e) { console.log('\n===== FAILED: ' + e.message + ' ====='); })
  .then(function () { t.close(); setTimeout(function () { process.exit(0); }, 500); });
