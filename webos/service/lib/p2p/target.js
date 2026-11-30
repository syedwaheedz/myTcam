'use strict';
// A recorder reached through InstaOn: keeps one P2P tunnel open, reconnects when it
// drops, and hands out a normal dahua.Device that talks through local forwarded ports.

var hs = require('./handshake');
var dahua = require('../dahua');
var net = require('net');
var dhip = require('./dhip');
var RtspClient = require('../rtsp').RtspClient;
var dvrip = require('./dvrip');
// The login formula is built into dvrip.js, so no device-specific sample file is bundled.
// A capture file can still be supplied via MYTCAM_LOGIN_SAMPLES to support an unusual firmware.
var SAMPLES = null;
try { if (process.env.MYTCAM_LOGIN_SAMPLES) SAMPLES = JSON.parse(require('fs').readFileSync(process.env.MYTCAM_LOGIN_SAMPLES, 'utf8')); } catch (e) { SAMPLES = null; }
var SDK_PORT = 25001; // the DVR port gCMOB opens over InstaOn (seen in the capture)

function P2PTarget(cfg, log) {
  this.cfg = cfg;
  this.traceLog = [];
  var self = this;
  this.log = function (m) {
    (log || function () {})(m);
    self.traceLog.push(new Date().toISOString().slice(11, 23) + ' ' + m);
    if (self.traceLog.length > 300) self.traceLog.shift();
  };
  // Per-packet tunnel lines are kept apart so they never push the important lines out.
  this.pktLog = [];
  this.pktTrace = function (m) {
    self.pktLog.push(new Date().toISOString().slice(11, 23) + ' ' + m);
    if (self.pktLog.length > 120) self.pktLog.shift();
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
    trace: cfg.trace ? function (m) { self.pktTrace('[trace] ' + m); } : null
  }).then(function (r) {
    self.session = r.session;
    self.via = r.cloud + '/' + r.mode;
    self.cloudInfo = r.info || {};
    if (r.cloud && r.cloud !== 'auto') self.cfg.cloud = r.cloud; // remember what worked
    r.session.on('error', function () {});
    r.session.on('close', function () { self.state = 'down'; self.device = null; });
    var ci = self.cloudInfo || {};
    self.sdkPort = cfg.sdkPort || SDK_PORT;
    self.log('[p2p ' + cfg.serial + '] device info ports: ' + JSON.stringify({ http: ci.httpport, priv: ci.privport, rtsp: ci.rtspport }) + ', using SDK port ' + self.sdkPort);
    return Promise.all([r.session.forward(80), r.session.forward(554), r.session.forward(self.sdkPort)]);
  }).then(function (ports) {
    self.sdkLocalPort = ports[2];
    self.dvr = null; self.dvrLogin = null;
    self.device = new dahua.Device({ host: '127.0.0.1', httpPort: ports[0], rtspPort: ports[1], user: cfg.user, pass: cfg.pass });
    self.device.maxParallel = 1;              // one CGI call at a time over the tunnel
    self.device.httpTimeout = 20000;          // P2P relay can be slow
    self.device.p2p = true;                   // over P2P the DVR speaks RTSP, not HTTP CGI
    self.device.channelCount = cfg.channelCount || 16;
    self.device.cloudInfo = self.cloudInfo;
    self.device.via = self.via;
    self.device.openLive = function (ch, sub) { return self.openLive(ch, sub); };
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

P2PTarget.prototype.fullLog = function () {
  return this.traceLog.concat(this.pktLog).sort();
};

P2PTarget.prototype.close = function () {
  if (this.session) this.session.close();
};

// Logged-in SDK session (one main connection), shared by all live streams.
P2PTarget.prototype.getDvr = function () {
  var self = this;
  if (this.loginError) return Promise.reject(new Error(this.loginError));
  if (this.dvr && !this.dvr.closed) return Promise.resolve(this.dvr);
  if (this.dvrLogin) return this.dvrLogin;
  // Identify the login formula offline first: a wrong password never reaches the DVR.
  var pick = dvrip.pickHash(this.cfg.user, this.cfg.pass, SAMPLES);
  if (!pick.fn) { this.loginError = 'Login method not identified — ' + pick.report; this.log('DVRIP: ' + this.loginError); return Promise.reject(new Error(this.loginError)); }
  this.dvrLogin = this.getDevice().then(function () {
    var port = self.sdkLocalPort;
    var d = new dvrip.Session(function () {
      return new Promise(function (resolve, reject) {
        var sock = net.connect(port, '127.0.0.1', function () { resolve(sock); });
        sock.once('error', reject);
      });
    }, { user: self.cfg.user, pass: self.cfg.pass, samples: SAMPLES, trace: self.log });
    return d.login().then(function () {
      self.dvr = d; self.dvrLogin = null;
      d.on('close', function () { self.log('DVRIP: main connection closed'); if (self.dvr === d) self.dvr = null; });
      return d;
    });
  }).catch(function (e) {
    self.dvrLogin = null;
    // Never retry a rejected or unidentified login by itself: repeated failures lock the DVR account.
    if (/rejected|not identified/.test(e.message)) self.loginError = e.message;
    self.log('DVRIP: ' + e.message);
    throw e;
  });
  return this.dvrLogin;
};

// Probe DVR ports through the tunnel with an RTSP OPTIONS request. No password is sent,
// so this can never count as a failed login. Reports what answers on each port.
var SCAN_PORTS = [554, 25004, 25554, 25003, 25002, 25005, 25000, 25006, 25007, 25008, 25009, 25010, 8554, 5554, 10554, 7070, 80, 8080, 25080, 37778, 9000];
P2PTarget.prototype.scanPorts = function () {
  var self = this;
  if (this.scanResult) return Promise.resolve(this.scanResult);
  return this.getDevice().then(function () {
    var queue = SCAN_PORTS.slice(), found = [], running = 0;
    self.log('Port scan: asking ' + queue.length + ' DVR ports for RTSP (no password sent)…');
    return new Promise(function (resolve) {
      function next() {
        if (!queue.length && !running) { self.scanResult = found; resolve(found); return; }
        while (running < 6 && queue.length) one(queue.shift());
      }
      function one(port) {
        running++;
        var realm = self.session.openRealm(port, 4000), got = Buffer.alloc(0), done = false;
        function fin() {
          if (done) return; done = true; running--;
          try { realm.end(); } catch (e) { /* ignore */ }
          if (got.length) {
            var line = got.toString('latin1').split('\r\n')[0].replace(/[^ -~]/g, '.').slice(0, 60);
            var kind = /^RTSP\//.test(line) ? 'RTSP' : /^HTTP\//.test(line) ? 'HTTP' : 'other';
            self.log('Port scan: ' + port + ' answers ' + kind + ' — ' + line);
            found.push({ port: port, kind: kind, line: line });
          }
          next();
        }
        realm.on('connect', function () { realm.write(Buffer.from('OPTIONS rtsp://127.0.0.1:' + port + '/ RTSP/1.0\r\nCSeq: 1\r\nUser-Agent: myTcam\r\n\r\n')); });
        realm.on('data', function (d) { got = Buffer.concat([got, d]); if (got.indexOf('\r\n\r\n') >= 0) fin(); });
        realm.on('close', fin); realm.on('error', fin);
        setTimeout(fin, 3500);
      }
      next();
    });
  });
};

// Fallback when the SDK login formula is unknown: live view over RTSP on whichever port answers.
P2PTarget.prototype.useRtsp = function () {
  var self = this;
  if (this.rtspReady) return this.rtspReady;
  this.rtspReady = this.scanPorts().then(function (found) {
    var rt = found.filter(function (f) { return f.kind === 'RTSP'; })[0];
    if (!rt) {
      var seen = found.length ? found.map(function (f) { return f.port + '=' + f.kind; }).join(', ') : 'nothing answered';
      throw new Error('No RTSP port answered over InstaOn (' + seen + ')');
    }
    return self.session.forward(rt.port).then(function (local) {
      self.device.rtspPort = local;
      self.rtspRemotePort = rt.port;
      self.log('RTSP: using DVR port ' + rt.port + ' (standard RTSP login)');
      return new Promise(function (resolve, reject) {
        var c = new RtspClient({ url: self.device.liveUrl(1, 1), user: self.cfg.user, pass: self.cfg.pass, timeout: 15000 }), done = false;
        function fin(err, r) { if (done) return; done = true; try { c.close(); } catch (e) {} if (err) reject(err); else resolve(r); }
        c.on('ready', function (r) { self.log('RTSP: camera 1 ready — ' + r.kind); fin(null, r); });
        c.on('error', function (e) { fin(e); });
        c.on('close', function () { fin(new Error('RTSP closed')); });
        setTimeout(function () { fin(new Error('RTSP did not answer DESCRIBE')); }, 17000);
        c.start();
      });
    }).then(function () { self.mode = 'rtsp'; return rt.port; });
  });
  this.rtspReady.catch(function () { self.rtspReady = null; });
  return this.rtspReady;
};

P2PTarget.prototype.dvrInfo = function () {
  var self = this;
  function channels(names) {
    var n = (names && names.length) || self.cfg.channelCount || 16, chans = [];
    for (var i = 1; i <= n; i++) chans.push({ id: i, name: (names && names[i - 1]) || ('CAM ' + i) });
    return chans;
  }
  return this.getDvr().then(function (d) {
    self.mode = 'dvrip';
    return d.channelNames().then(function (names) {
      return { deviceType: 'CP Plus / Dahua (InstaOn)', channels: channels(names), via: 'InstaOn ' + self.via + ', SDK port ' + self.sdkPort, transport: 'dvrip' };
    });
  }, function (e) {
    if (!/not identified/.test(e.message)) throw e;
    self.log('SDK login unavailable, trying RTSP instead');
    return self.useRtsp().then(function (port) {
      return { deviceType: 'CP Plus / Dahua (InstaOn)', channels: channels(null), via: 'InstaOn ' + self.via + ', RTSP port ' + port, transport: 'rtsp' };
    }, function (e2) { throw new Error(e.message + ' | ' + e2.message); });
  });
};

// Live stream: SDK protocol when the login formula is known, otherwise RTSP on the found port.
// Emitter compatible with RtspClient: 'ready', 'au', 'error', 'close', close(), start().
P2PTarget.prototype.openLive = function (ch, sub) {
  var self = this, EE = require('events').EventEmitter, proxy = new EE(), inner = null, closed = false;
  proxy.close = function () { closed = true; if (inner) inner.close(); };
  proxy.start = function () {};
  function pipe(src) { ['ready', 'au', 'audioReady', 'audio', 'error', 'close'].forEach(function (ev) { src.on(ev, function (x) { proxy.emit(ev, x); }); }); }
  (this.mode ? Promise.resolve() : this.dvrInfo()).then(function () {
    if (closed) return;
    if (self.mode === 'rtsp') {
      inner = new RtspClient({ url: self.device.liveUrl(ch, sub ? 1 : 0), user: self.cfg.user, pass: self.cfg.pass });
      pipe(inner); inner.start(); return;
    }
    return self.getDvr().then(function (d) { if (closed) return; inner = d.openLive(ch, sub); pipe(inner); });
  }).catch(function (e) { proxy.emit('error', e); proxy.emit('close'); });
  return proxy;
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

// Diagnostic: log in over the SDK protocol gCMOB uses, read the camera names, and pull
// a few seconds of live video from camera 1 to prove the whole path works.
P2PTarget.prototype.sdkDiag = function () {
  var self = this;
  self.log('--- InstaOn SDK test (gCMOB protocol, port ' + (self.cfg.sdkPort || SDK_PORT) + ') ---');
  return this.dvrInfo().then(function (info) {
    if (info.transport === 'rtsp') { self.log('SDK test: live view will use ' + info.via + '. RTSP login OK.'); return { ok: true, login: true, mode: 'rtsp', via: info.via }; }
    self.log('SDK test: LOGIN OK, ' + info.channels.length + ' cameras: ' + info.channels.slice(0, 4).map(function (c) { return c.name; }).join(', ') + '…');
    return new Promise(function (resolve) {
      var st = self.openLive(1, true), frames = 0, kind = null, done = false;
      function fin(err) {
        if (done) return; done = true; st.close();
        if (frames) self.log('SDK test: VIDEO OK — camera 1 sent ' + frames + ' ' + kind + ' frames. Live view will work.');
        else self.log('SDK test: no video from camera 1' + (err ? ' (' + err.message + ')' : ''));
        resolve({ ok: !!frames, login: true, frames: frames, kind: kind, cameras: info.channels.length });
      }
      st.on('ready', function (r) { kind = r.kind; });
      st.on('au', function () { frames++; });
      st.on('error', fin);
      setTimeout(fin, 8000);
    });
  }, function (e) {
    self.log('SDK test: ' + e.message);
    return { ok: false, login: false, error: e.message, mode: self.mode || null, scan: self.scanResult || null };
  });
};
