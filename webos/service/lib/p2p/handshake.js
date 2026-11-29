'use strict';
// Dahua P2P handshake (used by CP Plus InstaOn, easy4ip, Amcrest...): find a device by
// serial number through its cloud, then open a PTCP tunnel to it, directly (UDP hole
// punching) or through the cloud's relay. Follows the reverse engineering published in
// khoanguyen-3fc/dh-p2p (MIT). EXPERIMENTAL: the protocol is undocumented.

var dgram = require('dgram');
var dns = require('dns');
var crypto = require('crypto');
var ptcp = require('./ptcp');

// Cloud endpoints + client credentials. The easy4ip and amcrest keys come from the official
// desktop clients (via dh-p2p). CP Plus InstaOn devices are checked against
// instaonserverctc.com by gCMOB; whether it accepts the easy4ip client key is what the
// probe tool finds out.
var CLOUDS = {
  // CP Plus InstaOn — AK/SK and server recovered from gCMOB's own config (test_encrypt.test).
  instaon: { server: 'instaonserver.com', port: 8800, username: '89d61b61dc9a69fdcc03e4ff3a3be2f5', userkey: '993c7d7c95542c684c30ff9a9b831249' },
  // Dahua easy4ip generic key (fallback for non-CP-Plus Dahua devices).
  easy4ip: { server: 'www.easy4ipcloud.com', port: 8800, username: 'cba1b29e32cb17aa46b8ff9e73c7f40b', userkey: '996103384cdf19179e19243e959bbf8b' },
  amcrest: { server: 'p2p.amcrestview.com', port: 8800, username: 'default\\1ee97e027b2140a19b08606dcede9b9e', userkey: 'da16f30fd0af413d97921ce0d24e165c' }
};

var IV = Buffer.from('2z52*lk9o6HRyJrf');
var INFO_KEY = Buffer.from('kRjmsUB&ezmdGLL67H#$ojw@XflcaIaf');
var INFO_IV = Buffer.from('MydvJw*Iw1w&i^kk');

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

function resolveHost(host) {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return Promise.resolve(host);
  return new Promise(function (resolve, reject) {
    dns.lookup(host, { family: 4 }, function (err, addr) { if (err) reject(new Error('Cannot resolve ' + host + ': ' + err.code)); else resolve(addr); });
  });
}

function splitAddr(s) {
  var i = String(s).lastIndexOf(':');
  return { host: s.slice(0, i), port: parseInt(s.slice(i + 1), 10) };
}

// --- tiny XML reader: returns { 'body/Tag': value, ... } ---
function parseXml(xml) {
  var out = {}, stack = [];
  var re = /<(\/?)([A-Za-z_][\w.-]*)[^>]*?(\/?)>|([^<]+)/g, m;
  while ((m = re.exec(xml)) !== null) {
    if (m[4] !== undefined) { if (stack.length && m[4].trim()) out[stack.join('/')] = m[4].trim(); continue; }
    if (m[1]) stack.pop();
    else if (!m[3]) stack.push(m[2]);
  }
  return out;
}

function parseResponse(buf) {
  var s = buf.toString('utf8');
  var i = s.indexOf('\r\n\r\n');
  var head = i >= 0 ? s.slice(0, i) : s;
  var body = i >= 0 ? s.slice(i + 4) : '';
  var lines = head.split('\r\n');
  var m = /^\S+\s+(\d+)\s*(.*)$/.exec(lines[0]) || [];
  return { code: parseInt(m[1] || '0', 10), status: m[2] || '', body: parseXml(body), raw: s };
}

// --- crypto helpers (same as the official clients) ---
function deviceInfo(b64) {
  if (!b64) return {};
  try {
    var d = crypto.createDecipheriv('aes-256-ofb', INFO_KEY, INFO_IV);
    var txt = Buffer.concat([d.update(Buffer.from(b64, 'base64')), d.final()]).toString('utf8');
    return JSON.parse(txt);
  } catch (e) { return {}; }
}
function passKey(user, pass, salt) {
  return Buffer.from(crypto.createHash('md5').update(user + ':Login to ' + (salt || '') + ':' + pass).digest('hex').toUpperCase());
}
function ofb(key, nonce, data) {
  var dk = crypto.pbkdf2Sync(key, String(nonce), 20000, 32, 'sha256');
  var c = crypto.createCipheriv('aes-256-ofb', dk, IV);
  return Buffer.concat([c.update(data), c.final()]);
}
function authXml(user, key, nonce, salt, payload) {
  var now = Math.floor(Date.now() / 1000);
  var mac = crypto.createHmac('sha256', key).update(String(nonce) + now + (payload || '')).digest('base64');
  return '<CreateDate>' + now + '</CreateDate><DevAuth>' + mac + '</DevAuth><Nonce>' + nonce + '</Nonce>' +
    (salt ? '<RandSalt>' + salt + '</RandSalt>' : '') + '<UserName>' + user + '</UserName>';
}

