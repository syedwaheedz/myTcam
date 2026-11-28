'use strict';
// RTSP client (RTP over TCP, interleaved) for Dahua / CP Plus recorders and cameras.
// Emits: 'ready' {kind, paramSets}, 'au' {nalus, ts}, 'error' Error, 'close'.

var net = require('net');
var url = require('url');
var EventEmitter = require('events').EventEmitter;
var util = require('util');
var Auth = require('./digest').Auth;

var UA = 'myTcam-webOS/1.0';

function RtspClient(opts) {
  EventEmitter.call(this);
  this.url = opts.url;            // rtsp://host:port/cam/realmonitor?channel=1&subtype=1 (no credentials)
  this.auth = new Auth(opts.user, opts.pass);
  this.timeout = opts.timeout || 10000;
  this.cseq = 0;
  this.session = null;
  this.pendingReq = null;
  this.buf = Buffer.alloc(0);
  this.closed = false;
  this.kind = null;
  this.payloadType = null;
  this.channel = 0;
  this.nalus = [];
  this.fu = null;
  this.auTs = null;
  this.keepAlive = null;
  this.lastData = Date.now();
}
util.inherits(RtspClient, EventEmitter);

RtspClient.prototype.start = function () {
  var self = this;
  var u = url.parse(this.url);
  this.host = u.hostname;
  this.port = parseInt(u.port || '554', 10);
  this.sock = net.connect({ host: this.host, port: this.port });
  this.sock.setNoDelay(true);
  this.sock.setTimeout(this.timeout);
  this.sock.on('timeout', function () { self._fail(new Error('Connection timed out (' + self.host + ':' + self.port + ')')); });
  this.sock.on('error', function (e) { self._fail(e); });
  this.sock.on('close', function () { self.close(); });
  this.sock.on('data', function (d) { self._onData(d); });
  this.sock.on('connect', function () { self._run(); });
};

RtspClient.prototype._fail = function (err) {
  if (this.closed) return;
  this.emit('error', err);
  this.close();
};

RtspClient.prototype.close = function () {
  if (this.closed) return;
  this.closed = true;
  clearInterval(this.keepAlive);
  try {
    if (this.session && this.sock.writable) this._send('TEARDOWN', this.url, {}, true);
  } catch (e) { /* ignore */ }
  try { this.sock.destroy(); } catch (e2) { /* ignore */ }
  this.emit('close');
};

RtspClient.prototype._send = function (method, uri, headers, noReply) {
  var self = this;
  this.cseq++;
  var lines = [method + ' ' + uri + ' RTSP/1.0', 'CSeq: ' + this.cseq, 'User-Agent: ' + UA];
  if (this.session) lines.push('Session: ' + this.session);
  var a = this.auth.header(method, uri);
  if (a) lines.push('Authorization: ' + a);
  Object.keys(headers || {}).forEach(function (k) { lines.push(k + ': ' + headers[k]); });
  this.sock.write(lines.join('\r\n') + '\r\n\r\n');
  if (noReply) return Promise.resolve(null);
  return new Promise(function (resolve, reject) {
    self.pendingReq = { cseq: self.cseq, resolve: resolve, reject: reject };
  });
};

// send with one automatic retry on 401
RtspClient.prototype._request = function (method, uri, headers) {
  var self = this;
  return this._send(method, uri, headers).then(function (res) {
    if (res.status === 401 && res.headers['www-authenticate']) {
      var hadChallenge = self.auth.hasChallenge();
      self.auth.setChallenge(res.headers['www-authenticate']);
      if (hadChallenge && !/stale\s*=\s*"?true/i.test(String(res.headers['www-authenticate']))) {
        // credentials already sent once and refused
        return self._send(method, uri, headers);
      }
      return self._send(method, uri, headers);
    }
    return res;
  }).then(function (res) {
    if (res.status === 401) throw new Error('Wrong username or password');
    if (res.status >= 300) throw new Error(method + ' failed: ' + res.status + ' ' + res.reason);
    return res;
  });
};

