'use strict';
// PTCP ("phony TCP"): Dahua's TCP-over-UDP tunnel used by InstaOn / easy4ip P2P.
// Protocol layout from the community reverse engineering in khoanguyen-3fc/dh-p2p (MIT).
// This version adds what the proof of concept leaves out: in-order delivery,
// duplicate filtering, retransmission of our own packets, several connections
// (realms) at once, and local TCP port forwarding.
//
// Header (24 bytes, big endian): "PTCP" | sent | recv | pid | lmid | rmid
//   sent = bytes of body this side has sent before this packet
//   recv = bytes of body this side has received so far (acts as the ack)
// Body types: 0x00 sync, 0x10 data, 0x11 bind, 0x12 status (CONN/DISC), 0x13 heartbeat,
//             0x17/0x19/0x1a/0x1b handshake commands.

var net = require('net');
var EventEmitter = require('events').EventEmitter;
var util = require('util');
var crypto = require('crypto');

var SYNC = Buffer.from([0x00, 0x03, 0x01, 0x00]);
var MAX_CHUNK = 1100;        // payload bytes per UDP packet (stays under typical MTU)
var WINDOW = 48 * 1024;      // max un-acked bytes we send
var HEARTBEAT_MS = 5000;
var DEAD_MS = 30000;

function u32(n) { var b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0, 0); return b; }
function diff(a, b) { return (a - b) | 0; } // signed 32-bit distance a - b

function parse(msg) {
  if (msg.length < 24 || msg.toString('latin1', 0, 4) !== 'PTCP') return null;
  return {
    sent: msg.readUInt32BE(4), recv: msg.readUInt32BE(8), pid: msg.readUInt32BE(12),
    lmid: msg.readUInt32BE(16), rmid: msg.readUInt32BE(20), body: msg.slice(24)
  };
}

function command(type, payload) {
  var head = Buffer.alloc(12);
  head[0] = type;
  return payload ? Buffer.concat([head, payload]) : head;
}

// sock: dgram socket (already bound), peer: { address, port }
function Session(sock, peer, opts) {
  EventEmitter.call(this);
  opts = opts || {};
  this.sock = sock;
  this.peer = peer;
  this.log = opts.log || function () {};
  this.trace = opts.trace || function () {};
  this.bytesOut = 0; this.bytesIn = 0;
  this.sent = 0; this.recv = 0; this.count = 0; this.id = 0; this.rmid = 0;
  this.unacked = [];   // { sent, len, buf, at, rto, tries }
  this.queue = [];     // bodies waiting for window space
  this.inflight = 0;
  this.ooo = {};       // out-of-order packets keyed by sent
  this.oooCount = 0;
  this.realms = {};
  this.started = false;
  this.closed = false;
  this.lastRx = Date.now();
  this.firstData = true;
  var self = this;
  this._onMsg = function (msg, rinfo) { self._onMessage(msg, rinfo); };
  sock.on('message', this._onMsg);
  this.timer = setInterval(function () { self._tick(); }, 100);
  if (this.timer.unref) this.timer.unref();
}
util.inherits(Session, EventEmitter);

Session.prototype._raw = function (buf) {
  if (this.closed) return;
  try { this.sock.send(buf, 0, buf.length, this.peer.port, this.peer.address); } catch (e) { /* socket closed */ }
};

Session.prototype._packet = function (body) {
  var isSync = body.length === 4 && body.equals(SYNC);
  var pid = isSync ? 0x0002ffff : (0x0000ffff - this.count) >>> 0;
  var head = Buffer.concat([Buffer.from('PTCP'), u32(this.sent), u32(this.recv), u32(pid), u32(this.id), u32(this.rmid)]);
  var start = this.sent;
  this.sent = (this.sent + body.length) >>> 0;
  this.id = (this.id + 1) >>> 0;
  if (body.length && !isSync) this.count++;
  return { buf: Buffer.concat([head, body]), sent: start, len: body.length };
};

// Send a body reliably (empty bodies = pure acks are never retransmitted)
Session.prototype.send = function (body) {
  body = body || Buffer.alloc(0);
  if (!body.length) { this._raw(this._packet(body).buf); return; }
  if (this.inflight + body.length > WINDOW && this.unacked.length) { this.queue.push(body); return; }
  var p = this._packet(body);
  p.at = Date.now(); p.rto = 400; p.tries = 0;
  this.unacked.push(p);
  this.inflight += p.len;
  this._raw(p.buf);
};

Session.prototype.ack = function () { this.send(null); };