function invAddr(host, port) {
  var b = Buffer.alloc(6);
  b.writeUInt16BE(port, 0);
  host.split('.').forEach(function (x, i) { b[2 + i] = parseInt(x, 10) & 0xff; });
  for (var i = 0; i < 6; i++) b[i] = (~b[i]) & 0xff;
  return b;
}

// ---- UDP endpoint speaking the cloud's HTTP-like "DHGET/DHPOST" requests ----
function Endpoint(cloud, log) {
  this.cloud = cloud;
  this.log = log;
  this.sock = dgram.createSocket('udp4');
  this.inbox = [];
  this.waiters = [];
  var self = this;
  this.sock.on('message', function (msg, rinfo) {
    if (msg.length >= 4 && msg.toString('latin1', 0, 4) === 'PTCP') return; // handled by ptcp sessions
    var w = self.waiters.shift();
    if (w) w({ msg: msg, rinfo: rinfo }); else self.inbox.push({ msg: msg, rinfo: rinfo });
  });
  this.sock.on('error', function (e) { log('udp error ' + e.message); });
}
Endpoint.prototype.bind = function () {
  var self = this;
  return new Promise(function (resolve) { self.sock.bind(0, function () { self.port = self.sock.address().port; resolve(self); }); });
};
Endpoint.prototype.sendRaw = function (buf, host, port) { this.sock.send(buf, 0, buf.length, port, host); };
Endpoint.prototype.next = function (ms) {
  var self = this;
  if (this.inbox.length) return Promise.resolve(this.inbox.shift());
  return new Promise(function (resolve, reject) {
    var t = setTimeout(function () {
      var i = self.waiters.indexOf(done); if (i >= 0) self.waiters.splice(i, 1);
      reject(new Error('timeout'));
    }, ms || 6000);
    function done(x) { clearTimeout(t); resolve(x); }
    self.waiters.push(done);
  });
};
var cseq = 0;
Endpoint.prototype.request = function (host, port, path, body) {
  var c = this.cloud;
  cseq++;
  var nonce = crypto.randomBytes(4).readUInt32BE(0) & 0x7fffffff;
  var created = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  var digest = crypto.createHash('sha1').update(nonce + created + 'DHP2P:' + c.username + ':' + c.userkey).digest('base64');
  var req = (body ? 'DHPOST ' : 'DHGET ') + path + ' HTTP/1.1\r\nCSeq: ' + cseq + '\r\n' +
    'Authorization: WSSE profile="UsernameToken"\r\n' +
    'X-WSSE: UsernameToken Username="' + c.username + '", PasswordDigest="' + digest + '", Nonce="' + nonce + '", Created="' + created + '"\r\n' +
    (body ? 'Content-Type: \r\nContent-Length: ' + Buffer.byteLength(body) + '\r\n' : '') + '\r\n' + (body || '');
  this.log('>>> ' + host + ':' + port + ' ' + req.split('\r\n')[0]);
  this.sendRaw(Buffer.from(req), host, port);
};
// read the next text response (skipping "100 Trying" if asked)
Endpoint.prototype.response = function (ms, skip100) {
  var self = this;
  return this.next(ms).then(function (x) {
    var r = parseResponse(x.msg);
    r.from = x.rinfo;
    self.log('<<< ' + x.rinfo.address + ':' + x.rinfo.port + ' ' + r.code + ' ' + r.status + ' ' + JSON.stringify(r.body).slice(0, 300));
    if (skip100 && r.code > 0 && r.code < 200) return self.response(ms, skip100);
    return r;
  });
};
Endpoint.prototype.call = function (host, port, path, body, ms) {
  this.request(host, port, path, body);
  return this.response(ms, true).then(function (r) {
    if (r.code >= 300 || r.code === 0) {
      var e = new Error(path.split('/').slice(0, 3).join('/') + ' -> ' + (r.code || '?') + ' ' + r.status);
      e.code = r.code; throw e;
    }
    return r;
  });
};
Endpoint.prototype.close = function () { try { this.sock.close(); } catch (e) { /* ignore */ } };

