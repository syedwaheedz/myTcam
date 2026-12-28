#!/usr/bin/env node
'use strict';
// Tests for the alert watcher (lib/watch.js, lib/notify.js and the /api/watch, /api/events
// endpoints). Starts its own fake InstaOn cloud + recorder, and fake Telegram / WhatsApp
// servers, so nothing real is contacted. Clip recording is tested when ffmpeg is installed.
//   node tools/test-watch.js

var http = require('http');
var fs = require('fs');
var os = require('os');
var path = require('path');
var spawn = require('child_process').spawn;
var execFileSync = require('child_process').execFileSync;
var bridge = require('../webos/service/lib/server');
var watch = require('../webos/service/lib/watch');
var hs = require('../webos/service/lib/p2p/handshake');

var failures = 0;
function check(c, m) { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) failures++; }
function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
var kids = [];
function start(script, args) {
  var k = spawn(process.execPath, [path.join(__dirname, script)].concat(args || []), { stdio: process.env.VERBOSE ? 'inherit' : 'ignore' });
  kids.push(k); return k;
}
process.on('exit', function () { kids.forEach(function (k) { try { k.kill(); } catch (e) { /* ignore */ } }); });

// ---------- rules ----------
(function () {
  var r = Object.assign({}, watch.DEFAULT_RULES, { armed: 'schedule', from: '22:00', to: '07:00', tzOffsetMin: 330 });
  // 17:00 UTC = 22:30 IST (armed), 06:00 UTC = 11:30 IST (not armed), 01:00 UTC = 06:30 IST (armed)
  check(watch.isArmed(r, new Date('2026-12-28T17:00:00Z')), 'armed at 10:30 PM India time (overnight window)');
  check(!watch.isArmed(r, new Date('2026-12-28T06:00:00Z')), 'not armed at 11:30 AM India time');
  check(watch.isArmed(r, new Date('2026-12-28T01:00:00Z')), 'armed at 6:30 AM India time');
  check(watch.isArmed(Object.assign({}, r, { armed: 'always' }), new Date('2026-12-28T06:00:00Z')), '"always" is armed at any time');
  check(!watch.isArmed(Object.assign({}, r, { armed: 'off' }), new Date('2026-12-28T17:00:00Z')), '"off" is never armed');
  var night = new Date('2026-12-28T17:00:00Z');
  var motion = { code: 'VideoMotion', action: 'Start', channel: 3, presence: true };
  check(watch.ruleMatches(r, 'a', motion, night), 'motion at night matches');
  check(!watch.ruleMatches(r, 'a', { code: 'VideoLoss', action: 'Start', channel: 3, presence: false }, night), 'video loss is not a presence event');
  check(!watch.ruleMatches(Object.assign({}, r, { cameras: ['a:1'] }), 'a', motion, night), 'camera not in the list does not match');
  check(watch.ruleMatches(Object.assign({}, r, { cameras: ['a:3'] }), 'a', motion, night), 'camera in the list matches');
  check(watch.localTime(night, 330) === '10:30 PM', 'alert time is written in local time (' + watch.localTime(night, 330) + ')');
})();

// ---------- fake Telegram + WhatsApp ----------
var got = { telegram: [], whatsapp: [] };
function fakeApi() {
  var srv = http.createServer(function (req, res) {
    var chunks = [];
    req.on('data', function (c) { chunks.push(c); });
    req.on('end', function () {
      var body = Buffer.concat(chunks);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url.indexOf('/tg/bot') === 0) {
        got.telegram.push({ url: req.url, type: req.headers['content-type'], size: body.length, text: body.toString('latin1') });
        return res.end(JSON.stringify({ ok: true, result: {} }));
      }
      if (req.url.indexOf('/wa/') === 0) {
        got.whatsapp.push({ url: req.url, type: req.headers['content-type'], auth: req.headers.authorization, size: body.length, text: body.toString('latin1') });
        if (/\/media$/.test(req.url)) return res.end(JSON.stringify({ id: 'MEDIA1' }));
        return res.end(JSON.stringify({ messages: [{ id: 'wamid.1' }] }));
      }
      res.end('{}');
    });
  });
  return new Promise(function (r) { srv.listen(0, '127.0.0.1', function () { r(srv); }); });
}

