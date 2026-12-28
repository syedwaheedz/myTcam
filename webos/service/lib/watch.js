'use strict';
// The watcher: keeps listening to every saved recorder's alarms, keeps an event history,
// records a short clip when a rule matches, and sends the alert to Telegram / WhatsApp.
// With "smart detection" on, it also looks for people and vehicles itself (lib/ai), on this
// device, and treats what it finds like the recorder's own alarms.
//
// Files in dataDir:
//   watch.json   recorders (with their logins), rules, notification settings
//   events.json  the last MAX_EVENTS events
//   clips/       <eventId>.mp4 clips and <eventId>.jpg snapshots (oldest removed past MAX_CLIPS)

var fs = require('fs');
var path = require('path');
var crypto = require('crypto');
var EventEmitter = require('events').EventEmitter;
var util = require('util');
var alarms = require('./alarms');
var notify = require('./notify');
var RtspClient = require('./rtsp').RtspClient;
var Remuxer = require('./remuxer');
var smart = require('./ai/smart');

var MAX_EVENTS = 500;
var MAX_CLIPS = 150;

var DEFAULT_RULES = {
  enabled: true,
  armed: 'schedule',      // 'always' | 'schedule' | 'off'
  from: '22:00', to: '07:00',
  tzOffsetMin: null,      // minutes east of UTC; the app sends the device's own
  types: 'presence',      // 'presence' (motion, people, vehicles, intrusion...) | 'ai' (only myTcam's own
                          // person/vehicle detection) | 'all'
  cameras: [],            // ["<recorderId>:<channel>"]; empty = every camera
  cooldownSec: 120,       // one alert per camera within this time
  clipSeconds: 10,
  aiEnabled: false,       // myTcam's own person/vehicle detection, on this device
  aiObjects: 'all',       // 'people' | 'all' (people and vehicles)
  aiEvery: 4,             // seconds between checks of each camera
  aiMinScore: 0.55        // how sure the model must be (0.3..0.9)
};
var DEFAULT_NOTIFY = {
  telegram: { enabled: false, token: '', chatId: '' },
  whatsapp: { enabled: false, token: '', phoneId: '', to: '', template: '', lang: 'en' }
};

function hhmm(s) { var m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '')); return m ? (+m[1]) * 60 + (+m[2]) : null; }

// Minutes since local midnight for the device's time zone.
function localMinutes(date, tzOffsetMin) {
  if (tzOffsetMin === null || tzOffsetMin === undefined || isNaN(tzOffsetMin)) return date.getHours() * 60 + date.getMinutes();
  var utc = date.getUTCHours() * 60 + date.getUTCMinutes();
  return ((utc + tzOffsetMin) % 1440 + 1440) % 1440;
}

function isArmed(rules, date) {
  if (!rules.enabled || rules.armed === 'off') return false;
  if (rules.armed === 'always') return true;
  var f = hhmm(rules.from), t = hhmm(rules.to);
  if (f === null || t === null || f === t) return true;
  var now = localMinutes(date || new Date(), rules.tzOffsetMin);
  return f < t ? (now >= f && now < t) : (now >= f || now < t); // overnight window
}

function ruleMatches(rules, recorderId, ev, date) {
  if (!isArmed(rules, date)) return false;
  if (ev.action === 'Stop') return false;
  if (rules.types === 'ai' && ev.source !== 'ai') return false;
  if (rules.types !== 'all' && !ev.presence) return false;
  if (rules.cameras && rules.cameras.length && rules.cameras.indexOf(recorderId + ':' + ev.channel) < 0) return false;
  return true;
}

function localTime(date, tzOffsetMin) {
  var m = localMinutes(date, tzOffsetMin), h = Math.floor(m / 60), mm = m % 60;
  var ap = h >= 12 ? 'PM' : 'AM', h12 = h % 12 || 12;
  return h12 + ':' + (mm < 10 ? '0' : '') + mm + ' ' + ap;
}

function mkdirp(dir) {
  if (fs.existsSync(dir)) return;
  mkdirp(path.dirname(dir));
  try { fs.mkdirSync(dir); } catch (e) { if (!fs.existsSync(dir)) throw e; }
}
function readJson(file, def) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return def; } }
function writeJson(file, obj) {
  var tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 1));
  fs.renameSync(tmp, file);
}
function cfgKey(c) { return [c.mode, c.serial, c.cloudServer, c.host, c.httpPort, c.rtspPort, c.user, c.pass].join('\u0000'); }

