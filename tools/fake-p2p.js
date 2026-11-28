#!/usr/bin/env node
'use strict';
// Simulated InstaOn / easy4ip cloud + device for testing the P2P client offline.
// Plays the main server, p2p server, relay, relay agent and the device; the device
// forwards tunnelled connections to tools/fake-dvr.js (RTSP 8554, HTTP 8080).
//   node tools/fake-p2p.js [--loss 0.05] [--auth] [--no-direct]
// Cloud main server listens on UDP 127.0.0.1:18800.

var dgram = require('dgram');
var net = require('net');
var crypto = require('crypto');
var ptcp = require('../webos/service/lib/p2p/ptcp');
var hs = require('../webos/service/lib/p2p/handshake');

function arg(n, d) { var i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : d; }
var LOSS = parseFloat(arg('loss', '0'));
var AUTH = process.argv.indexOf('--auth') > 0;
var NO_DIRECT = process.argv.indexOf('--no-direct') > 0;
var SERIAL = arg('serial', '2101011696002410');
var USER = 'admin', PASS = 'admin123';
var SALT = '5daf91fc5cfc1be8e081cfb08f792726';
var CLOUD = hs.CLOUDS.easy4ip;
var PORTS = { main: 18800, p2psrv: 18801, relay: 18802, agent: 18803, device: 18804 };
var FORWARD = { 80: 8080, 37777: +arg('dhip', 8777), 25001: +arg('sdk', 25101) };
FORWARD[+arg('rtsp-dev', 554)] = 8554; // DVR's RTSP port (installers sometimes move it)
var SIGN = crypto.randomBytes(16);
var log = function () { if (process.env.VERBOSE) console.log.apply(console, ['[fake-p2p]'].concat([].slice.call(arguments))); };

function sock(port) { var s = dgram.createSocket('udp4'); s.bind(port, '127.0.0.1'); return s; }
PORTS.relaydevice = 18805;  // device's PTCP socket in true-relay mode
PORTS.agentback = 18806;    // agent<->device link; device replies here
var S = {}; Object.keys(PORTS).forEach(function (k) { S[k] = sock(PORTS[k]); });
// device -> agentback -> client (close the relay loop)
S.agentback.on('message', function (msg) {
  if (relayClientAddr) S.agent.send(msg, relayClientAddr.port, relayClientAddr.address);
});

function reply(s, rinfo, code, status, body) {
  var txt = 'HTTP/1.1 ' + code + ' ' + status + '\r\nCSeq: 1\r\n' + (body ? 'Content-Length: ' + body.length + '\r\n' : '') + '\r\n' + (body || '');
  s.send(Buffer.from(txt), rinfo.port, rinfo.address);
}
function parseReq(msg) {
  var t = msg.toString('utf8'); var i = t.indexOf('\r\n\r\n');
  var head = t.slice(0, i), body = t.slice(i + 4);
  var lines = head.split('\r\n'); var rl = lines[0].split(' ');
  var h = {}; lines.slice(1).forEach(function (l) { var k = l.indexOf(':'); if (k > 0) h[l.slice(0, k).toLowerCase()] = l.slice(k + 1).trim(); });
  return { method: rl[0], path: rl[1], headers: h, body: body, xml: hs.parseXml(body) };
}
function checkWsse(req) {
  var x = req.headers['x-wsse'] || '';
  var g = function (k) { var m = new RegExp(k + '="([^"]*)"').exec(x); return m ? m[1] : ''; };
  var d = crypto.createHash('sha1').update(g('Nonce') + g('Created') + 'DHP2P:' + CLOUD.username + ':' + CLOUD.userkey).digest('base64');
  return g('Username') === CLOUD.username && d === g('PasswordDigest');
}

var pendingChannel = null; // { rinfo, laddr, nonce }
var agentClient = null;

