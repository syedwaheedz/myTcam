'use strict';
// Dahua binary SDK protocol, as gCMOB uses it over InstaOn (DVR port 25001 on this recorder).
// Mapped from a capture of gCMOB live view against the user's own DVR.
//
// Every message: 32-byte header + payload. Byte 0 = command, bytes 4..7 = payload length (LE).
//   a0 / b0  login request / reply      (reply: byte 8 = result, 0 = OK; bytes 16..19 = session id)
//   f4       text command "Key:Value\r\n..." (Method, ParameterName, TransactionID ...)
//   a8 / b8  channel names ("CAM 1&&CAM 2&&...")
//   a1 / b1  keepalive
//   bc       media: a byte stream of DHAV frames (fd = video key, fc/fb = video, f0 = audio)
//
// Live view (one main connection + one sub-connection per stream):
//   main: login -> AddObject ControlConnection.Passive -> reply ConnectionID
//   sub : AckSubChannel SessionID + ConnectionID -> FaultCode:OK
//   main: Monitor.General channel:N state:1 stream:0|1 ConnectionID -> media on sub (bc frames)

var crypto = require('crypto');
var EventEmitter = require('events').EventEmitter;
var util = require('util');

// ---------- framing ----------
function header(cmd, len, tail) {
  var h = Buffer.alloc(32);
  h[0] = cmd;
  h.writeUInt32LE(len >>> 0, 4);
  if (tail) tail.copy(h, 24);
  return h;
}
var LOGIN1 = Buffer.from('a0050060', 'hex');
// Header byte 24 must be 0x04 for this recorder family: a live iCMOB/DMSS capture against
// the real DVR sends 04020901/04020908 and the device answers; an older gCMOB capture used
// 0x05, which this firmware ignores (it accepts the TCP connection but never returns the
// Realm/Random challenge). Byte 27 is the login stage: 01 = challenge request, 08 = answer.
var LOGIN_TAIL1 = Buffer.from('04020901' + '0001a1aa', 'hex');
var LOGIN_TAIL2 = Buffer.from('04020908' + '0000a1aa', 'hex');
function loginHeader(len, tail) { var h = header(0xa0, len, tail); LOGIN1.copy(h, 0); h.writeUInt32LE(len >>> 0, 4); return h; }

function Conn(sock, trace) {
  EventEmitter.call(this);
  this.sock = sock; this.trace = trace || function () {};
  this.buf = Buffer.alloc(0); this.closed = false;
  var self = this;
  sock.on('data', function (d) { self._data(d); });
  sock.on('error', function (e) { self.emit('error', e); });
  sock.on('close', function () { self.closed = true; self.emit('close'); });
}
util.inherits(Conn, EventEmitter);
Conn.prototype._data = function (d) {
  this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
  while (this.buf.length >= 32) {
    var len = this.buf.readUInt32LE(4);
    if (len > 16 * 1024 * 1024) { this.emit('error', new Error('DVR protocol desync')); this.sock.destroy(); return; }
    if (this.buf.length < 32 + len) break;
    var f = { cmd: this.buf[0], head: this.buf.slice(0, 32), body: this.buf.slice(32, 32 + len) };
    this.buf = this.buf.slice(32 + len);
    this.emit('frame', f);
  }
};
Conn.prototype.send = function (head, body) {
  if (this.closed) return;
  this.sock.write(body && body.length ? Buffer.concat([head, body]) : head);
};
Conn.prototype.close = function () { try { this.sock.destroy(); } catch (e) { /* ignore */ } };

function parseText(buf) {
  var o = {};
  buf.toString('latin1').split('\r\n').forEach(function (l) { var i = l.indexOf(':'); if (i > 0) o[l.slice(0, i)] = l.slice(i + 1); });
  return o;
}
function textCmd(fields) {
  var s = Object.keys(fields).map(function (k) { return k + ':' + fields[k]; }).join('\r\n') + '\r\n\r\n';
  var b = Buffer.from(s, 'latin1');
  return { head: header(0xf4, b.length), body: b };
}