// opts: { dataDir, log, deviceFor(cfg) -> dahua.Device, targetFor(cfg) -> P2PTarget, notifyBase: {telegram, whatsapp} }
function Watcher(opts) {
  EventEmitter.call(this);
  this.setMaxListeners(50);
  this.opts = opts;
  this.log = opts.log || function () {};
  this.dir = opts.dataDir;
  this.clipDir = path.join(this.dir, 'clips');
  mkdirp(this.clipDir);
  var saved = readJson(path.join(this.dir, 'watch.json'), {});
  this.recorders = saved.recorders || [];
  this.rules = Object.assign({}, DEFAULT_RULES, saved.rules || {});
  this.notifyCfg = {
    telegram: Object.assign({}, DEFAULT_NOTIFY.telegram, (saved.notify || {}).telegram || {}),
    whatsapp: Object.assign({}, DEFAULT_NOTIFY.whatsapp, (saved.notify || {}).whatsapp || {})
  };
  this.events = readJson(path.join(this.dir, 'events.json'), []);
  this.running = {};     // recorderId -> runner
  this.lastAlert = {};   // "rec:ch" -> time
  this._initSmart();
}
util.inherits(Watcher, EventEmitter);

Watcher.prototype._save = function () {
  writeJson(path.join(this.dir, 'watch.json'), { recorders: this.recorders, rules: this.rules, notify: this.notifyCfg });
};
Watcher.prototype._saveEvents = function () {
  var self = this;
  clearTimeout(this._evTimer);
  this._evTimer = setTimeout(function () { try { writeJson(path.join(self.dir, 'events.json'), self.events); } catch (e) { self.log('events save: ' + e.message); } }, 500);
};

Watcher.prototype.start = function () {
  var self = this;
  this.recorders.forEach(function (r) { self._startRecorder(r); });
  this._syncSmart();
};

Watcher.prototype.stop = function () {
  var self = this;
  Object.keys(this.running).forEach(function (id) { self._stopRecorder(id); });
  if (this.smart) this.smart.stop();
};

// Recorders come from the app (where the user adds them). Only changed ones restart.
Watcher.prototype.setRecorders = function (list) {
  var self = this;
  var next = (list || []).filter(function (r) { return r && r.id && r.cfg; }).map(function (r) {
    return { id: String(r.id), name: String(r.name || ''), cfg: r.cfg, channels: (r.channels || []).map(function (c) { return { id: c.id, name: c.name }; }) };
  });
  var byId = {};
  next.forEach(function (r) { byId[r.id] = r; });
  this.recorders.forEach(function (old) {
    var n = byId[old.id];
    if (!n || cfgKey(n.cfg) !== cfgKey(old.cfg)) self._stopRecorder(old.id);
  });
  this.recorders = next;
  this._save();
  next.forEach(function (r) { if (!self.running[r.id]) self._startRecorder(r); });
};

Watcher.prototype.setRules = function (r) {
  var out = Object.assign({}, this.rules);
  Object.keys(DEFAULT_RULES).forEach(function (k) { if (r[k] !== undefined) out[k] = r[k]; });
  out.cooldownSec = Math.max(0, Math.min(3600, parseInt(out.cooldownSec, 10) || 0));
  out.clipSeconds = Math.max(0, Math.min(30, parseInt(out.clipSeconds, 10) || 0));
  if (!Array.isArray(out.cameras)) out.cameras = [];
  out.aiEnabled = !!out.aiEnabled;
  if (out.aiObjects !== 'people') out.aiObjects = 'all';
  out.aiEvery = Math.max(1, Math.min(60, parseInt(out.aiEvery, 10) || 4));
  out.aiMinScore = Math.max(0.3, Math.min(0.9, parseFloat(out.aiMinScore) || 0.55));
  if (['presence', 'ai', 'all'].indexOf(out.types) < 0) out.types = 'presence';
  this.rules = out;
  this._save();
  this._syncSmart();
  return out;
};