S.main.on('message', function (msg, rinfo) {
  var r = parseReq(msg);
  if (!checkWsse(r)) return reply(S.main, rinfo, 401, 'Unauthorized');
  log('main', r.method, r.path);
  if (r.path === '/probe/p2psrv') return reply(S.main, rinfo, 200, 'OK');
  if (r.path === '/online/p2psrv/' + SERIAL) return reply(S.main, rinfo, 200, 'OK', '<body><US>127.0.0.1:' + PORTS.p2psrv + '</US></body>');
  if (r.path.indexOf('/online/p2psrv/') === 0) return reply(S.main, rinfo, 404, 'Not Found');
  if (r.path === '/online/relay') return reply(S.main, rinfo, 200, 'OK', '<body><Address>127.0.0.1:' + PORTS.relay + '</Address></body>');
  if (r.path === '/device/' + SERIAL + '/p2p-channel') {
    reply(S.main, rinfo, 100, 'Trying');
    if (AUTH) {
      if (!r.xml['body/DevAuth']) return setTimeout(function () { reply(S.main, rinfo, 403, 'Forbidden'); }, 200);
      var key = hs.passKey(USER, PASS, SALT);
      var nonce = r.xml['body/Nonce'];
      var mac = crypto.createHmac('sha256', key).update(nonce + r.xml['body/CreateDate'] + r.xml['body/LocalAddr']).digest('base64');
      if (mac !== r.xml['body/DevAuth']) return setTimeout(function () { reply(S.main, rinfo, 401, 'Bad DevAuth'); }, 200);
      var laddr = hs.ofb(key, nonce, Buffer.from(r.xml['body/LocalAddr'], 'base64')).toString();
      log('client local addr (decrypted)', laddr);
      var dn = 777123;
      var encLocal = hs.ofb(key, dn, Buffer.from('127.0.0.1:' + PORTS.device)).toString('base64');
      pendingChannel = { rinfo: rinfo, body: '<body><LocalAddr>' + encLocal + '</LocalAddr><Nonce>' + dn + '</Nonce><PubAddr>127.0.0.1:' + PORTS.device + '</PubAddr></body>' };
    } else {
      pendingChannel = { rinfo: rinfo, body: '<body><LocalAddr>127.0.0.1:' + PORTS.device + '</LocalAddr><PubAddr>127.0.0.1:' + PORTS.device + '</PubAddr></body>' };
    }
    return;
  }
  if (r.path === '/device/' + SERIAL + '/relay-channel') {
    // agent announces itself to the client
    if (agentClient) S.agent.send(Buffer.from('HTTP/1.1 200 OK\r\nCSeq: 1\r\n\r\nServer Nat Info!'), agentClient.port, agentClient.address);
    return;
  }
  reply(S.main, rinfo, 404, 'Not Found');
});

S.p2psrv.on('message', function (msg, rinfo) {
  var r = parseReq(msg);
  if (r.path.indexOf('/probe/device/') === 0) return reply(S.p2psrv, rinfo, 200, 'OK');
  if (r.path.indexOf('/info/device/') === 0) {
    var c = crypto.createCipheriv('aes-256-ofb', Buffer.from('kRjmsUB&ezmdGLL67H#$ojw@XflcaIaf'), Buffer.from('MydvJw*Iw1w&i^kk'));
    var info = Buffer.concat([c.update(JSON.stringify({ httpport: 80, privport: 37777, randsalt: SALT, rtspport: 554 })), c.final()]).toString('base64');
    return reply(S.p2psrv, rinfo, 200, 'OK', '<body><DevVersion>6.7.11</DevVersion><Info>' + info + '</Info></body>');
  }
});

S.relay.on('message', function (msg, rinfo) {
  var r = parseReq(msg);
  if (r.path === '/relay/agent') return reply(S.relay, rinfo, 200, 'OK', '<body><Token>tok123</Token><Agent>127.0.0.1:' + PORTS.agent + '</Agent></body>');
});

// ---- agent: text first, then PTCP (sign provider, or full relay when --no-direct) ----
var agentSess = null;
var TRUE_RELAY = process.argv.indexOf('--true-relay') > 0;
var relayClientAddr = null;   // client's addr as seen by the agent
var relayDeviceSess = null;   // device PTCP endpoint (true-relay mode)
S.agent.on('message', function (msg, rinfo) {
  if (msg.toString('latin1', 0, 4) === 'PTCP') {
    if (TRUE_RELAY) {
      // blind UDP relay: client<->agent<->device. Remember the client, forward to the device socket.
      if (!relayClientAddr || (rinfo.port === relayClientAddr.port && rinfo.address === relayClientAddr.address)) {
        relayClientAddr = rinfo;
        // forward client's PTCP to the device endpoint via the agentback link
        S.agentback.send(msg, PORTS.relaydevice, '127.0.0.1');
      }
    }
    return;
  }
  var r = parseReq(msg);
  if (r.path === '/relay/start/tok123') {
    agentClient = rinfo;
    relayClientAddr = rinfo;
    reply(S.agent, rinfo, 200, 'OK');
    if (pendingChannel) setTimeout(function () { reply(S.main, pendingChannel.rinfo, 200, 'OK', pendingChannel.body); }, 150);
    if (!TRUE_RELAY) {
      if (agentSess) agentSess.close2();
      agentSess = makeDeviceSession(S.agent, rinfo, true);
    } else if (!relayDeviceSess) {
      // device PTCP endpoint, reachable via the agent relay; its sign is served too
      relayDeviceSess = makeDeviceSession(S.relaydevice, { address: '127.0.0.1', port: PORTS.agentback }, true);
    }
  }
});