// ---------- login hash: picked offline from samples, never by trial against the DVR ----------
function H(alg, s, lower) { var h = crypto.createHash(alg).update(s, 'latin1').digest('hex'); return lower ? h : h.toUpperCase(); }
function gen1(pass) { // Dahua's legacy 8-character password hash
  var m = crypto.createHash('md5').update(pass, 'latin1').digest(), out = '';
  for (var i = 0; i < 8; i++) {
    var n = (m[2 * i] + m[2 * i + 1]) % 62;
    out += String.fromCharCode(n < 10 ? 48 + n : n < 36 ? 55 + n : 61 + n);
  }
  return out;
}
// Inner values X derived from the password (and realm), outer forms mixing in Random.
function inners(u, p, realm) {
  var g = gen1(p);
  var forms = { 'u:realm:p': u + ':' + realm + ':' + p, 'p': p, 'u:p': u + ':' + p, 'realm:p': realm + ':' + p,
    'u:realm:gen1': u + ':' + realm + ':' + g, 'gen1': g, 'u:gen1': u + ':' + g };
  var out = { 'gen1': g, 'plain': p };
  Object.keys(forms).forEach(function (k) {
    out['MD5(' + k + ')'] = H('md5', forms[k]); out['md5(' + k + ')'] = H('md5', forms[k], true);
    out['SHA256(' + k + ')'] = H('sha256', forms[k]); out['sha256(' + k + ')'] = H('sha256', forms[k], true);
  });
  return out;
}
var OUTER = {
  'u:rnd:X': function (u, r, x) { return u + ':' + r + ':' + x; },
  'rnd:X': function (u, r, x) { return r + ':' + x; },
  'X:rnd': function (u, r, x) { return x + ':' + r; },
  'u:X:rnd': function (u, r, x) { return u + ':' + x + ':' + r; },
  'Xrnd': function (u, r, x) { return x + r; },
  'rnd:u:X': function (u, r, x) { return r + ':' + u + ':' + x; },
  'rndX': function (u, r, x) { return r + x; }
};
function HM(alg, key, msg) { return crypto.createHmac(alg, key).update(msg, 'latin1').digest('hex').toUpperCase(); }
function candidates(u, p, realm, rnd) {
  var xs = inners(u, p, realm), c32 = {}, c64 = {};
  Object.keys(xs).forEach(function (xk) {
    Object.keys(OUTER).forEach(function (ok) {
      var s = OUTER[ok](u, rnd, xs[xk]), tag = ok.replace('X', xk);
      c32['MD5[' + tag + ']'] = H('md5', s);
      c64['SHA256[' + tag + ']'] = H('sha256', s);
    });
    // keyed variants: HMAC(key = password-derived value, msg = random forms) and the reverse
    [['rnd', rnd], ['u:rnd', u + ':' + rnd], ['u:rnd:realm', u + ':' + rnd + ':' + realm], ['rnd:realm', rnd + ':' + realm]].forEach(function (m) {
      c64['HMAC-SHA256[key=' + xk + ',msg=' + m[0] + ']'] = HM('sha256', xs[xk], m[1]);
      c64['HMAC-SHA256[key=' + m[0] + ',msg=' + xk + ']'] = HM('sha256', m[1], xs[xk]);
      c32['HMAC-MD5[key=' + xk + ',msg=' + m[0] + ']'] = HM('md5', xs[xk], m[1]);
      c32['HMAC-MD5[key=' + m[0] + ',msg=' + xk + ']'] = HM('md5', m[1], xs[xk]);
    });
  });
  return { c32: c32, c64: c64 };
}
// The InstaOn login hash for CP Plus / Dahua recorders, recovered from gCMOB/iCMOB captures:
//   first 32 chars = MD5(user:random:MD5(user:realm:password))
//   last  32 chars = MD5(user:random:gen1(password))
// Nothing device-specific is needed — the realm and random come from the DVR's challenge at
// login time — so no captured sample file (which would be tied to one recorder) is required.
function instaonHash(u, p, realm, rnd) {
  return H('md5', u + ':' + rnd + ':' + H('md5', u + ':' + realm + ':' + p)) + H('md5', u + ':' + rnd + ':' + gen1(p));
}
// Returns {fn, name}. Uses the known formula by default; if capture samples are supplied (for an
// unusual firmware) it confirms the formula against them, else searches for the matching one.
function pickHash(user, pass, samples) {
  if (!samples || !samples.length ||
      samples.every(function (s) { return s.user === user && instaonHash(user, pass, s.realm, s.random) === s.hash; })) {
    return { fn: instaonHash, name: 'InstaOn MD5(u:rnd:MD5(u:realm:p))+MD5(u:rnd:gen1)' };
  }
  var whole = null, first = null, second = null, i;
  for (i = 0; i < samples.length; i++) {
    var s = samples[i];
    if (s.user !== user) return { fn: null, report: 'samples are for user "' + s.user + '", not "' + user + '"' };
    var c = candidates(user, pass, s.realm, s.random), h = s.hash;
    var w = Object.keys(c.c64).filter(function (k) { return c.c64[k] === h; });
    var f = Object.keys(c.c32).filter(function (k) { return c.c32[k] === h.slice(0, 32); });
    var g = Object.keys(c.c32).filter(function (k) { return c.c32[k] === h.slice(32); });
    whole = whole === null ? w : whole.filter(function (k) { return w.indexOf(k) >= 0; });
    first = first === null ? f : first.filter(function (k) { return f.indexOf(k) >= 0; });
    second = second === null ? g : second.filter(function (k) { return g.indexOf(k) >= 0; });
  }
  function build(names) {
    return function (u, p, realm, rnd) {
      var c = candidates(u, p, realm, rnd);
      return names.map(function (n) { return c.c64[n] || c.c32[n]; }).join('');
    };
  }
  if (whole.length) return { fn: build([whole[0]]), name: whole[0] };
  if (first.length && second.length) return { fn: build([first[0], second[0]]), name: first[0] + ' + ' + second[0] };
  return { fn: null, report: 'no formula matched (first half: ' + (first.length ? first[0] : 'none') + ', second half: ' + (second.length ? second[0] : 'none') + '). Check the password; if it is right, send this line.' };
}

