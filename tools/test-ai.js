#!/usr/bin/env node
'use strict';
// Tests for myTcam's own person and vehicle detection (lib/ai). Uses made-up camera pictures, a
// stand-in detector for the event flow, and the real model when it has been downloaded
// (node tools/fetch-model.js). Nothing outside this machine is contacted.
//   node tools/test-ai.js

var http = require('http');
var fs = require('fs');
var os = require('os');
var path = require('path');
var watch = require('../webos/service/lib/watch');
var detect = require('../webos/service/lib/ai/detect');
var model = require('../webos/service/lib/ai/model');
var encodeJpeg = require('../webos/service/lib/ai/jpeg-encoder');

var failures = 0;
function check(c, m) { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) failures++; }
function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
function until(fn, ms) {
  var end = Date.now() + ms;
  return new Promise(function (resolve) {
    (function loop() { if (fn() || Date.now() > end) return resolve(fn()); setTimeout(loop, 50); })();
  });
}

// A 640x360 picture: grey ground, optionally a bright "person" block and a brightness shift.
function frame(opts) {
  opts = opts || {};
  var W = 640, H = 360, d = Buffer.alloc(W * H * 4), shift = opts.shift || 0;
  for (var y = 0; y < H; y++) {
    for (var x = 0; x < W; x++) {
      var p = (y * W + x) * 4, v = 90 + ((x >> 4) + (y >> 4)) % 2 * 20 + shift;
      if (opts.person && x >= 300 && x < 340 && y >= 150 && y < 260) v = 240;
      d[p] = d[p + 1] = d[p + 2] = Math.max(0, Math.min(255, v)); d[p + 3] = 255;
    }
  }
  return encodeJpeg({ data: d, width: W, height: H }, 85).data;
}

// The real Detector's picture handling, with a stand-in model: "finds" a person where the
// bright block is.
function FakeDetector() { detect.Detector.call(this, {}); this.backend = 'fake'; this.runs = 0; }
FakeDetector.prototype = Object.create(detect.Detector.prototype);
FakeDetector.prototype.load = function () { return Promise.resolve(); };
FakeDetector.prototype.detect = function (img) {
  this.runs++;
  var p = (200 * img.width + 320) * 3;
  var found = img.data[p] > 200 ? [{ kind: 'person', name: 'person', score: 0.9, box: [300, 150, 40, 110] }] : [];
  return Promise.resolve(found);
};

// ---------- change check ----------
(function () {
  var d = new FakeDetector();
  var a = d.thumb(d.decode(frame())), b = d.thumb(d.decode(frame({ person: true }))), c = d.thumb(d.decode(frame({ shift: 40 })));
  check(d.changed(a, a) === 0, 'the same picture counts as unchanged');
  check(d.changed(a, b) > 0.004, 'a new object counts as a change (' + d.changed(a, b).toFixed(4) + ')');
  check(d.changed(a, c) < 0.004, 'the whole scene getting brighter does not count as a change (' + d.changed(a, c).toFixed(4) + ')');
  check(detect.iou([0, 0, 10, 10], [0, 0, 10, 10]) === 1 && detect.iou([0, 0, 10, 10], [20, 20, 5, 5]) === 0, 'box overlap is measured');
  var img = d.decode(frame({ person: true }));
  var jpg = d.annotate(img, [{ kind: 'person', box: [300, 150, 40, 110] }]);
  var back = d.decode(jpg), p = (150 * back.width + 301) * 3;
  check(jpg[0] === 0xff && jpg[1] === 0xd8 && back.data[p] > 180 && back.data[p + 1] < 120, 'the alert picture has a red box around the person');
  check(watch.smartLabel({ people: 1, vehicles: 0 }) === 'Person seen' && watch.smartLabel({ people: 2, vehicles: 1 }) === '2 people and a vehicle seen' &&
    watch.smartLabel({ people: 0, vehicles: 3 }) === '3 vehicles seen', 'event names read well');
  var r = Object.assign({}, watch.DEFAULT_RULES, { armed: 'always', types: 'ai' });
  check(!watch.ruleMatches(r, 'a', { code: 'VideoMotion', action: 'Start', channel: 1, presence: true }, new Date()) &&
    watch.ruleMatches(r, 'a', { code: 'AIPerson', action: 'Start', channel: 1, presence: true, source: 'ai' }, new Date()),
    '"only myTcam detection" ignores the recorder\'s plain motion alarms');
  check(!model.complete(fs.mkdtempSync(path.join(os.tmpdir(), 'mytcam-nomodel-'))), 'a missing model is noticed');
})();

// ---------- watcher with smart detection ----------
function fakeTelegram() {
  var got = [];
  var srv = http.createServer(function (req, res) {
    var chunks = [];
    req.on('data', function (c) { chunks.push(c); });
    req.on('end', function () { got.push({ url: req.url, size: Buffer.concat(chunks).length }); res.writeHead(200); res.end('{"ok":true,"result":{}}'); });
  });
  return new Promise(function (r) { srv.listen(0, '127.0.0.1', function () { r({ srv: srv, got: got, base: 'http://127.0.0.1:' + srv.address().port + '/tg' }); }); });
}