RtspClient.prototype._run = function () {
  var self = this;
  var base = this.url;
  this._request('DESCRIBE', this.url, { Accept: 'application/sdp' }).then(function (res) {
    if (res.headers['content-base']) base = res.headers['content-base'];
    else if (res.headers['content-location']) base = res.headers['content-location'];
    var track = parseSdp(res.body.toString('utf8'));
    if (!track) throw new Error('No H.264/H.265 video track. Set the stream to H.264 or H.265 on the recorder.');
    self.kind = track.kind;
    self.payloadType = track.pt;
    self.paramSets = track.paramSets;
    var ctl = track.control || '';
    var setupUrl;
    if (/^rtsp:\/\//i.test(ctl)) setupUrl = ctl;
    else if (!ctl || ctl === '*') setupUrl = base;
    else setupUrl = base.replace(/\/?$/, '/') + ctl;
    return self._request('SETUP', setupUrl, { Transport: 'RTP/AVP/TCP;unicast;interleaved=0-1' });
  }).then(function (res) {
    if (res.headers.session) {
      var parts = String(res.headers.session).split(';');
      self.session = parts[0].trim();
      var to = /timeout=(\d+)/.exec(res.headers.session);
      self.sessionTimeout = to ? parseInt(to[1], 10) : 60;
    }
    var tr = /interleaved=(\d+)/.exec(res.headers.transport || '');
    self.channel = tr ? parseInt(tr[1], 10) : 0;
    return self._request('PLAY', base, { Range: 'npt=0.000-' });
  }).then(function () {
    self.sock.setTimeout(20000); // no data for 20 s => dead
    var every = Math.max(10, Math.min(30, (self.sessionTimeout || 60) / 2)) * 1000;
    self.keepAlive = setInterval(function () {
      if (self.sock.writable) self._send('GET_PARAMETER', base, {}, true);
    }, every);
    self.emit('ready', { kind: self.kind, paramSets: self.paramSets });
  }).catch(function (e) { self._fail(e); });
};

RtspClient.prototype._onData = function (d) {
  this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
  for (;;) {
    if (this.buf.length < 1) return;
    if (this.buf[0] === 0x24) { // '$' interleaved binary
      if (this.buf.length < 4) return;
      var len = this.buf.readUInt16BE(2);
      if (this.buf.length < 4 + len) return;
      var ch = this.buf[1];
      var pkt = this.buf.slice(4, 4 + len);
      this.buf = this.buf.slice(4 + len);
      if (ch === this.channel) this._onRtp(pkt);
      continue;
    }
    // RTSP text message
    var end = this.buf.indexOf('\r\n\r\n');
    if (end < 0) {
      if (this.buf.length > 65536) this.buf = Buffer.alloc(0); // garbage
      // resync: skip junk up to the next '$' or 'RTSP'
      var r = this.buf.indexOf('RTSP/'), s = this.buf.indexOf(0x24);
      if (r > 0 && (s < 0 || r < s)) this.buf = this.buf.slice(r);
      else if (s > 0 && r !== 0) this.buf = this.buf.slice(s);
      return;
    }
    var head = this.buf.slice(0, end).toString('utf8');
    if (!/^RTSP\//.test(head)) {
      // not a response (e.g. server request or junk) - skip to next marker
      var next = this.buf.indexOf(0x24, 1);
      var nextR = this.buf.indexOf('RTSP/', 1);
      var cut = [next, nextR].filter(function (x) { return x > 0; }).sort(function (a, b) { return a - b; })[0];
      this.buf = cut ? this.buf.slice(cut) : this.buf.slice(end + 4);
      continue;
    }
    var res = parseResponse(head);
    var clen = parseInt(res.headers['content-length'] || '0', 10);
    if (this.buf.length < end + 4 + clen) return;
    res.body = this.buf.slice(end + 4, end + 4 + clen);
    this.buf = this.buf.slice(end + 4 + clen);
    var p = this.pendingReq;
    if (p && String(res.headers.cseq) === String(p.cseq)) {
      this.pendingReq = null;
      p.resolve(res);
    }
  }
};

RtspClient.prototype._onRtp = function (pkt) {
  if (pkt.length < 12) return;
  var cc = pkt[0] & 0x0f;
  var ext = (pkt[0] >> 4) & 1;
  var pad = (pkt[0] >> 5) & 1;
  var marker = pkt[1] >> 7;
  var pt = pkt[1] & 0x7f;
  if (this.payloadType !== null && pt !== this.payloadType) return;
  var ts = pkt.readUInt32BE(4);
  var off = 12 + cc * 4;
  if (ext) {
    if (pkt.length < off + 4) return;
    off += 4 + pkt.readUInt16BE(off + 2) * 4;
  }
  var endp = pkt.length;
  if (pad) endp -= pkt[pkt.length - 1];
  if (off >= endp) return;
  var payload = pkt.slice(off, endp);

  if (this.auTs !== null && ts !== this.auTs) this._emitAu();
  this.auTs = ts;
  if (this.kind === 'H265') this._depay265(payload); else this._depay264(payload);
  if (marker) this._emitAu();
};

RtspClient.prototype._emitAu = function () {
  if (this.nalus.length) this.emit('au', { nalus: this.nalus, ts: this.auTs >>> 0 });
  this.nalus = [];
  this.fu = null;
  this.auTs = null;
};

RtspClient.prototype._depay264 = function (p) {
  var type = p[0] & 0x1f;
  if (type >= 1 && type <= 23) { this.nalus.push(p); return; }
  if (type === 24) { // STAP-A
    var o = 1;
    while (o + 2 <= p.length) {
      var l = p.readUInt16BE(o); o += 2;
      if (o + l > p.length) break;
      this.nalus.push(p.slice(o, o + l)); o += l;
    }
    return;
  }
  if (type === 28) { // FU-A
    if (p.length < 3) return;
    var s = p[1] >> 7, e = (p[1] >> 6) & 1;
    if (s) this.fu = [Buffer.from([(p[0] & 0xe0) | (p[1] & 0x1f)]), p.slice(2)];
    else if (this.fu) this.fu.push(p.slice(2));
    if (e && this.fu) { this.nalus.push(Buffer.concat(this.fu)); this.fu = null; }
  }
};

RtspClient.prototype._depay265 = function (p) {
  if (p.length < 3) return;
  var type = (p[0] >> 1) & 0x3f;
  if (type < 48) { this.nalus.push(p); return; }
  if (type === 48) { // aggregation packet
    var o = 2;
    while (o + 2 <= p.length) {
      var l = p.readUInt16BE(o); o += 2;
      if (o + l > p.length) break;
      this.nalus.push(p.slice(o, o + l)); o += l;
    }
    return;
  }
  if (type === 49) { // fragmentation unit
    var s = p[2] >> 7, e = (p[2] >> 6) & 1, ft = p[2] & 0x3f;
    if (s) this.fu = [Buffer.from([(p[0] & 0x81) | (ft << 1), p[1]]), p.slice(3)];
    else if (this.fu) this.fu.push(p.slice(3));
    if (e && this.fu) { this.nalus.push(Buffer.concat(this.fu)); this.fu = null; }
  }
};

function parseResponse(head) {
  var lines = head.split('\r\n');
  var m = /^RTSP\/\d\.\d\s+(\d+)\s*(.*)$/.exec(lines[0]) || [];
  var headers = {};
  for (var i = 1; i < lines.length; i++) {
    var idx = lines[i].indexOf(':');
    if (idx < 0) continue;
    var k = lines[i].slice(0, idx).trim().toLowerCase();
    var v = lines[i].slice(idx + 1).trim();
    if (headers[k] !== undefined) headers[k] = [].concat(headers[k], v);
    else headers[k] = v;
  }
  return { status: parseInt(m[1] || '0', 10), reason: m[2] || '', headers: headers };
}

function parseSdp(sdp) {
  var media = [];
  var cur = null;
  sdp.split(/\r?\n/).forEach(function (line) {
    if (/^m=/.test(line)) {
      var f = line.slice(2).split(' ');
      cur = { type: f[0], pts: f.slice(3), attrs: [] };
      media.push(cur);
    } else if (cur && /^a=/.test(line)) cur.attrs.push(line.slice(2));
  });
  for (var i = 0; i < media.length; i++) {
    var m = media[i];
    if (m.type !== 'video') continue;
    var kind = null, pt = null, fmtp = '', control = null;
    m.attrs.forEach(function (a) {
      var rm = /^rtpmap:(\d+)\s+([\w-]+)\//i.exec(a);
      if (rm) {
        var enc = rm[2].toUpperCase();
        if (enc === 'H264' && !kind) { kind = 'H264'; pt = parseInt(rm[1], 10); }
        if ((enc === 'H265' || enc === 'HEVC') && !kind) { kind = 'H265'; pt = parseInt(rm[1], 10); }
      }
      if (/^fmtp:/i.test(a)) fmtp += ';' + a.replace(/^fmtp:\d+\s*/i, '');
      if (/^control:/i.test(a)) control = a.slice(8).trim();
    });
    if (!kind) continue;
    var params = {};
    fmtp.split(';').forEach(function (kv) {
      var idx = kv.indexOf('=');
      if (idx > 0) params[kv.slice(0, idx).trim().toLowerCase()] = kv.slice(idx + 1).trim();
    });
    var sets = [];
    function addB64(list) {
      if (!list) return;
      list.split(',').forEach(function (b) { if (b) sets.push(Buffer.from(b, 'base64')); });
    }
    if (kind === 'H264') addB64(params['sprop-parameter-sets']);
    else { addB64(params['sprop-vps']); addB64(params['sprop-sps']); addB64(params['sprop-pps']); }
    return { kind: kind, pt: pt, control: control, paramSets: sets };
  }
  return null;
}

module.exports = { RtspClient: RtspClient, parseSdp: parseSdp };