// ---------- main session ----------
function Session(openSocket, opts) {
  EventEmitter.call(this);
  this.openSocket = openSocket;   // () => Promise<net.Socket> through the tunnel to the SDK port
  this.user = opts.user; this.pass = opts.pass; this.samples = opts.samples;
  this.trace = opts.trace || function () {};
  this.tid = 100; this.waiting = {}; this.sessionId = 0; this.names = null; this.closed = false;
}
util.inherits(Session, EventEmitter);

Session.prototype.login = function () {
  var self = this;
  var pick = pickHash(this.user, this.pass, this.samples);
  if (!pick.fn) return Promise.reject(new Error('Login method not identified — ' + pick.report));
  self.trace('DVRIP: login formula identified offline: ' + pick.name);
  return this.openSocket().then(function (sock) {
    var c = self.conn = new Conn(sock, self.trace);
    return new Promise(function (resolve, reject) {
      var stage = 1;
      var t = setTimeout(function () { reject(new Error('DVR did not answer the login on the SDK port')); }, 15000);
      c.on('error', function (e) { clearTimeout(t); reject(e); });
      c.on('close', function () { clearTimeout(t); if (stage < 3) reject(new Error('DVR closed the connection during login')); self.closed = true; self.emit('close'); });
      c.on('frame', function (f) {
        if (f.cmd === 0xb0 && stage === 1) {
          var txt = f.body.toString('latin1');
          var realm = (/Realm:([^\r\n]+)/.exec(txt) || [])[1], rnd = (/Random:([^\r\n]+)/.exec(txt) || [])[1];
          if (!realm || !rnd) { clearTimeout(t); reject(new Error('unexpected login challenge')); return; }
          self.trace('DVRIP: challenge received (' + realm + ')');
          stage = 2;
          var body = Buffer.from(self.user + '&&' + pick.fn(self.user, self.pass, realm, rnd), 'latin1');
          c.send(loginHeader(body.length, LOGIN_TAIL2), body);
          return;
        }
        if (f.cmd === 0xb0 && stage === 2) {
          clearTimeout(t);
          if (f.head[8] !== 0) { reject(new Error('DVR rejected the login (code ' + f.head[8] + '/' + f.head[9] + ') — check username/password')); return; }
          stage = 3;
          self.sessionId = f.head.readUInt32LE(16);
          self.trace('DVRIP: LOGIN OK, session ' + self.sessionId);
          self._ka = setInterval(function () { c.send(header(0xa1, 0)); }, 10000);
          if (self._ka.unref) self._ka.unref();
          resolve(self.sessionId);
          return;
        }
        if (f.cmd === 0xf4) {
          var o = parseText(f.body), w = self.waiting[o.TransactionID];
          if (w) { delete self.waiting[o.TransactionID]; w(o); }
          return;
        }
        if (f.cmd === 0xb8 && self._names) { var n = self._names; self._names = null; n(f.body.toString('utf8').split('&&')); return; }
        // Anything else the DVR sends on the main connection (alarm pushes, JSON replies...)
        // goes to listeners such as lib/alarms.js.
        if (stage === 3 && f.cmd !== 0xb1) self.emit('frame', f);
      });
      c.send(loginHeader(0, LOGIN_TAIL1));
    });
  });
};

