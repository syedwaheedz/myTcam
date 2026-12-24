'use strict';
// Recorder alarms (motion, intrusion, tripwire, person detected, video loss...) as events.
//
// Two sources, both emitting the same 'alarm' event:
//
//   HttpAlarms   same network (Local IP mode). Dahua HTTP API long poll:
//                GET /cgi-bin/eventManager.cgi?action=attach&codes=[All]&heartbeat=5
//                The recorder keeps the response open and writes one multipart part per event:
//                  Code=VideoMotion;action=Start;index=0[;data={...}]
//
//   DvripAlarms  InstaOn. Uses the logged-in SDK session from lib/p2p/dvrip.js (one login,
//                shared with live view) and asks for alarms with JSON-RPC carried in 0xf6
//                frames: eventManager.attach {codes:["All"]}. Events then arrive as
//                client.notifyEventStream {eventList:[{Code, Action, Index, Data}]}.
//                This path is EXPERIMENTAL: it follows Dahua's JSON-RPC as the web UI uses it,
//                but has not yet been confirmed on a CP Plus recorder over InstaOn. Every frame
//                the DVR sends back is passed to the trace log so a real run shows what happens.
//
// Event shape: { at: Date, code, action: 'Start'|'Stop'|'Pulse', channel: 1-based or 0, label, data }

var http = require('http');
var EventEmitter = require('events').EventEmitter;
var util = require('util');

// Plain-word names for the event codes CP Plus / Dahua recorders send.
var LABELS = {
  VideoMotion: 'Motion',
  SmartMotionHuman: 'Person detected',
  SmartMotionVehicle: 'Vehicle detected',
  CrossLineDetection: 'Line crossed (tripwire)',
  CrossRegionDetection: 'Someone entered the area (intrusion)',
  LeftDetection: 'Object left behind',
  TakenAwayDetection: 'Object taken away',
  WanderDetection: 'Loitering',
  FaceDetection: 'Face detected',
  HumanTrait: 'Person detected',
  VideoLoss: 'Camera signal lost',
  VideoBlind: 'Camera covered (tampering)',
  VideoAbnormalDetection: 'Camera view abnormal',
  SceneChange: 'Camera moved (scene change)',
  AlarmLocal: 'Alarm input triggered',
  StorageFailure: 'Hard disk error',
  StorageNotExist: 'Hard disk missing',
  StorageLowSpace: 'Hard disk almost full',
  NetAbort: 'Network disconnected',
  IPConflict: 'IP address conflict',
  LoginFailure: 'Failed login on the recorder'
};
function label(code) { return LABELS[code] || code; }

// Codes that mean "someone may be there" (used by later steps for after-hours alerts).
var PRESENCE = ['VideoMotion', 'SmartMotionHuman', 'SmartMotionVehicle', 'CrossLineDetection',
  'CrossRegionDetection', 'WanderDetection', 'FaceDetection', 'HumanTrait'];

function makeEvent(code, action, index, data) {
  var idx = parseInt(index, 10);
  return {
    at: new Date(),
    code: code,
    action: action || 'Pulse',
    channel: isNaN(idx) ? 0 : idx + 1,
    label: label(code),
    presence: PRESENCE.indexOf(code) >= 0,
    data: data === undefined ? null : data
  };
}

// "Code=VideoMotion;action=Start;index=0;data={...}" -> event (or null for heartbeats).
function parseEventLine(text) {
  var i = text.indexOf('Code=');
  if (i < 0) return null;
  var line = text.slice(i).replace(/\s+$/, '');
  var m = /^Code=([^;\r\n]+);action=([^;\r\n]+);index=(-?\d+)(?:;data=([\s\S]*))?/.exec(line);
  if (!m) return null;
  var data = null;
  if (m[4]) { try { data = JSON.parse(m[4]); } catch (e) { data = m[4]; } }
  return makeEvent(m[1], m[2], m[3], data);
}

