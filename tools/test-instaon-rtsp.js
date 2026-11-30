#!/usr/bin/env node
'use strict';
// InstaOn fallback test: SDK login formula unknown -> safe port scan -> RTSP live view on the found port.
//   node tools/fake-dvr.js & node tools/fake-p2p.js --true-relay --no-direct --rtsp-dev 25004 &
//   MYTCAM_LOGIN_SAMPLES=<samples that do not match> node tools/test-instaon-rtsp.js
var fs = require('fs'), execFileSync = require('child_process').execFileSync;
var bridge = require('../webos/service/lib/server'), hs = require('../webos/service/lib/p2p/handshake');
var failures = 0; function check(c, m) { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) failures++; }
function J(r) { return r.json(); }
bridge.createServer({ port: 0, p2pCloudConfig: Object.assign({}, hs.CLOUDS.easy4ip, { server: '127.0.0.1', port: 18800 }) }).then(function (s) {
  var base = 'http://127.0.0.1:' + s.port, token;
  return fetch(base + '/api/session', { method: 'POST', body: JSON.stringify({ mode: 'p2p', serial: 'TESTINSTAON00001', user: 'admin', pass: 'admin123' }) }).then(J).then(function (j) {
    token = j.token; return fetch(base + '/api/info?token=' + token).then(J);
  }).then(function (j) {
    check(j.ok && j.info.transport === 'rtsp' && /RTSP port 25004/.test(j.info.via), 'falls back to RTSP on moved port: ' + (j.ok ? j.info.via : j.error));
    return new Promise(function (resolve) {
      var ws = new WebSocket(base.replace('http', 'ws') + '/api/stream'); ws.binaryType = 'arraybuffer'; var chunks = [], meta = [];
      ws.onopen = function () { ws.send(JSON.stringify({ token: token, ch: 1 })); };
      ws.onmessage = function (e) { if (typeof e.data === 'string') meta.push(JSON.parse(e.data)); else chunks.push(Buffer.from(e.data)); };
      setTimeout(function () { ws.close(); fs.writeFileSync('/tmp/instaon-rtsp.mp4', Buffer.concat(chunks)); resolve(meta); }, 6000);
    });
  }).then(function (meta) {
    var init = meta.filter(function (m) { return m.type === 'init'; })[0];
    check(!!init, 'live init over RTSP: ' + JSON.stringify(init || meta));
    var info = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,nb_read_frames', '-of', 'json', '/tmp/instaon-rtsp.mp4']).toString()).streams[0];
    check(+info.nb_read_frames > 20, 'video decodes: ' + JSON.stringify(info));
    return fetch(base + '/api/p2plog?token=' + token).then(J);
  }).then(function (j) {
    console.log('  trace: ' + j.log.filter(function (l) { return /Port scan|RTSP:|SDK|DVRIP/.test(l); }).map(function (l) { return l.slice(13); }).join('\n         '));
    process.exit(failures ? 1 : 0);
  });
}).catch(function (e) { console.log('ERROR', e.stack); process.exit(1); });