Session.prototype.request = function (fields, ms) {
  var self = this, tid = String(++this.tid);
  var cmd = textCmd(Object.assign({ TransactionID: tid }, fields));
  return new Promise(function (resolve, reject) {
    var t = setTimeout(function () { delete self.waiting[tid]; reject(new Error('DVR did not answer ' + fields.ParameterName)); }, ms || 10000);
    self.waiting[tid] = function (o) { clearTimeout(t); resolve(o); };
    self.conn.send(cmd.head, cmd.body);
  });
};

// Send a ready-made frame on the main connection (used by lib/alarms.js).
Session.prototype.sendRaw = function (head, body) {
  if (!this.conn || this.closed) throw new Error('not logged in to the DVR');
  this.conn.send(head, body);
};

Session.prototype.channelNames = function () {
  var self = this;
  return new Promise(function (resolve) {
    var t = setTimeout(function () { self._names = null; resolve(null); }, 6000);
    self._names = function (n) { clearTimeout(t); resolve(n); };
    var h = header(0xa8, 0); h[8] = 1;
    self.conn.send(h);
  });
};

// Open one live stream. Returns an emitter: 'ready' {kind, paramSets}, 'au' {nalus, ts}, 'error', 'close'.
Session.prototype.openLive = function (channel, sub) {
  var self = this, st = new EventEmitter();
  var subConn = null, connId = null, closed = false;
  st.close = function () {
    if (closed) return; closed = true;
    if (connId && !self.closed) self.request({ Method: 'GetParameterNames', ParameterName: 'Dahua.Device.Network.Monitor.General', channel: channel - 1, state: 0, ConnectionID: connId, stream: sub ? 1 : 0, specifictype: 0 }, 5000).catch(function () {});
    if (subConn) subConn.close();
    st.emit('close');
  };
  self.request({ Method: 'AddObject', ParameterName: 'Dahua.Device.Network.ControlConnection.Passive', ConnectProtocol: 0 }).then(function (r) {
    if (r.FaultCode !== 'OK' || !r.ConnectionID) throw new Error('DVR refused a stream connection (' + (r.FaultCode || '?') + ')');
    connId = r.ConnectionID;
    return self.openSocket();
  }).then(function (sock) {
    if (closed) { sock.destroy(); return; }
    subConn = new Conn(sock, self.trace);
    var dhav = new DhavParser(st, self.trace);
    var acked = false;
    var ka = setInterval(function () { subConn.send(header(0xa1, 0)); }, 10000);
    subConn.on('close', function () { clearInterval(ka); if (!closed) { closed = true; st.emit('close'); } });
    subConn.on('error', function (e) { st.emit('error', e); });
    return new Promise(function (resolve, reject) {
      var t = setTimeout(function () { reject(new Error('DVR did not accept the stream connection')); }, 10000);
      subConn.on('frame', function (f) {
        if (f.cmd === 0xbc) { dhav.push(f.body); return; }
        if (f.cmd === 0xf4 && !acked) {
          var o = parseText(f.body);
          clearTimeout(t);
          if (o.FaultCode !== 'OK') { reject(new Error('stream connection refused (' + o.FaultCode + ')')); return; }
          acked = true; resolve();
        }
      });
      var ack = textCmd({ TransactionID: 0, Method: 'GetParameterNames', ParameterName: 'Dahua.Device.Network.ControlConnection.AckSubChannel', SessionID: self.sessionId, ConnectionID: connId, Encrypt: 0 });
      subConn.send(ack.head, ack.body);
    });
  }).then(function () {
    if (closed) return;
    return self.request({ Method: 'GetParameterNames', ParameterName: 'Dahua.Device.Network.Monitor.General', channel: channel - 1, state: 1, ConnectionID: connId, stream: sub ? 1 : 0, specifictype: 0 }).then(function (r) {
      if (r.FaultCode !== 'OK') throw new Error('DVR refused camera ' + channel + ' (' + r.FaultCode + ')');
      self.trace('DVRIP: camera ' + channel + (sub ? ' (sub)' : ' (main)') + ' streaming on connection ' + connId);
    });
  }).catch(function (e) { st.emit('error', e); st.close(); });
  return st;
};