function J(r) { return r.json(); }
function postJ(base, p, obj) { return fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj) }).then(J); }

var dhav = null;
try {
  var h264 = path.join(os.tmpdir(), 'mytcam-watch.h264');
  dhav = path.join(os.tmpdir(), 'mytcam-watch.dhav');
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=352x288:rate=25', '-t', '30', '-c:v', 'libx264', '-g', '25', '-bf', '0', '-x264-params', 'aud=1', '-f', 'h264', h264]);
  execFileSync(process.execPath, [path.join(__dirname, 'make-dhav.js'), h264, dhav], { stdio: 'ignore' });
} catch (e) { dhav = null; console.log('(ffmpeg not available: clip recording is not tested)'); }

var dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mytcam-watch-'));
fakeApi().then(function (api) {
  var apiBase = 'http://127.0.0.1:' + api.address().port;
  start('fake-p2p.js');
  start('fake-dvrip.js', ['--port', '25101', '--alarm-every', '1500'].concat(dhav ? ['--media', dhav] : []));
  var cloud = Object.assign({}, hs.CLOUDS.easy4ip, { server: '127.0.0.1', port: 18800 });
  return wait(800).then(function () {
    return bridge.createServer({ port: 0, log: process.env.WLOG ? function () { console.log.apply(console, ['  [bridge]'].concat([].slice.call(arguments))); } : null, dataDir: dataDir, p2pCloudConfig: cloud, notifyBase: { telegram: apiBase + '/tg', whatsapp: apiBase + '/wa' } });
  }).then(function (s) {
    var base = 'http://127.0.0.1:' + s.port;
    var sse = [];
    // live event stream
    var sreq = http.get(base + '/api/events/stream', function (res) {
      res.on('data', function (c) { sse.push(c.toString()); });
    });
    return postJ(base, '/api/watch/rules', { armed: 'always', cooldownSec: 4, clipSeconds: 3, tzOffsetMin: 330 }).then(function (j) {
      check(j.ok && j.rules.armed === 'always' && j.rules.clipSeconds === 3, 'rules saved');
      return postJ(base, '/api/watch/notify', {
        telegram: { enabled: true, token: '123:SECRET', chatId: '42' },
        whatsapp: { enabled: true, token: 'WATOKEN', phoneId: '555', to: '+91 98000 00000', template: 'cam_alert', lang: 'en' }
      });
    }).then(function (j) {
      check(j.ok && j.notify.telegram.token === '••••CRET' && j.notify.whatsapp.token === '••••OKEN', 'notification settings saved; tokens come back masked');
      return postJ(base, '/api/watch/recorders', { recorders: [{ id: 'arc', name: 'ARComplex', mode: 'p2p', serial: 'TESTINSTAON00001', user: 'admin', pass: 'admin123', channels: [{ id: 3, name: 'Shutter' }] }] });
    }).then(function (j) {
      check(j.ok && j.status.recorders.length === 1, 'recorder handed to the watcher');
      return fetch(base + '/api/watch').then(function (r) { return r.text(); });
    }).then(function (txt) {
      check(txt.indexOf('admin123') < 0 && txt.indexOf('SECRET') < 0 && txt.indexOf('WATOKEN') < 0, '/api/watch never returns passwords or tokens');
      var saved = fs.readFileSync(path.join(dataDir, 'watch.json'), 'utf8');
      check(saved.indexOf('"armed": "always"') >= 0, 'settings are kept on disk for restarts');
      return wait(dhav ? 16000 : 7000);
    }).then(function () {
      return fetch(base + '/api/watch').then(J);
    }).then(function (j) {
      check(j.status.recorders[0].state === 'listening', 'watcher is listening over InstaOn (' + j.status.recorders[0].state + ' ' + j.status.recorders[0].detail + ')');
      return fetch(base + '/api/events?limit=50').then(J);
    }).then(function (j) {
      var evs = j.events, alerts = evs.filter(function (e) { return e.alert; });
      check(evs.length >= 3 && evs.every(function (e) { return e.camera === 'Shutter' && e.recorder === 'ARComplex'; }), evs.length + ' events recorded with camera and recorder names');
      check(alerts.length >= 1 && evs.some(function (e) { return e.cooledDown; }), alerts.length + ' alert(s); repeats on the same camera within the cooldown are not re-sent');
      var withClip = alerts.filter(function (e) { return e.clip; })[0];
      if (dhav) {
        check(!!withClip, 'alert has a ' + (withClip ? withClip.clipBytes + '-byte ' : '') + 'clip');
        if (withClip) {
          var f = path.join(dataDir, 'clips', withClip.id + '.mp4');
          var probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,nb_read_frames', '-of', 'json', f]).toString());
          var st = probe.streams[0];
          check(st.codec_name === 'h264' && +st.nb_read_frames >= 50, 'clip decodes: ' + st.codec_name + ', ' + st.nb_read_frames + ' frames');
          return fetch(base + '/api/events/clip?id=' + withClip.id, { headers: { Range: 'bytes=0-99' } }).then(function (r) {
            check(r.status === 206 && r.headers.get('content-range') === 'bytes 0-99/' + withClip.clipBytes, 'clip is served with seeking (Range)');
          });
        }
      }
    }).then(function () {
      var tg = got.telegram, wa = got.whatsapp;
      var tgVideo = tg.filter(function (t) { return /sendVideo$/.test(t.url); })[0] || tg[0];
      check(tg.length >= 1 && tgVideo.url.indexOf('/tg/bot123:SECRET/') === 0 && /Shutter \(ARComplex\)/.test(tgVideo.text) && /name="chat_id"\r\n\r\n42/.test(tgVideo.text),
        'Telegram got the alert (' + (tgVideo ? tgVideo.url.split('/').pop() : 'none') + ') with camera, recorder and chat');
      if (dhav) check(tg.some(function (t) { return /sendVideo$/.test(t.url) && t.size > 20000; }), 'Telegram got the clip as a video');
      var tmpl = wa.filter(function (w) { return /"type":"template"/.test(w.text); })[0];
      check(tmpl && tmpl.auth === 'Bearer WATOKEN' && /"to":"919800000000"/.test(tmpl.text) && /"name":"cam_alert"/.test(tmpl.text) && /Shutter \(ARComplex\)/.test(tmpl.text),
        'WhatsApp got the template message with the camera');
      if (dhav) check(wa.some(function (w) { return /\/media$/.test(w.url); }) && wa.some(function (w) { return /"type":"video"/.test(w.text); }), 'WhatsApp got the clip upload and the video message');
      check(sse.join('').indexOf('event: event') >= 0, 'the app gets events live (event stream)');
      // test button
      var before = got.telegram.length;
      return postJ(base, '/api/watch/test', {}).then(function (j) {
        check(j.ok && j.event.alert && j.event.test, 'test alert created');
        return wait(dhav ? 7000 : 2000);
      }).then(function () {
        check(got.telegram.slice(before).some(function (t) { return /\[TEST\]/.test(t.text); }), 'test alert reaches Telegram');
      });
    }).then(function () {
      // disarmed: events are recorded but nothing is sent
      return postJ(base, '/api/watch/rules', { armed: 'off' });
    }).then(function () {
      // let an alert that was already on its way finish, then watch for new ones
      var tgBefore;
      return wait(dhav ? 9000 : 3000).then(function () { tgBefore = got.telegram.length; return wait(4000); }).then(function () {
        return fetch(base + '/api/events?limit=3').then(J);
      }).then(function (j) {
        check(j.events[0] && !j.events[0].alert && got.telegram.length === tgBefore, 'with alerts off, events are listed but nothing is sent');
        sreq.destroy();
        s.server.close();
        if (s.watcher) s.watcher.stop();
      });
    });
  });
}).catch(function (e) { check(false, 'error: ' + (e.stack || e.message)); }).then(function () {
  console.log(failures ? failures + ' FAILED' : 'all watcher tests passed');
  process.exit(failures ? 1 : 0);
});