// ---------------------------------------------------------------------------
// connect({ serial, user, pass, cloud: 'instaon'|'easy4ip'|'amcrest', relay: bool, log })
//   -> Promise<{ session: ptcp.Session, mode: 'direct'|'relay', info }>
function connect(opts) {
  var log = opts.log || function () {};
  var cloud = opts.cloudConfig || CLOUDS[opts.cloud || 'instaon'];
  if (!cloud) return Promise.reject(new Error('unknown cloud ' + opts.cloud));
  var serial = String(opts.serial).trim();
  var main = new Endpoint(cloud, log), aux = new Endpoint(cloud, log), dev = new Endpoint(cloud, log);
  var st = { info: {} };
  function cleanup() { main.close(); if (aux.closeOnCleanup !== false) aux.close(); }

  return Promise.all([main.bind(), aux.bind(), dev.bind(), resolveHost(cloud.server)]).then(function (r) {
    st.mainIp = r[3];
    return main.call(st.mainIp, cloud.port, '/probe/p2psrv');
  }).then(function () {
    return main.call(st.mainIp, cloud.port, '/online/p2psrv/' + serial).catch(function (e) {
      if (e.code === 404) e.message = 'This cloud does not know serial ' + serial + ' (' + opts.cloud + ')';
      if (e.code === 401 || e.code === 403) e.message = 'The ' + opts.cloud + ' cloud refused our client key (' + e.code + ')';
      throw e;
    });
  }).then(function (r) {
    var us = r.body['body/US'];
    if (!us) throw new Error('Device is offline or not registered on ' + opts.cloud);
    st.p2psrv = splitAddr(us);
    return resolveHost(st.p2psrv.host).then(function (ip) {
      st.p2psrv.host = ip;
      return aux.call(ip, st.p2psrv.port, '/probe/device/' + serial);
    });
  }).then(function () {
    aux.request(st.p2psrv.host, st.p2psrv.port, '/info/device/' + serial);
    return aux.response(5000, true).then(function (r) {
      if (r.code < 300) st.info = deviceInfo(r.body['body/Info']);
    }, function () {});
  }).then(function () {
    log('device info ' + JSON.stringify(st.info));
    return main.call(st.mainIp, cloud.port, '/online/relay');
  }).then(function (r) {
    st.relay = splitAddr(r.body['body/Address']);
    // 403 means the device wants credentials, so retry with auth.
    return attempt(false).catch(function (e) {
      if (e.code === 403 && opts.user) { log('device wants authentication, retrying with credentials'); return attempt(true); }
      throw e;
    });
  }).then(function (res) { cleanup(); return res; }, function (e) { cleanup(); dev.close(); throw e; });

  function attempt(withAuth) {
    var aid = crypto.randomBytes(8);
    var laddr = '127.0.0.1:' + dev.port;
    var key = null, nonce = null, auth = '', ipxml;
    var salt = st.info.randsalt || '';
    if (withAuth) {
      key = passKey(opts.user, opts.pass, salt);
      nonce = crypto.randomBytes(4).readUInt32BE(0) & 0x7fffffff;
      var enc = ofb(key, nonce, Buffer.from(laddr)).toString('base64');
      ipxml = '<IpEncrptV2>true</IpEncrptV2><LocalAddr>' + enc + '</LocalAddr>';
      auth = authXml(opts.user, key, nonce, salt, enc);
    } else {
      ipxml = '<IpEncrpt>true</IpEncrpt><LocalAddr>' + laddr + '</LocalAddr>';
    }
    var ident = Array.prototype.map.call(aid, function (b) { return b.toString(16); }).join(' ');
    dev.request(st.mainIp, cloud.port, '/device/' + serial + '/p2p-channel',
      '<body>' + auth + '<Identify>' + ident + '</Identify>' + ipxml + '<version>5.0.0</version></body>');

    var agent, devRes;
    return resolveHost(st.relay.host).then(function (rip) {
      st.relay.host = rip;
      return aux.call(rip, st.relay.port, '/relay/agent');
    }).then(function (r) {
      agent = splitAddr(r.body['body/Agent']);
      var token = r.body['body/Token'];
      log('relay agent ' + agent.host + ':' + agent.port + ' token ' + token);
      return resolveHost(agent.host).then(function (aip) {
        agent.host = aip;
        return aux.call(aip, agent.port, '/relay/start/' + token, '<body><Client>:0</Client></body>');
      });
    }).then(function () {
      return dev.response(10000, true);
    }).then(function (r) {
      if (r.code >= 400) {
        var e = new Error(r.code === 403 ? 'Device needs the recorder username and password' : ('p2p-channel -> ' + r.code + ' ' + r.status));
        e.code = r.code; throw e;
      }
      devRes = r.body;
      var dl = devRes['body/LocalAddr'];
      if (withAuth && devRes['body/Nonce']) dl = ofb(key, devRes['body/Nonce'], Buffer.from(dl, 'base64')).toString('utf8');
      st.devLocal = splitAddr(dl);
      st.devPub = splitAddr(devRes['body/PubAddr']);
      st.devRelay = devRes['body/Relay'];
      log('device public ' + devRes['body/PubAddr'] + ' local ' + dl + ' deviceRelay ' + (devRes['body/Relay'] || '-'));
      var auth2 = withAuth ? authXml(opts.user, key, devRes['body/Nonce'] || nonce, salt) : '';
      aux.request(st.mainIp, cloud.port, '/device/' + serial + '/relay-channel', '<body>' + auth2 + '<agentAddr>' + agent.host + ':' + agent.port + '</agentAddr></body>');
      return aux.response(10000, false).catch(function () { return null; }); // "Server Nat Info!" from the agent
    }).then(function () {
      // A fresh PTCP session to the relay agent: syncs and becomes the current socket owner.
      function openRelaySession() {
        var rs = new ptcp.Session(aux.sock, { address: agent.host, port: agent.port }, { log: log, trace: opts.trace });
        aux.sock.removeAllListeners('message');
        aux.sock.on('message', rs._onMsg);
        rs.sync();
        return rs.waitFor(function (b) { return b.equals(ptcp.SYNC); }, 8000).then(function () { return rs; });
      }
      return openRelaySession().then(function (relaySess) {
        // Relay is the default: it reaches recorders behind NAT the way gCMOB/iCMOB do.
        // The direct link (opts.direct) needs a 0x17 "sign" exchange that puts the session
        // into direct-connect mode — after which the agent will not relay device data on it,
        // and it accepts only one session per agent — so direct has no relay fallback here.
        if (!opts.direct || opts.relay) return useRelay(relaySess);
        relaySess.send(ptcp.command(0x17, Buffer.alloc(0)));
        return relaySess.waitFor(function (b) { return b.length > 12 && b[0] !== 0x13 && !b.equals(ptcp.SYNC); }, 8000).then(function (body) {
          var sign = body.slice(12);
          relaySess.ack();
          return direct(sign, aid, withAuth).then(function (res) { relaySess.close(); return res; });
        });
      });
    });
  }

  function useRelay(relaySess) {
    log('using relay via agent ' + relaySess.peer.address + ':' + relaySess.peer.port + ' (device relay ' + (st.devRelay || '-') + ')');
    relaySess.deviceLanIp = st.devLocal && st.devLocal.host;
    aux.closeOnCleanup = false;
    relaySess.allowAnyPeer = true;
    relaySess.start();
    dev.close();
    return { session: relaySess, mode: 'relay', info: st.info };
  }

  function direct(sign, aid, withAuth) {
    var cookie = crypto.randomBytes(4), trans = crypto.randomBytes(12);
    var aidInv = Buffer.from(Array.prototype.map.call(aid, function (b) { return (~b) & 0xff; }));
    var tail = Buffer.from([0xff, 0xfb, 0xff, 0xf7, 0xff, 0xfe]);
    var p1 = Buffer.concat([Buffer.from([0xff, 0xfe, 0xff, 0xe7]), cookie, trans, Buffer.from([0x7f, 0xd5, 0xff, 0xf7]), aidInv, tail, invAddr(st.devPub.host, st.devPub.port)]);
    var peer = { host: st.devPub.host, port: st.devPub.port };
    var got = null;
    // hole punching: repeat the first packet until the device answers
    var tries = 0;
    function punch() {
      if (got || tries++ > 10) return;
      dev.sendRaw(p1, peer.host, peer.port);
      setTimeout(punch, 500);
    }
    punch();
    return dev.next(6000).then(function (x) {
      got = x;
      peer = { host: x.rinfo.address, port: x.rinfo.port };
      var rtrans = x.msg.slice(8, 20);
      var p2 = Buffer.concat([Buffer.from([0xfe, 0xfe, 0xff, 0xe7]), cookie, rtrans, Buffer.from([0x7f, 0xd6, 0xff, 0xf7]), aidInv, tail, invAddr(st.devLocal.host, st.devLocal.port)]);
      dev.sendRaw(p2, peer.host, peer.port);
      if (!withAuth) return null;
      return dev.next(4000).then(function () {
        var p3 = Buffer.concat([Buffer.from([0xfe, 0xfe, 0xff, 0xf3]), cookie, rtrans, Buffer.from([0x7f, 0xd6, 0xff, 0xf7]), aidInv, tail, Buffer.from([0xa8, 0x13, 0x3f, 0x57, 0xfe, 0x37])]);
        for (var i = 0; i < 5; i++) dev.sendRaw(p3, peer.host, peer.port);
      });
    }).then(function () {
      // drain the device's binding packets for a moment
      return sleep(800);
    }).then(function () {
      dev.inbox = [];
      var sess = new ptcp.Session(dev.sock, { address: peer.host, port: peer.port }, { log: log, trace: opts.trace });
      sess.sync();
      return sess.waitFor(function (b) { return b.equals(ptcp.SYNC); }, 6000).then(function () {
        sess.send(ptcp.command(0x19, sign));
        return sess.waitFor(function (b) { return b[0] === 0x1a; }, 6000);
      }).then(function () {
        sess.send(ptcp.command(0x1b));
        return sleep(300);
      }).then(function () {
        sess.start();
        sess.deviceLanIp = st.devLocal && st.devLocal.host;
        return { session: sess, mode: 'direct', info: st.info };
      }, function (e) { sess.removeAllListeners(); sess.closed = true; clearInterval(sess.timer); dev.sock.removeListener('message', sess._onMsg); throw e; });
    }, function (e) { throw new Error('device did not answer hole punching: ' + e.message); });
  }
}