// Incremental multipart reader: feed chunks, get one callback per complete part body.
// Dahua parts look like: "--myboundary\r\nContent-Type: text/plain\r\nContent-Length: 39\r\n\r\nCode=...\r\n"
function PartReader(boundary, onPart) {
  this.marker = Buffer.from('--' + (boundary || 'myboundary'));
  this.buf = Buffer.alloc(0);
  this.onPart = onPart;
}
PartReader.prototype.push = function (chunk) {
  this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : Buffer.from(chunk);
  var SEP = Buffer.from('\r\n\r\n');
  for (;;) {
    var a = this.buf.indexOf(this.marker);
    if (a < 0) { if (this.buf.length > 65536) this.buf = this.buf.slice(-1024); return; }
    if (a > 0) this.buf = this.buf.slice(a);
    var start = this.marker.length;
    var hdrEnd = this.buf.indexOf(SEP, start);
    var next = this.buf.indexOf(this.marker, start);
    if (hdrEnd >= 0 && (next < 0 || hdrEnd < next)) {
      var cl = /Content-Length:\s*(\d+)/i.exec(this.buf.slice(start, hdrEnd).toString('latin1'));
      var bodyStart = hdrEnd + 4;
      if (cl) {
        // Content-Length tells us where the body ends, even before the next boundary arrives.
        var end = bodyStart + parseInt(cl[1], 10);
        if (this.buf.length < end) return;
        var body = this.buf.slice(bodyStart, end).toString('utf8');
        this.buf = this.buf.slice(end);
        this.onPart(body);
        continue;
      }
      if (next < 0) return; // no length: wait for the next boundary
      var b2 = this.buf.slice(bodyStart, next).toString('utf8');
      this.buf = this.buf.slice(next);
      this.onPart(b2);
      continue;
    }
    if (next < 0) { if (this.buf.length > 65536) this.buf = Buffer.alloc(0); return; }
    // A boundary with no headers before the next one: skip it.
    this.buf = this.buf.slice(next);
  }
};

// ---------------- same network: HTTP event stream ----------------
function HttpAlarms(device, opts) {
  EventEmitter.call(this);
  this.device = device;             // a lib/dahua.js Device (host, httpPort, auth)
  this.opts = opts || {};
  this.trace = this.opts.trace || function () {};
  this.stopped = false;
  this.req = null;
  this.backoff = 2000;
}
util.inherits(HttpAlarms, EventEmitter);

HttpAlarms.prototype.path = function () {
  return '/cgi-bin/eventManager.cgi?action=attach&codes=%5BAll%5D&heartbeat=5';
};

HttpAlarms.prototype.start = function () {
  var self = this;
  if (this.stopped) return;
  var dev = this.device, path = this.path();
  var headers = { 'User-Agent': 'myTcam-webOS/1.0' };
  var a = dev.auth.header('GET', path);
  if (a) headers.Authorization = a;
  var req = this.req = http.request({ host: dev.host, port: dev.httpPort, path: path, method: 'GET', headers: headers }, function (res) {
    if (res.statusCode === 401 && res.headers['www-authenticate'] && !self._retried401) {
      res.resume();
      self._retried401 = true;
      dev.auth.setChallenge(res.headers['www-authenticate']);
      self.start();
      return;
    }
    if (res.statusCode === 401) {
      // Never retry a wrong password: repeated failures lock the recorder account.
      res.resume();
      self.stopped = true;
      self.emit('error', new Error('Wrong username or password (HTTP 401) — stopped'));
      return;
    }
    if (res.statusCode !== 200) {
      res.resume();
      self._fail(new Error('Recorder answered HTTP ' + res.statusCode + ' to the event subscription'));
      return;
    }
    self._retried401 = false;
    self.backoff = 2000;
    var m = /boundary=\"?([^\";]+)/i.exec(res.headers['content-type'] || '');
    self.trace('HTTP events: subscribed (' + (res.headers['content-type'] || 'no content type') + ')');
    self.emit('subscribed', { via: 'http' });
    var reader = new PartReader(m ? m[1] : 'myboundary', function (body) {
      var ev = parseEventLine(body);
      if (ev) self.emit('alarm', ev);
      else if (/heartbeat/i.test(body)) self.emit('heartbeat');
      else if (body.trim()) self.trace('HTTP events: other part: ' + body.trim().slice(0, 160));
    });
    res.on('data', function (c) { reader.push(c); });
    res.on('end', function () { self._fail(new Error('event stream ended')); });
    res.on('error', function (e) { self._fail(e); });
  });
  // No byte for 30 s (heartbeat is every 5 s) means the stream is dead.
  req.setTimeout(30000, function () { req.destroy(new Error('no heartbeat from the recorder for 30 s')); });
  req.on('error', function (e) { self._fail(e); });
  req.end();
};

HttpAlarms.prototype._fail = function (e) {
  var self = this;
  if (this.stopped) return;
  this.trace('HTTP events: ' + e.message + ' — reconnecting in ' + (this.backoff / 1000) + ' s');
  this.emit('disconnected', e);
  clearTimeout(this._t);
  this._t = setTimeout(function () { self.start(); }, this.backoff);
  this.backoff = Math.min(this.backoff * 2, 60000);
};