// Secrets are kept when the app sends them back masked (it never receives them in full).
Watcher.prototype.setNotify = function (n) {
  var self = this;
  ['telegram', 'whatsapp'].forEach(function (k) {
    if (!n || !n[k]) return;
    var cur = self.notifyCfg[k], inc = n[k];
    Object.keys(DEFAULT_NOTIFY[k]).forEach(function (f) {
      if (inc[f] === undefined) return;
      if (f === 'token' && /^•+/.test(String(inc[f]))) return; // masked: unchanged
      cur[f] = typeof DEFAULT_NOTIFY[k][f] === 'boolean' ? !!inc[f] : String(inc[f]).trim();
    });
  });
  this._save();
  return this.publicNotify();
};

Watcher.prototype.publicNotify = function () {
  function mask(t) { return t ? '••••' + String(t).slice(-4) : ''; }
  var t = this.notifyCfg.telegram, w = this.notifyCfg.whatsapp;
  return {
    telegram: { enabled: t.enabled, token: mask(t.token), chatId: t.chatId },
    whatsapp: { enabled: w.enabled, token: mask(w.token), phoneId: w.phoneId, to: w.to, template: w.template, lang: w.lang }
  };
};

Watcher.prototype.status = function () {
  var self = this;
  return {
    armed: isArmed(this.rules, new Date()),
    rules: this.rules,
    notify: this.publicNotify(),
    ai: this.smart ? { state: this.smart.state, detail: this.smart.detail, stats: this.smart.stats } : { state: 'unavailable', detail: '' },
    recorders: this.recorders.map(function (r) {
      var run = self.running[r.id];
      return { id: r.id, name: r.name, state: run ? run.state : 'stopped', detail: run ? run.detail : '' };
    })
  };
};

Watcher.prototype._stopRecorder = function (id) {
  var run = this.running[id];
  if (!run) return;
  run.stopped = true;
  clearTimeout(run.retry);
  try { if (run.src) run.src.stop(); } catch (e) { /* ignore */ }
  delete this.running[id];
};

Watcher.prototype._setState = function (run, state, detail) {
  run.state = state; run.detail = detail || '';
  this.log('[watch ' + run.rec.name + '] ' + state + (detail ? ': ' + detail : ''));
  this.emit('status', { id: run.rec.id, state: state, detail: run.detail });
};

Watcher.prototype._startRecorder = function (rec) {
  var self = this;
  var run = this.running[rec.id] = { rec: rec, state: 'connecting', detail: '', src: null, stopped: false, failures: 0 };
  function onAlarm(ev) { self._onAlarm(rec, ev); }
  function retryLater(e) {
    if (run.stopped) return;
    run.failures++;
    var wait = Math.min(300000, 15000 * Math.pow(2, Math.min(run.failures - 1, 4)));
    self._setState(run, 'error', (e && e.message ? e.message : String(e)) + ' (retrying in ' + Math.round(wait / 1000) + ' s)');
    run.retry = setTimeout(function () { if (!run.stopped) connect(); }, wait);
  }
  function connect() {
    run.src = null;
    if (rec.cfg.mode === 'p2p') {
      var target = self.opts.targetFor(rec.cfg);
      target.getDvr().then(function (dvr) {
        if (run.stopped) return;
        var src = run.src = new alarms.DvripAlarms(dvr, { trace: function (m) { target.log(m); } });
        src.on('alarm', onAlarm);
        src.on('disconnected', function (e) { if (run.src === src) retryLater(e); });
        return src.start().then(function (r) {
          run.failures = 0;
          if (r.ok) self._setState(run, 'listening', 'InstaOn');
          else self._setState(run, 'limited', 'the recorder did not accept the alarm request over InstaOn: ' + JSON.stringify(r.reply.error || r.reply).slice(0, 120));
        });
      }).catch(function (e) {
        // A rejected password is never retried by P2PTarget, so this cannot lock the account.
        if (/rejected|not identified/.test(e.message)) { self._setState(run, 'error', e.message); return; }
        retryLater(e);
      });
    } else {
      var dev = self.opts.deviceFor(rec.cfg);
      var src = run.src = new alarms.HttpAlarms(dev, { trace: self.log });
      src.on('alarm', onAlarm);
      src.on('subscribed', function () { run.failures = 0; self._setState(run, 'listening', 'local network'); });
      src.on('disconnected', function (e) { self._setState(run, 'reconnecting', e.message); });
      src.on('error', function (e) { self._setState(run, 'error', e.message); });
      src.start();
    }
  }
  connect();
};