// ---- device ----
var punched = {}; // device sessions keyed by client address
S.device.on('message', function (msg, rinfo) {
  if (msg.toString('latin1', 0, 4) === 'PTCP') return;
  if (NO_DIRECT) return; // simulate a NAT that blocks hole punching
  if (msg[0] === 0xff && msg[1] === 0xfe && msg[2] === 0xff && msg[3] === 0xe7) {
    var resp = Buffer.concat([Buffer.from([0xfe, 0xfe, 0xff, 0xe7]), msg.slice(4, 8), crypto.randomBytes(12), Buffer.alloc(20, 0xff)]);
    S.device.send(resp, rinfo.port, rinfo.address);
    return;
  }
  if (msg[0] === 0xfe && msg[1] === 0xfe) {
    var k = rinfo.address + ':' + rinfo.port;
    if (!punched[k]) {
      punched[k] = makeDeviceSession(S.device, rinfo, false);
      for (var i = 0; i < 5; i++) S.device.send(Buffer.from([0xfe, 0xfe, 0xff, 0xfb, i]), rinfo.port, rinfo.address);
    }
  }
});

function makeDeviceSession(s, peer, isAgent) {
  var sess = new ptcp.Session(s, { address: peer.address, port: peer.port }, { log: log });
  sess.close2 = function () { sess.closed = true; clearInterval(sess.timer); s.removeListener('message', sess._onMsg); };
  sess.close = sess.close2;
  sess.on('error', function () {});
  if (LOSS > 0) {
    var raw = sess._raw.bind(sess);
    sess._raw = function (b) {
      if (Math.random() < LOSS) return;
      if (Math.random() < LOSS) { setTimeout(function () { raw(b); }, 30); return; } // reorder
      raw(b);
    };
    var onMsg = sess._onMsg;
    s.removeListener('message', onMsg);
    sess._onMsg = function (m, ri) { if (Math.random() < LOSS) return; onMsg(m, ri); };
    s.on('message', sess._onMsg);
  }
  sess.on('sync', function () { sess.sync(); });
  sess.on('command', function (b) {
    var t = b[0];
    if (t === 0x17 && isAgent) { sess.send(ptcp.command(0x18, SIGN)); return; }
    if (t === 0x19) {
      var ok = b.slice(12).equals(SIGN);
      log('device: sign ' + (ok ? 'OK' : 'BAD'));
      if (ok) sess.send(ptcp.command(0x1a)); return;
    }
    if (t === 0x1b) { sess.start(); return; }
    if (t === 0x11) {
      var realmId = b.readUInt32BE(4), port = b.readUInt32BE(12);
      var target = FORWARD[port];
      log('bind realm', realmId.toString(16), 'port', port);
      var r = sess.acceptRealm(realmId, port);
      if (!target) { r.confirm(); setTimeout(function () { r.end(); }, 6000); return; } // like the real DVR: CONN, silence, DISC
      var c = net.connect(target, '127.0.0.1', function () { r.confirm(); });
      c.on('data', function (d) { r.write(d); });
      c.on('close', function () { r.end(); });
      c.on('error', function () { r.end(); });
      r.on('data', function (d) { c.write(d); });
      r.on('close', function () { c.destroy(); });
    }
  });
  if (isAgent && NO_DIRECT) sess.start();
  return sess;
}

console.log('fake InstaOn cloud on udp 127.0.0.1:' + PORTS.main + ' serial ' + SERIAL + (AUTH ? ' (auth)' : '') + (NO_DIRECT ? ' (relay only)' : '') + (LOSS ? ' loss ' + LOSS : ''));