Session.prototype._onMessage = function (msg, rinfo) {
  var p = parse(msg);
  if (!p) { this.emit('raw', msg, rinfo); return; }
  if (rinfo.address !== this.peer.address || rinfo.port !== this.peer.port) {
    if (!this.allowAnyPeer) return;
  }
  this.lastRx = Date.now();
  // the peer's recv counter acknowledges our data
  var acked = p.recv;
  while (this.unacked.length && diff(acked, this.unacked[0].sent + this.unacked[0].len) >= 0) {
    this.inflight -= this.unacked.shift().len;
  }
  while (this.queue.length && this.inflight + this.queue[0].length <= WINDOW) this.send(this.queue.shift());

  this.emit('packet', p);
  if (!p.body.length) return;

  if (this.firstData) {
    // be tolerant if the peer's counters don't start where we expect
    this.firstData = false;
    if (p.sent !== this.recv) { this.log('ptcp: rebase recv ' + this.recv + ' -> ' + p.sent); this.recv = p.sent; }
  }
  var d = diff(p.sent, this.recv);
  if (d < 0) { this.ack(); return; }            // duplicate: re-ack
  if (d > 0) {                                  // gap: hold until the missing data is retransmitted
    if (!this.ooo[p.sent] && this.oooCount < 512) { this.ooo[p.sent] = p; this.oooCount++; }
    this.ack();
    return;
  }
  this._accept(p);
  var next;
  while ((next = this.ooo[this.recv])) {
    delete this.ooo[this.recv];
    this.oooCount--;
    this._accept(next);
  }
  this.ack();
};

Session.prototype._accept = function (p) {
  this.recv = (this.recv + p.body.length) >>> 0;
  this.rmid = p.lmid;
  this._deliver(p.body);
};

Session.prototype._deliver = function (body) {
  var type = body[0];
  if (this.trace && body.length && type !== 0x13) {
    if (type === 0x10 && body.length >= 12) {
      var prealm = body.readUInt32BE(4);
      this.trace('<- PAYLOAD realm ' + prealm.toString(16) + ' len ' + (body.readUInt32BE(0) & 0xffff) + (this.realms[prealm] ? ' (known)' : ' (UNKNOWN realm - dropped!)'));
    } else if (type === 0x12 && body.length >= 12) {
      var srealm = body.readUInt32BE(4);
      this.trace('<- status realm ' + srealm.toString(16) + ' "' + body.slice(12).toString('latin1') + '"' + (this.realms[srealm] ? '' : ' (unknown realm)'));
    } else {
      this.trace('<- body 0x' + type.toString(16) + ' len ' + body.length);
    }
  }
  if (body.length === 4 && body.equals(SYNC)) { this.emit('sync'); return; }
  if (type === 0x10 && body.length >= 12) {
    var len = body.readUInt32BE(0) & 0xffff;
    var realm = body.readUInt32BE(4);
    var data = body.slice(12, 12 + len);
    var r = this.realms[realm];
    if (r) r._data(data);
    return;
  }
  if (type === 0x12 && body.length >= 12) {
    var rid = body.readUInt32BE(4);
    var status = body.slice(12).toString('latin1');
    var rr = this.realms[rid];
    if (rr) rr._status(status);
    return;
  }
  if (type === 0x12 && body.length >= 12) {} // handled above
  if (type === 0x13) { this.trace && this.trace('heartbeat <-'); return; } // heartbeat (already acked)
  this.emit('command', body);
};

Session.prototype._tick = function () {
  var now = Date.now();
  if (this.trace && (!this._lastStat || now - this._lastStat > 3000)) {
    this._lastStat = now;
    if (this.unacked.length || this.inflight) this.trace('ptcp sent=' + this.sent + ' recv=' + this.recv + ' inflight=' + this.inflight + ' unacked=' + this.unacked.length);
  }
  for (var i = 0; i < this.unacked.length; i++) {
    var u = this.unacked[i];
    if (now - u.at >= u.rto) {
      u.tries++;
      if (u.tries > 25) { this._fail(new Error('P2P link lost (no acknowledgement)')); return; }
      u.at = now;
      u.rto = Math.min(u.rto * 2, 3000);
      this._raw(u.buf);
    }
  }
  if (this.started) {
    if (!this.lastHb || now - this.lastHb >= HEARTBEAT_MS) { this.lastHb = now; this.send(command(0x13)); }
    if (now - this.lastRx > DEAD_MS) this._fail(new Error('P2P link timed out'));
  }
};

// Wait for the next delivered body that matches fn (or any packet if includeEmpty)
Session.prototype.waitFor = function (fn, ms, includeEmpty) {
  var self = this;
  return new Promise(function (resolve, reject) {
    var t = setTimeout(function () { cleanup(); reject(new Error('P2P: no answer from the device')); }, ms || 5000);
    function onCmd(body) { if (!fn || fn(body)) { cleanup(); resolve(body); } }
    function onSync() { if (!fn || fn(SYNC)) { cleanup(); resolve(SYNC); } }
    function onPacket(p) { if (includeEmpty && !p.body.length) { cleanup(); resolve(p.body); } }
    function cleanup() { clearTimeout(t); self.removeListener('command', onCmd); self.removeListener('sync', onSync); self.removeListener('packet', onPacket); }
    self.on('command', onCmd); self.on('sync', onSync); self.on('packet', onPacket);
  });
};

Session.prototype.sync = function () { this.send(SYNC); };