Watcher.prototype._camName = function (rec, ch) {
  var c = (rec.channels || []).filter(function (x) { return +x.id === +ch; })[0];
  return c && c.name ? c.name : (ch ? 'CAM ' + ch : 'Recorder');
};

Watcher.prototype._addEvent = function (ev) {
  this.events.unshift(ev);
  if (this.events.length > MAX_EVENTS) this.events.length = MAX_EVENTS;
  this._saveEvents();
  this.emit('event', ev);
};

Watcher.prototype._updateEvent = function (ev) {
  this._saveEvents();
  this.emit('event-update', ev);
};

Watcher.prototype._onAlarm = function (rec, raw, force) {
  if (raw.action === 'Stop') return; // the start of an event is what matters
  var now = new Date();
  var ev = {
    id: now.getTime().toString(36) + crypto.randomBytes(3).toString('hex'),
    at: now.toISOString(),
    recorderId: rec.id, recorder: rec.name,
    channel: raw.channel, camera: this._camName(rec, raw.channel),
    code: raw.code, label: raw.label, presence: !!raw.presence,
    alert: false, clip: false, snapshot: false, sent: [], errors: [], test: !!force
  };
  if (raw.source === 'ai') {
    ev.source = 'ai';
    ev.objects = raw.objects;
    if (raw.image) {
      try { fs.writeFileSync(path.join(this.clipDir, ev.id + '.jpg'), raw.image); ev.snapshot = true; } catch (e) { this.log('snapshot: ' + e.message); }
    }
  }
  var key = rec.id + ':' + raw.channel;
  if (force || ruleMatches(this.rules, rec.id, raw, now)) {
    var last = this.lastAlert[key] || 0;
    if (force || now - last >= this.rules.cooldownSec * 1000) {
      ev.alert = true;
      this.lastAlert[key] = now.getTime();
    } else ev.cooledDown = true;
  }
  this._addEvent(ev);
  if (ev.alert) this._handleAlert(rec, ev);
  else if (ev.snapshot) this._pruneClips();
  return ev;
};

// Test the whole path from the app: a pretend alarm on one camera (default: the first).
Watcher.prototype.test = function (recorderId, channel) {
  var rec = this.recorders.filter(function (r) { return !recorderId || r.id === recorderId; })[0];
  if (!rec) {
    rec = { id: 'test', name: 'Test', cfg: null, channels: [] };
  }
  var ch = channel || (rec.channels[0] && rec.channels[0].id) || 1;
  var raw = alarms.makeEvent('VideoMotion', 'Start', ch - 1, null);
  raw.label = 'Test alert';
  return this._onAlarm(rec, raw, true);
};

// The alert goes out at once (seconds matter); the clip follows when it is saved.
Watcher.prototype._handleAlert = function (rec, ev) {
  var self = this;
  var secs = this.rules.clipSeconds;
  var clipFile = path.join(this.clipDir, ev.id + '.mp4');
  var snapFile = path.join(this.clipDir, ev.id + '.jpg');
  var text = this._text(ev);
  var first = this._send(ev, { text: text });
  var snapP = rec.cfg && !ev.snapshot ? this._snapshot(rec, ev.channel, snapFile).then(function () { ev.snapshot = true; }, function (e) { self.log('snapshot: ' + e.message); }) : Promise.resolve();
  var clipP = rec.cfg && secs > 0 ? this.recordClip(rec, ev.channel, secs, clipFile).then(function (n) { ev.clip = true; ev.clipBytes = n; }, function (e) { ev.errors.push('clip: ' + e.message); }) : Promise.resolve();
  return Promise.all([first, snapP, clipP]).then(function () {
    self._updateEvent(ev);
    self._pruneClips();
    if (!ev.clip && !ev.snapshot) return;
    return self._send(ev, { text: (ev.clip ? '▶ Clip: ' : '') + text, clip: ev.clip ? clipFile : null, snapshot: ev.snapshot ? snapFile : null, clipOnly: true });
  }).then(function () { self._updateEvent(ev); });
};