// Try several clouds in order until one knows the serial.
function connectAny(opts) {
  var order = opts.cloud && opts.cloud !== 'auto' ? [opts.cloud] : ['instaon', 'easy4ip'];
  var errors = [];
  var log = opts.log || function () {};
  function next(i) {
    if (i >= order.length) return Promise.reject(new Error('InstaOn connection failed: ' + errors.join(' | ')));
    log('trying cloud ' + order[i]);
    return connect(Object.assign({}, opts, { cloud: order[i] })).then(function (r) { r.cloud = order[i]; return r; }, function (e) {
      errors.push(order[i] + ': ' + e.message);
      log('cloud ' + order[i] + ' failed: ' + e.message);
      return next(i + 1);
    });
  }
  return next(0);
}

module.exports = { connect: connect, connectAny: connectAny, CLOUDS: CLOUDS, parseXml: parseXml, parseResponse: parseResponse, deviceInfo: deviceInfo, ofb: ofb, passKey: passKey, invAddr: invAddr };

// ---------------------------------------------------------------------------
// Diagnostics: which host:port answers the cloud protocol, and what does it say?
var SCAN_HOSTS = ['instaonserver.com', 'www.instaonserver.com', 'p2p.instaonserver.com', 'orange.instaon.com', 'www.instaon.com', 'www.easy4ipcloud.com', 'p2p-tu.easy4ipcloud.com'];
var SCAN_PORTS = [8800, 8801, 8802, 8806, 8808, 8888, 8000, 8080, 80, 443, 9800, 9000, 1800, 18800, 12000, 15000];