HttpAlarms.prototype.stop = function () {
  this.stopped = true;
  clearTimeout(this._t);
  if (this.req) this.req.destroy();
};

// ---------------- InstaOn: JSON-RPC over the SDK session ----------------
function jsonFrame(sessionId, seq, obj) {
  var body = Buffer.from(JSON.stringify(obj), 'utf8');
  var h = Buffer.alloc(32);
  h[0] = 0xf6;
  h.writeUInt32LE(body.length, 4);
  h.writeUInt32LE(seq >>> 0, 8);
  h.writeUInt32LE(body.length, 16);
  h.writeUInt32LE(sessionId >>> 0, 24);
  return { head: h, body: body };
}

function DvripAlarms(session, opts) {
  EventEmitter.call(this);
  this.session = session;           // a logged-in lib/p2p/dvrip.js Session
  this.opts = opts || {};
  this.trace = this.opts.trace || function () {};
  this.seq = 0;
  this.waiting = {};
  this.subscribed = false;
  var self = this;
  this._onFrame = function (f) { self._frame(f); };
  this._onClose = function () { self.emit('disconnected', new Error('SDK connection closed')); };
  session.on('frame', this._onFrame);
  session.on('close', this._onClose);
}
util.inherits(DvripAlarms, EventEmitter);

DvripAlarms.prototype.call = function (method, params, ms) {
  var self = this, id = ++this.seq;
  var obj = { method: method, params: params || null, id: id, session: this.session.sessionId };
  var fr = jsonFrame(this.session.sessionId, id, obj);
  this.trace('SDK events -> ' + JSON.stringify(obj));
  return new Promise(function (resolve, reject) {
    var t = setTimeout(function () { delete self.waiting[id]; reject(new Error('no answer to ' + method + ' within ' + ((ms || 10000) / 1000) + ' s')); }, ms || 10000);
    self.waiting[id] = function (msg) { clearTimeout(t); resolve(msg); };
    try { self.session.sendRaw(fr.head, fr.body); } catch (e) { clearTimeout(t); delete self.waiting[id]; reject(e); }
  });
};

DvripAlarms.prototype._frame = function (f) {
  var body = f.body || Buffer.alloc(0);
  var txt = body.toString('utf8');
  var brace = txt.indexOf('{');
  if (brace < 0) {
    // Not JSON: keep a short hex sample so a real run shows what this firmware sends.
    this.trace('SDK events: frame 0x' + f.cmd.toString(16) + ', ' + body.length + ' bytes, head ' + f.head.slice(0, 16).toString('hex') +
      (body.length ? ', body ' + body.slice(0, 48).toString('hex') : ''));
    this.emit('rawframe', f);
    return;
  }
  var msg;
  try { msg = JSON.parse(txt.slice(brace).replace(/\u0000+$/, '')); } catch (e) {
    this.trace('SDK events: frame 0x' + f.cmd.toString(16) + ' with unreadable JSON: ' + txt.slice(0, 160));
    return;
  }
  this.trace('SDK events <- ' + JSON.stringify(msg).slice(0, 300));
  if (msg.id && this.waiting[msg.id] && !msg.method) {
    var w = this.waiting[msg.id]; delete this.waiting[msg.id]; w(msg); return;
  }
  if (msg.method === 'client.notifyEventStream') {
    var list = (msg.params && msg.params.eventList) || [];
    var self = this;
    list.forEach(function (e) { self.emit('alarm', makeEvent(e.Code, e.Action, e.Index, e.Data)); });
  }
};

// Ask the recorder to push every event. Resolves {ok, reply}.
DvripAlarms.prototype.start = function () {
  var self = this;
  return this.call('eventManager.attach', { codes: ['All'] }).then(function (r) {
    var ok = r.result === true || (r.params && r.result !== false && !r.error);
    self.subscribed = ok;
    if (ok) self.emit('subscribed', { via: 'sdk' });
    return { ok: ok, reply: r };
  });
};

DvripAlarms.prototype.stop = function () {
  this.session.removeListener('frame', this._onFrame);
  this.session.removeListener('close', this._onClose);
  if (this.subscribed) this.call('eventManager.detach', { codes: ['All'] }, 3000).catch(function () {});
};

module.exports = {
  HttpAlarms: HttpAlarms,
  DvripAlarms: DvripAlarms,
  parseEventLine: parseEventLine,
  PartReader: PartReader,
  jsonFrame: jsonFrame,
  makeEvent: makeEvent,
  label: label,
  PRESENCE: PRESENCE
};