Session.prototype.close = function () {
  this.closed = true;
  if (this._ka) clearInterval(this._ka);
  if (this.conn) this.conn.close();
};

// ---------- DHAV -> access units ----------
function DhavParser(out, trace) {
  this.out = out; this.trace = trace; this.buf = Buffer.alloc(0);
  this.kind = null; this.ready = false; this.lastMs = null; this.total = 0;
}
function splitAnnexB(b) {
  var nalus = [], i = 0, start = -1;
  while (i + 3 <= b.length) {
    if (b[i] === 0 && b[i + 1] === 0 && (b[i + 2] === 1 || (b[i + 2] === 0 && i + 3 < b.length && b[i + 3] === 1))) {
      var sc = b[i + 2] === 1 ? 3 : 4;
      if (start >= 0) nalus.push(b.slice(start, i));
      start = i + sc; i += sc; continue;
    }
    i++;
  }
  if (start >= 0 && start < b.length) nalus.push(b.slice(start));
  return nalus.filter(function (n) { return n.length; });
}
DhavParser.prototype.push = function (d) {
  this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
  while (this.buf.length >= 24) {
    if (this.buf.toString('latin1', 0, 4) !== 'DHAV') {
      var j = this.buf.indexOf('DHAV', 1, 'latin1');
      if (j < 0) { this.buf = this.buf.slice(this.buf.length - 3); return; }
      this.buf = this.buf.slice(j); continue;
    }
    var flen = this.buf.readUInt32LE(12);
    if (flen < 32 || flen > 8 * 1024 * 1024) { this.buf = this.buf.slice(4); continue; }
    if (this.buf.length < flen) return;
    var fr = this.buf.slice(0, flen);
    this.buf = this.buf.slice(flen);
    this._frame(fr);
  }
};
DhavParser.prototype._frame = function (fr) {
  var type = fr[4];
  if (type === 0xf0) { this._audioFrame(fr); return; } // audio
  if (type !== 0xfd && type !== 0xfc && type !== 0xfb) return; // video only
  var ext = fr[22];
  var payload = fr.slice(24 + ext, fr.length - 8);
  var nalus = splitAnnexB(payload);
  if (!nalus.length) return;
  if (!this.kind) {
    for (var i = 0; i < nalus.length; i++) {
      var h5 = (nalus[i][0] >> 1) & 0x3f, h4 = nalus[i][0] & 0x1f;
      if (h5 === 32) { this.kind = 'H265'; break; }
      if (h4 === 7) { this.kind = 'H264'; break; }
    }
    if (!this.kind) return; // wait for a keyframe with parameter sets
  }
  var ms = fr.readUInt16LE(20);
  if (this.lastMs !== null) this.total += ((ms - this.lastMs + 65536) % 65536);
  this.lastMs = ms;
  if (!this.ready) {
    var kind = this.kind;
    var params = nalus.filter(function (n) { var t = kind === 'H265' ? (n[0] >> 1) & 0x3f : n[0] & 0x1f; return kind === 'H265' ? (t >= 32 && t <= 34) : (t === 7 || t === 8); });
    this.ready = true;
    this.trace('DVRIP: first video frame — ' + kind);
    this.out.emit('ready', { kind: kind, paramSets: params });
  }
  this.out.emit('au', { nalus: nalus, ts: (this.total * 90) >>> 0 });
};
// Audio: DHAV type 0xf0 carries G.711 (8 kHz mono). The ext header's third byte is the
// sound format; this recorder sends 0x0e = a-law. u-law variants are passed through too.
DhavParser.prototype._audioFrame = function (fr) {
  var ext = fr[22];
  var payload = fr.slice(24 + ext, fr.length - 8);
  if (!payload.length) return;
  var fmt = ext >= 3 ? fr[26] : 0x0e;
  var codec = (fmt === 0x07 || fmt === 0x06) ? 'ulaw' : 'alaw';
  if (!this.audioReady) {
    this.audioReady = true;
    this.trace('DVRIP: first audio frame — G.711 ' + codec);
    this.out.emit('audioReady', { codec: codec, rate: 8000, channels: 1 });
  }
  this.out.emit('audio', { data: payload, codec: codec });
};

module.exports = { Session: Session, pickHash: pickHash, gen1: gen1, DhavParser: DhavParser, header: header, textCmd: textCmd, parseText: parseText, loginHeader: loginHeader, LOGIN_TAIL1: LOGIN_TAIL1, LOGIN_TAIL2: LOGIN_TAIL2 };