function scan(opts) {
  var log = opts.log || function () {};
  var hosts = opts.hosts || SCAN_HOSTS, ports = opts.ports || SCAN_PORTS;
  var cloud = CLOUDS.instaon;
  var ep = new Endpoint(cloud, function () {});
  var results = { dns: {}, answers: [] };
  return ep.bind().then(function () {
    return Promise.all(hosts.map(function (h) {
      return resolveHost(h).then(function (ip) { results.dns[h] = ip; }, function (e) { results.dns[h] = 'no DNS (' + e.message.split(': ').pop() + ')'; });
    }));
  }).then(function () {
    var byAddr = {};
    hosts.forEach(function (h) {
      var ip = results.dns[h];
      if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return;
      ports.forEach(function (p) { byAddr[ip + ':' + p] = h + ':' + p; ep.request(ip, p, opts.serial ? '/online/p2psrv/' + opts.serial : '/probe/p2psrv'); });
    });
    ep.sock.removeAllListeners('message');
    ep.sock.on('message', function (msg, rinfo) {
      var r = parseResponse(msg);
      var name = byAddr[rinfo.address + ':' + rinfo.port] || (rinfo.address + ':' + rinfo.port);
      results.answers.push({ server: name, code: r.code, status: r.status, body: JSON.stringify(r.body).slice(0, 120) });
      log('answer from ' + name + ': ' + r.code + ' ' + r.status);
    });
    return sleep(opts.waitMs || 3500);
  }).then(function () { ep.close(); return results; }, function (e) { ep.close(); throw e; });
}

module.exports.scan = scan;
