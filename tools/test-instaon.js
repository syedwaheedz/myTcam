#!/usr/bin/env node
'use strict';
// End-to-end InstaOn test: tools/fake-p2p.js (relay) + tools/fake-dvrip.js (SDK protocol) must be running.
//   node tools/fake-p2p.js --true-relay --no-direct & node tools/fake-dvrip.js --port 25101 --media x.dhav &
//   MYTCAM_LOGIN_SAMPLES=<samples from fake-dvrip --samples> node tools/test-instaon.js
var fs = require('fs'), execFileSync = require('child_process').execFileSync;
var bridge = require('../webos/service/lib/server'), hs = require('../webos/service/lib/p2p/handshake');
var failures = 0;
function check(c, m) { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) failures++; }
var cloud = Object.assign({}, hs.CLOUDS.easy4ip, { server: '127.0.0.1', port: 18800 });
function J(r) { return r.json(); }
function stream(base, token, msg, seconds, file) {
  return new Promise(function (resolve) {
    var ws = new WebSocket(base.replace('http', 'ws') + '/api/stream'); ws.binaryType = 'arraybuffer';
    var chunks = [], meta = [];
    ws.onopen = function () { ws.send(JSON.stringify(Object.assign({ token: token }, msg))); };
    ws.onmessage = function (e) { if (typeof e.data === 'string') meta.push(JSON.parse(e.data)); else chunks.push(Buffer.from(e.data)); };
    setTimeout(function () { ws.close(); fs.writeFileSync(file, Buffer.concat(chunks)); resolve({ meta: meta, n: chunks.length }); }, seconds * 1000);
  });
}
bridge.createServer({ port: 0, p2pCloudConfig: cloud }).then(function (s) {
  var base = 'http://127.0.0.1:' + s.port, token;
  function session(pass) { return fetch(base + '/api/session', { method: 'POST', body: JSON.stringify({ mode: 'p2p', serial: 'TESTINSTAON00001', user: 'admin', pass: pass }) }).then(J); }
  return session('admin123').then(function (j) {
    check(j.ok, 'InstaOn session created'); token = j.token;
    return fetch(base + '/api/info?token=' + token).then(J);
  }).then(function (j) {
    check(j.ok && j.info.channels.length === 16 && j.info.channels[0].name === 'CAM 1', 'camera info over SDK: ' + (j.ok ? j.info.channels.length + ' cameras, ' + j.info.via : j.error));
    return fetch(base + '/api/sdkdiag?token=' + token).then(J);
  }).then(function (j) {
    check(j.ok && j.result.ok && j.result.frames > 0, 'SDK test: ' + JSON.stringify(j.result));
    return stream(base, token, { ch: 3, sub: true }, 6, '/tmp/instaon-live.mp4');
  }).then(function (r) {
    var init = r.meta.filter(function (m) { return m.type === 'init'; })[0];
    check(!!init, 'live init: ' + JSON.stringify(init || r.meta));
    var info = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,width,height,nb_read_frames', '-of', 'json', '/tmp/instaon-live.mp4']).toString()).streams[0];
    check(info && +info.nb_read_frames > 20, 'live video decodes: ' + JSON.stringify(info));
    return fetch(base + '/api/p2plog?token=' + token).then(J);
  }).then(function (j) {
    console.log('  trace: ' + j.log.filter(function (l) { return /DVRIP|SDK test/.test(l); }).map(function (l) { return l.slice(13); }).join('\n         '));
    return session('wrong-password');
  }).then(function (j) {
    return fetch(base + '/api/info?token=' + j.token).then(J);
  }).then(function (j) {
    var dvrLog = process.env.DVRIP_LOG ? fs.readFileSync(process.env.DVRIP_LOG, 'utf8') : '';
    check(!j.ok && !/REJECTED/.test(dvrLog) && (dvrLog.match(/login OK/g) || []).length === 1, 'wrong password never sent to the DVR (DVR saw ' + (dvrLog.match(/login/g) || []).length + ' login, none rejected)');
    process.exit(failures ? 1 : 0);
  });
}).catch(function (e) { console.log('ERROR', e.stack); process.exit(1); });