Watcher.prototype._text = function (ev) {
  var when = localTime(new Date(ev.at), this.rules.tzOffsetMin);
  return (ev.test ? '[TEST] ' : '') + ev.label + ' — ' + ev.camera + (ev.recorder ? ' (' + ev.recorder + ')' : '') + ' at ' + when;
};

// msg: { text, clip, snapshot, clipOnly }. The first call sends the alert; a clipOnly call sends the media.
Watcher.prototype._send = function (ev, msg) {
  var self = this;
  var when = localTime(new Date(ev.at), this.rules.tzOffsetMin);
  var jobs = [];
  var t = this.notifyCfg.telegram, w = this.notifyCfg.whatsapp, base = this.opts.notifyBase || {};
  function ok(ch) { if (ev.sent.indexOf(ch) < 0) ev.sent.push(ch); }
  if (t.enabled) jobs.push(notify.telegram(t, { text: msg.text, clip: msg.clip, snapshot: msg.snapshot }, base.telegram)
    .then(function () { ok(msg.clipOnly ? 'telegram clip' : 'telegram'); }, function (e) { ev.errors.push(e.message); }));
  if (w.enabled && (!msg.clipOnly || msg.clip)) jobs.push(notify.whatsapp(w, { text: msg.text, clip: msg.clip, clipOnly: msg.clipOnly,
    params: [ev.camera + (ev.recorder ? ' (' + ev.recorder + ')' : ''), ev.label, when] }, base.whatsapp)
    .then(function () { ok(msg.clipOnly ? 'whatsapp clip' : 'whatsapp'); }, function (e) { ev.errors.push(e.message); }));
  return Promise.all(jobs).then(function () {
    if (!msg.clipOnly) self._updateEvent(ev);
    if (ev.errors.length) self.log('alert ' + ev.id + ': ' + ev.errors.join('; '));
  });
};

Watcher.prototype._snapshot = function (rec, ch, file) {
  var self = this;
  var devP = rec.cfg.mode === 'p2p' ? self.opts.targetFor(rec.cfg).getDevice() : Promise.resolve(self.opts.deviceFor(rec.cfg));
  return devP.then(function (dev) { return dev.snapshot(ch); }).then(function (r) {
    if (!r.body || r.body.length < 4000) throw new Error('no picture');
    fs.writeFileSync(file, r.body);
  });
};

// Record `seconds` of the camera's sub stream into a fragmented MP4 file. Resolves its size.
Watcher.prototype.recordClip = function (rec, ch, seconds, file) {
  var self = this;
  var openP = rec.cfg.mode === 'p2p'
    ? self.opts.targetFor(rec.cfg).getDevice().then(function (dev) { return dev.openLive(ch, true); })
    : Promise.resolve(new RtspClient({ url: self.opts.deviceFor(rec.cfg).liveUrl(ch, 1), user: rec.cfg.user, pass: rec.cfg.pass, timeout: 15000 }));
  return openP.then(function (client) {
    return new Promise(function (resolve, reject) {
      var parts = [], init = null, done = false, stopAt = null;
      function finish(err) {
        if (done) return; done = true;
        clearTimeout(guard); clearTimeout(startGuard);
        try { client.close(); } catch (e) { /* ignore */ }
        if (err && !parts.length) return reject(err);
        if (!init || !parts.length) return reject(err || new Error('no video'));
        var buf = Buffer.concat([init].concat(parts));
        fs.writeFileSync(file, buf);
        resolve(buf.length);
      }
      var guard = setTimeout(function () { finish(new Error('camera did not send video in time')); }, (seconds + 20) * 1000);
      var startGuard = setTimeout(function () { if (!init) finish(new Error('camera did not start streaming within 15 s')); }, 15000);
      client.on('ready', function (r) {
        clearTimeout(startGuard);
        var mux = new Remuxer(r.kind, r.paramSets);
        mux.on('init', function (i) { if (!init) init = i.data; });
        mux.on('segment', function (seg) {
          if (!init) return;
          parts.push(seg);
          if (!stopAt) { stopAt = Date.now() + seconds * 1000; setTimeout(function () { finish(); }, seconds * 1000); }
          if (Date.now() >= stopAt) finish();
        });
        client.on('au', function (au) { try { mux.push(au); } catch (e) { /* skip */ } });
      });
      client.on('error', function (e) { finish(e); });
      client.on('close', function () { finish(new Error('stream closed')); });
      if (client.start) client.start();
    });
  });
};

