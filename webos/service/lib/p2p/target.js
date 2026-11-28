'use strict';
// A recorder reached through InstaOn: keeps one P2P tunnel open, reconnects when it
// drops, and hands out a normal dahua.Device that talks through local forwarded ports.

var hs = require('./handshake');
var dahua = require('../dahua');

function P2PTarget(cfg, log) {
  this.cfg = cfg;
  this.traceLog = [];
  var self = this;
  this.log = function (m) {
    (log || function () {})(m);
    self.traceLog.push(new Date().toISOString().slice(11, 23) + ' ' + m);
    if (self.traceLog.length > 300) self.traceLog.shift();
  };
  this.device = null;
  this.connecting = null;
  this.state = 'idle';
  this.lastError = null;
  this.retryAt = 0;
}

P2PTarget.prototype.getDevice = function () {
  var self = this;
  if (this.device && this.session && !this.session.closed) return Promise.resolve(this.device);
  if (this.connecting) return this.connecting;
  if (Date.now() < this.retryAt) return Promise.reject(new Error(this.lastError || 'InstaOn connection failed'));
  this.state = 'connecting';
  var cfg = this.cfg;
  this.connecting = hs.connectAny({
    serial: cfg.serial, user: cfg.user, pass: cfg.pass, cloud: cfg.cloud || 'auto',
    cloudConfig: cfg.cloudConfig,
    log: function (m) { self.log('[p2p ' + cfg.serial + '] ' + m); },
    trace: cfg.trace ? function (m) { self.log('[trace ' + cfg.serial + '] ' + m); } : null
  }).then(function (r) {
    self.session = r.session;
    self.via = r.cloud + '/' + r.mode;
    self.cloudInfo = r.info || {};
    if (r.cloud && r.cloud !== 'auto') self.cfg.cloud = r.cloud; // remember what worked
    r.session.on('error', function () {});
    r.session.on('close', function () { self.state = 'down'; self.device = null; });
    return Promise.all([r.session.forward(80), r.session.forward(554)]);
  }).then(function (ports) {
    self.device = new dahua.Device({ host: '127.0.0.1', httpPort: ports[0], rtspPort: ports[1], user: cfg.user, pass: cfg.pass });
    self.device.maxParallel = 1;              // one CGI call at a time over the tunnel
    self.device.httpTimeout = 20000;          // P2P relay can be slow
    self.device.p2p = true;                   // over P2P the DVR speaks RTSP, not HTTP CGI
    self.device.channelCount = cfg.channelCount || 16;
    self.device.cloudInfo = self.cloudInfo;
    self.device.via = self.via;
    self.state = 'up';
    self.lastError = null;
    self.connecting = null;
    return self.device;
  }, function (e) {
    self.state = 'failed';
    self.lastError = e.message;
    self.retryAt = Date.now() + 10000; // don't hammer the cloud
    self.connecting = null;
    throw e;
  });
  return this.connecting;
};

P2PTarget.prototype.close = function () {
  if (this.session) this.session.close();
};

module.exports = P2PTarget;

// Diagnostic: open a realm to each candidate port over the tunnel and send a small
// protocol-appropriate probe, to see which service the device actually answers on.
// Dahua devices often expose the private SDK port (37777) over P2P, not HTTP (80).
var net = require('net');
P2PTarget.prototype.probePorts = function (combos) {
  var self = this;
  if (!this.session || this.session.closed) return Promise.reject(new Error('no tunnel'));
  var lan = this.session.deviceLanIp;
  // Try the key ports against both the device's LAN IP and loopback.
  combos = combos || [
    [554, lan], [80, lan], [37777, lan],
    [554, '127.0.0.1'], [80, '127.0.0.1'], [37777, '127.0.0.1']
  ].filter(function (c) { return c[1]; });
  var probes = {
    80: Buffer.from('GET /cgi-bin/magicBox.cgi?action=getSystemInfo HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n'),
    8000: Buffer.from('GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n'),
    554: Buffer.from('OPTIONS rtsp://127.0.0.1/ RTSP/1.0\r\nCSeq: 1\r\n\r\n'),
    // Dahua DHIP: 32-byte header (0x20000000, ...) + JSON login request body
    37777: dhipPacket({ method: 'global.login', params: { userName: self.cfg.user, clientType: 'Web3.0' }, id: 1 }),
    37778: dhipPacket({ method: 'global.login', params: { userName: self.cfg.user, clientType: 'Web3.0' }, id: 1 })
  };
  function dhipPacket(obj) {
    var body = Buffer.from(JSON.stringify(obj));
    var h = Buffer.alloc(32);
    h.writeUInt32LE(0x20000000, 0);
    h.writeUInt32LE(0, 4);
    h.writeUInt32LE(body.length, 8);
    h.writeUInt32LE(0, 12);
    h.writeUInt32LE(body.length, 16);
    return Buffer.concat([h, body]);
  }
  function one(combo) {
    var port = combo[0], bindIp = combo[1];
    return new Promise(function (resolve) {
      var realm = self.session.openRealm(port, 8000, bindIp);
      var bytesIn = 0, conn = false, sample = '', done = false;
      function finish() {
        if (done) return; done = true;
        try { realm.end(); } catch (e) {}
        self.log('port ' + bindIp + ':' + port + ' -> ' + (conn ? 'CONN' : 'no-conn') + ', ' + bytesIn + ' bytes back' + (sample ? ' [' + sample + ']' : ''));
        resolve({ port: port, bindIp: bindIp, conn: conn, bytes: bytesIn });
      }
      realm.on('connect', function () { conn = true; realm.write(probes[port] || Buffer.from('\r\n')); });
      realm.on('data', function (d) { if (!bytesIn) sample = d.slice(0, 24).toString('latin1').replace(/[^ -~]/g, '.'); bytesIn += d.length; });
      realm.on('close', function () { finish(); });
      realm.on('error', function () { finish(); });
      setTimeout(finish, 7000);
    });
  }
  // sequential to avoid overloading the tunnel
  var results = [];
  return combos.reduce(function (p, combo) {
    return p.then(function () { return one(combo); }).then(function (r) { results.push(r); });
  }, Promise.resolve()).then(function () { return results; });
};
