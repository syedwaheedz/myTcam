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
    if (r.cloud && r.cloud !== 'auto') self.cfg.cloud = r.cloud; // remember what worked
    r.session.on('error', function () {});
    r.session.on('close', function () { self.state = 'down'; self.device = null; });
    return Promise.all([r.session.forward(80), r.session.forward(554)]);
  }).then(function (ports) {
    self.device = new dahua.Device({ host: '127.0.0.1', httpPort: ports[0], rtspPort: ports[1], user: cfg.user, pass: cfg.pass });
    self.device.maxParallel = 1;              // one CGI call at a time over the tunnel
    self.device.httpTimeout = 20000;          // P2P relay can be slow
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