Watcher.prototype._pruneClips = function () {
  var self = this;
  try {
    var files = fs.readdirSync(this.clipDir).filter(function (f) { return /\.(mp4|jpg)$/.test(f); })
      .map(function (f) { return { f: f, t: fs.statSync(path.join(self.clipDir, f)).mtime.getTime() }; })
      .sort(function (a, b) { return b.t - a.t; });
    files.slice(MAX_CLIPS * 2).forEach(function (x) { try { fs.unlinkSync(path.join(self.clipDir, x.f)); } catch (e) { /* ignore */ } });
  } catch (e) { /* ignore */ }
};

Watcher.prototype.file = function (id, ext) {
  if (!/^[a-z0-9]+$/.test(String(id))) return null;
  var f = path.join(this.clipDir, id + ext);
  return fs.existsSync(f) ? f : null;
};

Watcher.prototype.clearEvents = function () {
  this.events = [];
  this._saveEvents();
};

// ---- smart detection (lib/ai) ----

Watcher.prototype._initSmart = function () {
  var self = this;
  var Detector;
  try { Detector = require('./ai/detect').Detector; } catch (e) { this.log('smart detection unavailable: ' + e.message); return; }
  var detector = this.opts.detector || new Detector({ dataDir: this.dir, modelDir: this.opts.modelDir, log: this.log });
  this.smart = new smart.SmartWatch({
    detector: detector,
    log: this.log,
    armed: function () { return isArmed(self.rules, new Date()); },
    settings: function () { return { every: self.rules.aiEvery, minScore: self.rules.aiMinScore, objects: self.rules.aiObjects, gap: Math.max(30, self.rules.cooldownSec) }; },
    cameras: function () { return self._smartCameras(); },
    snapshot: function (rec, ch) {
      var devP = rec.cfg.mode === 'p2p' ? self.opts.targetFor(rec.cfg).getDevice() : Promise.resolve(self.opts.deviceFor(rec.cfg));
      return devP.then(function (dev) { return dev.snapshot(ch); }).then(function (r) {
        if (!r.body || r.body.length < 1000) throw new Error('no picture');
        return r.body;
      });
    }
  });
  this.smart.on('state', function (s) {
    self.log('[detect] ' + s.state + (s.detail ? ': ' + s.detail : ''));
    self.emit('status', { id: 'ai', state: s.state, detail: s.detail });
  });
  this.smart.on('found', function (f) {
    var raw = {
      code: f.people ? 'AIPerson' : 'AIVehicle', action: 'Start', channel: f.ch, presence: true, source: 'ai',
      label: smartLabel(f), objects: f.objects.map(function (o) { return { name: o.name, score: o.score, box: o.box }; }),
      image: f.snapshot
    };
    self._onAlarm(f.rec, raw);
  });
};

function smartLabel(f) {
  var parts = [];
  if (f.people) parts.push(f.people === 1 ? 'Person' : f.people + ' people');
  if (f.vehicles) parts.push(f.vehicles === 1 ? (f.people ? 'a vehicle' : 'Vehicle') : f.vehicles + ' vehicles');
  return parts.join(' and ') + ' seen';
}

// Cameras that smart detection looks at: the alert cameras (every camera when none is picked).
Watcher.prototype._smartCameras = function () {
  var pick = this.rules.cameras || [], out = [];
  this.recorders.forEach(function (rec) {
    if (!rec.cfg) return;
    (rec.channels || []).forEach(function (c) {
      if (!pick.length || pick.indexOf(rec.id + ':' + c.id) >= 0) out.push({ rec: rec, ch: +c.id });
    });
  });
  return out;
};

Watcher.prototype._syncSmart = function () {
  if (!this.smart) return;
  if (this.rules.enabled && this.rules.aiEnabled) this.smart.start();
  else this.smart.stop();
};

module.exports = { Watcher: Watcher, isArmed: isArmed, ruleMatches: ruleMatches, localTime: localTime, DEFAULT_RULES: DEFAULT_RULES, smartLabel: smartLabel };
