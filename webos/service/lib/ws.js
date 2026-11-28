'use strict';
// Tiny dependency-free WebSocket server side (RFC 6455), enough for streaming video to the app.

var crypto = require('crypto');
var EventEmitter = require('events').EventEmitter;
var util = require('util');

var GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function WebSocket(sock) {
  EventEmitter.call(this);
  var self = this;
  this.sock = sock;
  this.buf = Buffer.alloc(0);
  this.open = true;
  this.frag = null;
  sock.setNoDelay(true);
  sock.on('data', function (d) { self._onData(d); });
  sock.on('close', function () { self._closed(); });
  sock.on('error', function () { self._closed(); });
}
util.inherits(WebSocket, EventEmitter);

WebSocket.upgrade = function (req, sock) {
  var key = req.headers['sec-websocket-key'];
  if (!key) { sock.destroy(); return null; }
  var accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  return new WebSocket(sock);
};

WebSocket.prototype._closed = function () {
  if (!this.open) return;
  this.open = false;
  this.emit('close');
};

WebSocket.prototype._onData = function (d) {
  this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
  for (;;) {
    if (this.buf.length < 2) return;
    var b0 = this.buf[0], b1 = this.buf[1];
    var fin = b0 >> 7, op = b0 & 0x0f, masked = b1 >> 7;
    var len = b1 & 0x7f, off = 2;
    if (len === 126) { if (this.buf.length < 4) return; len = this.buf.readUInt16BE(2); off = 4; }
    else if (len === 127) {
      if (this.buf.length < 10) return;
      len = this.buf.readUInt32BE(2) * 0x100000000 + this.buf.readUInt32BE(6); off = 10;
    }
    var maskOff = off;
    if (masked) off += 4;
    if (this.buf.length < off + len) return;
    var payload = Buffer.from(this.buf.slice(off, off + len));
    if (masked) for (var i = 0; i < payload.length; i++) payload[i] ^= this.buf[maskOff + (i & 3)];
    this.buf = this.buf.slice(off + len);

    if (op === 0x8) { this.close(); return; }
    if (op === 0x9) { this._frame(0xa, payload); continue; }
    if (op === 0xa) continue;
    if (op === 0x1 || op === 0x2) this.frag = { op: op, parts: [payload] };
    else if (op === 0x0 && this.frag) this.frag.parts.push(payload);
    if (fin && this.frag) {
      var data = Buffer.concat(this.frag.parts);
      var isText = this.frag.op === 0x1;
      this.frag = null;
      this.emit('message', isText ? data.toString('utf8') : data, !isText);
    }
  }
};

WebSocket.prototype._frame = function (op, payload) {
  if (!this.open || !this.sock.writable) return false;
  var len = payload.length, hdr;
  if (len < 126) { hdr = Buffer.alloc(2); hdr[1] = len; }
  else if (len < 65536) { hdr = Buffer.alloc(4); hdr[1] = 126; hdr.writeUInt16BE(len, 2); }
  else { hdr = Buffer.alloc(10); hdr[1] = 127; hdr.writeUInt32BE(Math.floor(len / 0x100000000), 2); hdr.writeUInt32BE(len % 0x100000000, 6); }
  hdr[0] = 0x80 | op;
  this.sock.write(hdr);
  return this.sock.write(payload);
};

WebSocket.prototype.sendText = function (s) { return this._frame(0x1, Buffer.from(s, 'utf8')); };
WebSocket.prototype.sendBinary = function (b) { return this._frame(0x2, b); };
WebSocket.prototype.bufferedAmount = function () { return this.sock.writableLength || this.sock.bufferSize || 0; };

WebSocket.prototype.close = function () {
  if (!this.open) return;
  try { this._frame(0x8, Buffer.alloc(0)); } catch (e) { /* ignore */ }
  this.open = false;
  try { this.sock.end(); } catch (e2) { /* ignore */ }
  this.emit('close');
};

module.exports = WebSocket;