// Mark the session as an established tunnel (starts heartbeats and liveness checks)
Session.prototype.start = function () { this.started = true; this.lastRx = Date.now(); };

Session.prototype._fail = function (err) {
  if (this.closed) return;
  this.log('ptcp: ' + err.message);
  this.emit('error', err);
  this.close();
};

Session.prototype.close = function () {
  if (this.closed) return;
  var self = this;
  Object.keys(this.realms).forEach(function (k) { self.realms[k]._status('DISC'); });
  this.closed = true;
  clearInterval(this.timer);
  this.sock.removeListener('message', this._onMsg);
  try { this.sock.close(); } catch (e) { /* ignore */ }
  this.emit('close');
};

// ---- realms: one TCP connection through the tunnel ----
function Realm(session, id, port) {
  EventEmitter.call(this);
  this.session = session; this.id = id; this.port = port;
  this.connected = false; this.closed = false;
}
util.inherits(Realm, EventEmitter);

Realm.prototype._data = function (d) { if (!this.closed) this.emit('data', d); };
Realm.prototype._status = function (s) {
  if (s.indexOf('CONN') === 0 && !this.connected) { this.connected = true; this.emit('connect'); return; }
  if (s.indexOf('DISC') === 0) this._end(false);
};
Realm.prototype.write = function (buf) {
  if (this.closed) return;
  this.session.trace && this.session.trace('realm ' + this.id.toString(16) + ' -> ' + buf.length + ' bytes');
  for (var o = 0; o < buf.length; o += MAX_CHUNK) {
    var chunk = buf.slice(o, o + MAX_CHUNK);
    var head = Buffer.alloc(12);
    head.writeUInt32BE((0x10000000 | chunk.length) >>> 0, 0);
    head.writeUInt32BE(this.id, 4);
    this.session.send(Buffer.concat([head, chunk]));
  }
};
Realm.prototype._end = function (notify) {
  if (this.closed) return;
  this.closed = true;
  if (notify) this.session.send(Buffer.concat([command(0x12).slice(0, 4), u32(this.id), u32(0), Buffer.from('DISC')]));
  delete this.session.realms[this.id];
  this.emit('close');
};
Realm.prototype.end = function () { this._end(true); };

Session.prototype.openRealm = function (port, timeoutMs) {
  var id = crypto.randomBytes(4).readUInt32BE(0);
  var r = new Realm(this, id, port);
  this.realms[id] = r;
  var bind = Buffer.concat([Buffer.from([0x11, 0, 0, 0]), u32(id), u32(0), u32(port), Buffer.from([127, 0, 0, 1])]);
  this.trace('realm ' + id.toString(16) + ' bind -> port ' + port);
  this.send(bind);
  var t = setTimeout(function () {
    if (!r.connected) { r.emit('error', new Error('P2P: device did not open port ' + port)); r._end(true); }
  }, timeoutMs || 10000);
  r.once('connect', function () { clearTimeout(t); });
  r.once('close', function () { clearTimeout(t); });
  return r;
};

// Device side (used by the test simulator): accept a realm the peer asked to bind.
Session.prototype.acceptRealm = function (id, port) {
  var r = new Realm(this, id, port);
  r.connected = true;
  this.realms[id] = r;
  r.confirm = function () { r.session.send(Buffer.concat([Buffer.from([0x12, 0, 0, 0]), u32(id), u32(0), Buffer.from('CONN')])); };
  return r;
};

// Listen on 127.0.0.1:<random>; each local TCP connection becomes a realm to remotePort.
Session.prototype.forward = function (remotePort) {
  var self = this;
  return new Promise(function (resolve, reject) {
    var server = net.createServer(function (client) {
      if (self.closed) { client.destroy(); return; }
      var realm = self.openRealm(remotePort);
      var pending = [];
      client.on('data', function (d) { self.bytesOut += d.length; if (realm.connected) realm.write(d); else pending.push(d); });
      realm.on('connect', function () { self.trace('realm ' + realm.id.toString(16) + ' CONN (port ' + remotePort + ')'); pending.forEach(function (d) { realm.write(d); }); pending = []; });
      realm.on('data', function (d) { self.bytesIn += d.length; self.trace('realm ' + realm.id.toString(16) + ' <- ' + d.length + ' bytes (total in ' + self.bytesIn + ')'); if (!client.destroyed) client.write(d); });
      realm.on('error', function (e) { self.trace('realm ' + realm.id.toString(16) + ' error: ' + e.message); });
      realm.on('close', function () { client.destroy(); });
      realm.on('error', function () { client.destroy(); });
      client.on('close', function () { self.trace('local client closed realm ' + realm.id.toString(16)); realm.end(); });
      client.on('error', function () { realm.end(); });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', function () {
      self.once('close', function () { try { server.close(); } catch (e) { /* ignore */ } });
      resolve(server.address().port);
    });
  });
};

module.exports = { Session: Session, command: command, parse: parse, SYNC: SYNC };
