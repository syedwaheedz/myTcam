#!/usr/bin/env node
'use strict';
// End-to-end test of the bridge against tools/fake-dvr.js (must already be running).
// Streams channel 1 (H.264) and channel 2 (H.265), writes fMP4 files and decodes them with ffmpeg.
//   node tools/fake-dvr.js &  node tools/test-pipeline.js

var fs = require('fs');
var os = require('os');
var path = require('path');
var execFileSync = require('child_process').execFileSync;
var bridge = require('../webos/service/lib/server');

var DVR = { host: '127.0.0.1', httpPort: 8080, rtspPort: 8554, user: 'admin', pass: 'admin123' };
var out = path.join(os.tmpdir(), 'mytcam-test');
fs.mkdirSync(out, { recursive: true });
var failures = 0;
function check(cond, msg) { console.log((cond ? 'PASS ' : 'FAIL ') + msg); if (!cond) failures++; }

function stream(base, token, msg, seconds, file) {
  return new Promise(function (resolve) {
    var ws = new WebSocket(base.replace('http', 'ws') + '/api/stream');
    ws.binaryType = 'arraybuffer';
    var chunks = [], meta = [], segs = 0;
    ws.onopen = function () { ws.send(JSON.stringify(Object.assign({ token: token }, msg))); };
    ws.onmessage = function (e) {
      if (typeof e.data === 'string') meta.push(JSON.parse(e.data));
      else { chunks.push(Buffer.from(e.data)); segs++; }
    };
    setTimeout(function () {
      ws.close();
      fs.writeFileSync(file, Buffer.concat(chunks));
      resolve({ meta: meta, segs: segs });
    }, seconds * 1000);
  });
}

function decodeFrames(file) {
  var r = execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries',
    'stream=codec_name,width,height,nb_read_frames', '-of', 'json', file]).toString();
  var errs = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'null', '-'], { stdio: ['ignore', 'pipe', 'pipe'] }).toString();
  return { info: JSON.parse(r).streams[0], errs: errs };
}

bridge.createServer({ port: 0 }).then(function (s) {
  var base = 'http://127.0.0.1:' + s.port;
  var token;
  return fetch(base + '/api/session', { method: 'POST', body: JSON.stringify(DVR) }).then(function (r) { return r.json(); })
    .then(function (j) {
      check(j.ok && j.token, 'session created');
      token = j.token;
      return fetch(base + '/api/info?token=' + token).then(function (r) { return r.json(); });
    }).then(function (j) {
      check(j.ok && j.info.channels.length === 4, 'device info: ' + JSON.stringify(j.info));
      return fetch(base + '/api/snapshot?ch=1&token=' + token);
    }).then(function (r) {
      check(r.status === 200 && /jpeg/.test(r.headers.get('content-type')), 'snapshot jpeg');
      var d = new Date(), pad = function (n) { return (n < 10 ? '0' : '') + n; };
      var day = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
      return fetch(base + '/api/records?ch=1&token=' + token + '&start=' + encodeURIComponent(day + ' 00:00:00') + '&end=' + encodeURIComponent(day + ' 23:59:59')).then(function (x) { return x.json(); });
    }).then(function (j) {
      check(j.ok && j.files.length === 3, 'recording search: ' + (j.files ? j.files.length : j.error) + ' files');
      return fetch(base + '/api/ptz?ch=1&action=start&code=Left&token=' + token).then(function (x) { return x.json(); });
    }).then(function (j) {
      check(j.ok, 'ptz');
      return fetch(base + '/api/session', { method: 'POST', body: JSON.stringify(Object.assign({}, DVR, { pass: 'wrong' })) }).then(function (r) { return r.json(); });
    }).then(function (j) {
      return fetch(base + '/api/info?token=' + j.token).then(function (r) { return r.json().then(function (b) { return { r: r, b: b }; }); });
    }).then(function (x) {
      check(x.r.status === 401 && /password/i.test(x.b.error), 'wrong password reported: ' + x.b.error);
      return stream(base, token, { ch: 1, sub: 1 }, 3, path.join(out, 'ch1.mp4'));
    }).then(function (r) {
      var init = r.meta.filter(function (m) { return m.type === 'init'; })[0];
      check(init && /^avc1\./.test(init.codec) && init.width === 704 && init.height === 576, 'H.264 init ' + JSON.stringify(init));
      var d = decodeFrames(path.join(out, 'ch1.mp4'));
      check(d.info.codec_name === 'h264' && d.info.nb_read_frames >= 60 && !d.errs.trim(), 'H.264 decoded ' + d.info.nb_read_frames + ' frames ' + d.errs.trim());
      return stream(base, token, { ch: 2, sub: 0 }, 3, path.join(out, 'ch2.mp4'));
    }).then(function (r) {
      var init = r.meta.filter(function (m) { return m.type === 'init'; })[0];
      check(init && /^hvc1\./.test(init.codec) && init.width === 704, 'H.265 init ' + JSON.stringify(init));
      var d = decodeFrames(path.join(out, 'ch2.mp4'));
      check(d.info.codec_name === 'hevc' && d.info.nb_read_frames >= 60 && !d.errs.trim(), 'H.265 decoded ' + d.info.nb_read_frames + ' frames ' + d.errs.trim());
      var d0 = new Date(), pad = function (n) { return (n < 10 ? '0' : '') + n; };
      var day = d0.getFullYear() + '-' + pad(d0.getMonth() + 1) + '-' + pad(d0.getDate());
      return stream(base, token, { ch: 3, mode: 'playback', start: day + ' 09:00:00', end: day + ' 10:00:00' }, 2, path.join(out, 'pb.mp4'));
    }).then(function (r) {
      check(r.segs > 30, 'playback stream segments: ' + r.segs);
      return stream(base, 'nope', { ch: 1 }, 1, path.join(out, 'bad.mp4'));
    }).then(function (r) {
      check(r.meta[0] && r.meta[0].type === 'error', 'bad token rejected');
      console.log(failures ? failures + ' FAILURE(S)' : 'ALL PASSED');
      process.exit(failures ? 1 : 0);
    });
}).catch(function (e) { console.error(e); process.exit(1); });
