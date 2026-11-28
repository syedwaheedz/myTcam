'use strict';
// Dahua DHIP protocol: authenticated JSON-RPC over a socket (here, a socket bridged
// through the P2P tunnel to the device's SDK service on port 37777).
//
// This is what gCMOB does with NetSDK LoginWithHighLevelSecurity: the device will not
// proxy any service (RTSP, HTTP CGI) over P2P until this login succeeds on 37777.
//
// Frame = 32-byte little-endian header + JSON body:
//   [0]  20 00 00 00                       constant
//   [4]  'D' 'H' 'I' 'P'  (44 48 49 50)    magic
//   [8]  session (u32 LE)
//   [12] request id (u32 LE)
//   [16] body length (u32 LE)
//   [20] 00 00 00 00
//   [24] body length (u32 LE)              (repeated)
//   [28] 00 00 00 00

var crypto = require('crypto');

function md5Hex(s) { return crypto.createHash('md5').update(s, 'utf8').digest('hex').toUpperCase(); }

// Dahua "Default" two-step password hash.
function dahuaHash(user, pass, realm, random) {
  var h1 = md5Hex(user + ':' + realm + ':' + pass);
  return md5Hex(user + ':' + random + ':' + h1);
}

function header(session, id, bodyLen) {
  var h = Buffer.alloc(32);
  h[0] = 0x20;
  h.write('DHIP', 4, 'ascii');
  h.writeUInt32LE(session >>> 0, 8);
  h.writeUInt32LE(id >>> 0, 12);
  h.writeUInt32LE(bodyLen >>> 0, 16);
  h.writeUInt32LE(bodyLen >>> 0, 24);
  return h;
}

function DhipClient(sock, trace) {
  this.sock = sock;
  this.trace = trace || function () {};
  this.session = 0;
  this.id = 0;
  this.buf = Buffer.alloc(0);
  this.pending = {};
  this.sawRaw = false;
  this.closed = false;
  var self = this;
  sock.on('data', function (d) { self._onData(d); });
  sock.on('error', function (e) { self._failAll(e); });
  sock.on('close', function () { self.closed = true; self._failAll(new Error('tunnel socket closed')); });
}

DhipClient.prototype._onData = function (d) {
  if (!this.sawRaw) { this.sawRaw = true; this.trace('DHIP: first bytes from 37777 = ' + d.slice(0, 16).toString('hex')); }
  this.buf = Buffer.concat([this.buf, d]);
  while (this.buf.length >= 32) {
    var ok = this.buf[0] === 0x20 && this.buf[4] === 0x44 && this.buf[5] === 0x48 && this.buf[6] === 0x49 && this.buf[7] === 0x50;
    if (!ok) {
      this.trace('DHIP: non-DHIP header ' + this.buf.slice(0, 8).toString('hex') + ' (device may speak a different protocol)');
      this.buf = this.buf.slice(1); // resync
      continue;
    }
    var bodyLen = this.buf.readUInt32LE(16);
    if (bodyLen > 8 * 1024 * 1024) { this.buf = this.buf.slice(1); continue; }
    if (this.buf.length < 32 + bodyLen) break;
    var body = this.buf.slice(32, 32 + bodyLen);
    this.buf = this.buf.slice(32 + bodyLen);
    this._onBody(body);
  }
};

DhipClient.prototype._onBody = function (body) {
  var txt = body.toString('utf8');
  this.trace('DHIP <- ' + txt.slice(0, 220));
  var msg;
  try { msg = JSON.parse(txt); } catch (e) { return; }
  if (msg.session) this.session = msg.session;
  var w = this.pending[msg.id];
  if (w) { delete this.pending[msg.id]; w(msg); }
};

DhipClient.prototype.send = function (method, params, opts) {
  opts = opts || {};
  var self = this;
  this.id += 1;
  var id = this.id;
  var obj = { method: method, id: id, session: this.session };
  if (params !== undefined) obj.params = params;
  if (opts.extra) Object.keys(opts.extra).forEach(function (k) { obj[k] = opts.extra[k]; });
  var body = Buffer.from(JSON.stringify(obj), 'utf8');
  var pkt = Buffer.concat([header(this.session, id, body.length), body]);
  this.trace('DHIP -> ' + JSON.stringify(obj).slice(0, 180));
  return new Promise(function (resolve, reject) {
    var to = setTimeout(function () {
      if (self.pending[id]) { delete self.pending[id]; reject(new Error('DHIP timeout waiting for ' + method)); }
    }, opts.timeout || 9000);
    self.pending[id] = function (m) { clearTimeout(to); resolve(m); };
    try { self.sock.write(pkt); } catch (e) { clearTimeout(to); reject(e); }
  });
};

DhipClient.prototype._failAll = function (e) {
  var p = this.pending; this.pending = {};
  Object.keys(p).forEach(function (k) { try { p[k]({ error: { message: e.message }, id: +k }); } catch (x) { /* ignore */ } });
};

// Two-step challenge/response login. Resolves {ok, session, error, enc}.
DhipClient.prototype.login = function (user, pass) {
  var self = this;
  return self.send('global.login', {
    userName: user, password: '', clientType: 'Web3.0', loginType: 'Direct'
  }, { timeout: 9000 }).then(function (r1) {
    var p = r1.params || {};
    if (r1.result === true) return { ok: true, session: self.session };
    if (!p.realm || !p.random) {
      return { ok: false, error: 'no challenge: ' + JSON.stringify(r1.error || r1).slice(0, 160) };
    }
    self.trace('DHIP: challenge realm="' + p.realm + '" random="' + p.random + '" enc=' + (p.encryption || 'Default'));
    var hash = dahuaHash(user, pass, p.realm, p.random);
    return self.send('global.login', {
      userName: user, password: hash, clientType: 'Web3.0', loginType: 'Direct',
      authorityType: 'Default', passwordType: 'Default'
    }, { timeout: 9000 }).then(function (r2) {
      var ka = r2.params && r2.params.keepAliveInterval;
      if (r2.result === true || ka) return { ok: true, session: self.session, keepAlive: ka || 30, enc: p.encryption };
      return { ok: false, error: JSON.stringify(r2.error || r2).slice(0, 160), session: self.session };
    });
  });
};

DhipClient.prototype.startKeepAlive = function (seconds) {
  var self = this;
  var every = Math.max(10, (seconds || 30) - 5) * 1000;
  this._ka = setInterval(function () {
    if (self.closed) return;
    self.send('global.keepAlive', { timeout: seconds || 30, action: true }, { timeout: 8000 })
      .catch(function () {});
  }, every);
  if (this._ka.unref) this._ka.unref();
};

DhipClient.prototype.stop = function () {
  if (this._ka) clearInterval(this._ka);
  try { this.sock.destroy(); } catch (e) { /* ignore */ }
};

module.exports = { DhipClient: DhipClient, dahuaHash: dahuaHash, header: header };