function watcherTest() {
  return fakeTelegram().then(function (tg) {
    var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mytcam-ai-'));
    var shots = { 1: 0, 2: 0 }, scene = { person: false };
    var device = {
      host: '127.0.0.1', httpPort: 9, auth: { header: function () { return null; }, setChallenge: function () {} }, // no alarm stream here
      snapshot: function (ch) {
        shots[ch]++;
        if (ch === 2) return Promise.reject(new Error('no camera on this channel'));
        return Promise.resolve({ body: frame({ person: scene.person }) });
      }
    };
    var det = new FakeDetector();
    var w = new watch.Watcher({ dataDir: dir, detector: det, deviceFor: function () { return device; }, notifyBase: { telegram: tg.base } });
    w.setRecorders([{ id: 'r1', name: 'Shop', cfg: { mode: 'ip', host: '127.0.0.1' }, channels: [{ id: 1, name: 'Front' }, { id: 2, name: 'Empty' }] }]);
    w.setNotify({ telegram: { enabled: true, token: '1:X', chatId: '7' } });
    w.setRules({ armed: 'always', types: 'ai', clipSeconds: 0, cooldownSec: 0, aiEnabled: true, aiEvery: 1 });
    var events = [];
    w.on('event', function (e) { events.push(e); });
    return until(function () { return det.runs >= 1; }, 5000).then(function () {
      check(w.status().ai.state === 'running', 'smart detection runs while armed (' + w.status().ai.state + ': ' + w.status().ai.detail + ')');
      return wait(2500);
    }).then(function () {
      check(det.runs === 1, 'an unchanged picture does not run the model again (' + det.runs + ' runs, ' + shots[1] + ' pictures)');
      check(!events.length, 'no event while nobody is there');
      check(shots[2] <= 3, 'a camera that keeps failing is left alone (' + shots[2] + ' tries)');
      scene.person = true;
      return until(function () { return events.length > 0; }, 5000);
    }).then(function () {
      var ev = events[0];
      check(ev && ev.source === 'ai' && ev.code === 'AIPerson' && ev.label === 'Person seen' && ev.camera === 'Front', 'a person makes an event (' + (ev && ev.label) + ' on ' + (ev && ev.camera) + ')');
      check(ev && ev.alert && ev.snapshot && fs.existsSync(w.file(ev.id, '.jpg')), 'it alerts, with the marked picture saved');
      check(ev && ev.objects && ev.objects[0].name === 'person' && ev.objects[0].score === 0.9, 'what was found is kept with the event');
      return until(function () { return tg.got.some(function (g) { return /sendPhoto/.test(g.url); }); }, 5000);
    }).then(function () {
      check(tg.got.some(function (g) { return /sendMessage/.test(g.url); }) && tg.got.some(function (g) { return /sendPhoto/.test(g.url) && g.size > 2000; }),
        'Telegram gets the alert and then the marked picture');
      var n = events.length;
      return wait(2500).then(function () { check(events.length === n, 'the same person still in view does not make more events right away'); });
    }).then(function () {
      var motion = w._onAlarm(w.recorders[0], { code: 'VideoMotion', action: 'Start', channel: 1, presence: true, label: 'Motion' });
      check(!motion.alert, 'with "only myTcam detection", plain motion is listed but not alerted');
      w.setRules({ armed: 'off' });
      return wait(300);
    }).then(function () {
      check(w.status().ai.state === 'idle', 'smart detection waits while not armed (' + w.status().ai.state + ')');
      w.setRules({ aiEnabled: false });
      check(w.status().ai.state === 'off', 'smart detection can be switched off');
      check(JSON.parse(fs.readFileSync(path.join(dir, 'watch.json'), 'utf8')).rules.aiEnabled === false, 'the setting is saved');
      w.stop();
      tg.srv.close();
    });
  });
}

// ---------- the real model ----------
function realModel() {
  var dir = path.join(__dirname, '..', 'webos', 'service', 'models', model.NAME);
  if (!model.complete(dir)) { console.log('(detection model not downloaded: run node tools/fetch-model.js to test it)'); return Promise.resolve(); }
  var d = new detect.Detector({ log: function () {} });
  var t0 = Date.now();
  return d.load().then(function () {
    check(/wasm|cpu/.test(d.backend), 'the model loads on this device (' + d.backend + ', ' + (Date.now() - t0) + ' ms)');
    var img = d.decode(frame());
    return d.detect(img, 0.5).then(function (objs) {
      check(objs.length === 0, 'nothing is found in an empty picture (' + d.lastMs + ' ms)');
      var wide = { width: 1280, height: 720, data: new Uint8Array(1280 * 720 * 3).fill(100) };
      return d.detect(wide, 0.5);
    }).then(function (objs) {
      check(objs.length === 0, 'a wide picture is checked whole and in halves (' + d.lastMs + ' ms)');
    });
  });
}

watcherTest().then(realModel).then(function () {
  console.log(failures ? failures + ' FAILED' : 'all passed');
  process.exit(failures ? 1 : 0);
}).catch(function (e) { console.log('FAIL ' + e.stack); process.exit(1); });
