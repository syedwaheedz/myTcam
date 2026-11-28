#!/usr/bin/env node
'use strict';
// Test an InstaOn (Dahua P2P) connection to a recorder by serial number, end to end.
// Run it anywhere with Node.js, e.g. Termux on an Android phone (on mobile data or any Wi-Fi):
//
//   node tools/p2p-probe.js <SERIAL> --user admin --pass <password> [--cloud auto|instaon|easy4ip] [--relay] [-v]
//
// It prints each step, saves a snapshot to p2p-snapshot.jpg and writes a log to
// p2p-probe.log (the password is never written). Share the log if something fails.

var fs = require('fs');
var path = require('path');
var hs = require('../webos/service/lib/p2p/handshake');
var dahua = require('../webos/service/lib/dahua');
var RtspClient = require('../webos/service/lib/rtsp').RtspClient;
var net = require('net');

// Open one PTCP realm straight to a device port and send a minimal HTTP request,
// logging CONN and any bytes returned. Isolates 'realm never connects' from
// 'realm connects but device never answers'.
function rawRealmTest(session, port) {
  return new Promise(function (resolve) {
    var realm = session.openRealm(port, 15000);
    var gotConn = false, bytesIn = 0;
    var done = false;
    function finish(msg, good) {
      if (done) return; done = true;
      (good ? ok : bad)(msg);
      try { realm.end(); } catch (e) {}
      resolve();
    }
    realm.on('connect', function () {
      gotConn = true;
      ok('channel opened (device accepted the connection to port ' + port + ')');
      // a tiny HTTP request the DVR should answer with 401 + WWW-Authenticate
      realm.write(Buffer.from('GET /cgi-bin/magicBox.cgi?action=getSystemInfo HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n'));
    });
    realm.on('data', function (d) {
      bytesIn += d.length;
      if (bytesIn <= d.length) log('first bytes from DVR: ' + JSON.stringify(d.slice(0, 48).toString('latin1')));
    });
    realm.on('close', function () {
      if (bytesIn) finish(bytesIn + ' bytes returned by the DVR — tunnel data path works', true);
      else if (gotConn) finish('channel opened but the DVR sent no HTTP data (data path stalls here)', false);
    });
    realm.on('error', function (e) { finish('channel did not open: ' + e.message, false); });
    setTimeout(function () {
      if (bytesIn) finish(bytesIn + ' bytes returned by the DVR — tunnel data path works', true);
      else finish(gotConn ? 'channel opened but no DVR data within 15 s (data path stalls)' : 'channel never opened within 15 s', false);
    }, 16000);
  });
}

var args = process.argv.slice(2);
function opt(n, d) { var i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d; }
var serial = args.filter(function (a, i) { return !/^-/.test(a) && !/^--/.test(args[i - 1] || ''); })[0];
if (!serial) {
  console.log('usage: node tools/p2p-probe.js <SERIAL> --user admin --pass <password> [--cloud auto|instaon|easy4ip] [--relay] [-v]');
  process.exit(2);
}
var user = opt('user', 'admin'), pass = opt('pass', '');
var verbose = args.indexOf('-v') >= 0;
var logFile = path.resolve('p2p-probe.log');
var lines = [];
function log(s) {
  var line = new Date().toISOString().slice(11, 23) + ' ' + String(s).split(pass || '\u0000').join('***');
  lines.push(line);
  if (verbose) console.log('   ' + line);
  try { fs.writeFileSync(logFile, lines.join('\n') + '\n'); } catch (e) { /* ignore */ }
}
function step(s) { console.log('• ' + s); log('== ' + s); }
function ok(s) { console.log('  ✔ ' + s); log('OK ' + s); }
function bad(s) { console.log('  ✘ ' + s); log('FAIL ' + s); }

var conn = { serial: serial, user: user, pass: pass, cloud: opt('cloud', 'auto'), relay: args.indexOf('--relay') >= 0, log: log, trace: log };
var srv = opt('server', null); // testing against tools/fake-p2p.js
if (srv) { var p = srv.split(':'); conn.cloudConfig = Object.assign({}, hs.CLOUDS.easy4ip, { server: p[0], port: parseInt(p[1], 10) }); conn.cloud = 'instaon'; }

var t0 = Date.now();
var session;
step('Connecting to ' + serial + ' through the ' + (srv ? 'test' : conn.cloud) + ' cloud');
(srv ? hs.connect(conn).then(function (r) { r.cloud = 'test'; return r; }) : hs.connectAny(conn)).then(function (r) {
  session = r.session;
  ok('P2P tunnel up via ' + r.cloud + ' (' + r.mode + ') in ' + ((Date.now() - t0) / 1000).toFixed(1) + ' s');
  session.on('error', function (e) { bad('tunnel: ' + e.message); });
  step('Raw tunnel test: opening a channel to the DVR web port (80)');
  return rawRealmTest(session, 80).then(function () {
    return Promise.all([session.forward(80), session.forward(554)]);
  });
}).then(function (ports) {
  var dev = new dahua.Device({ host: '127.0.0.1', httpPort: ports[0], rtspPort: ports[1], user: user, pass: pass });
  step('Reading recorder info over the tunnel (HTTP)');
  return dev.info().then(function (info) {
    ok((info.deviceType || 'recorder') + ', ' + info.channels.length + ' cameras: ' + info.channels.map(function (c) { return c.name; }).join(', '));
  }, function (e) { bad('HTTP API: ' + e.message); }).then(function () {
    step('Snapshot of camera 1');
    return dev.snapshot(1).then(function (r) {
      fs.writeFileSync('p2p-snapshot.jpg', r.body);
      ok(r.body.length + ' bytes saved to p2p-snapshot.jpg');
    }, function (e) { bad('snapshot: ' + e.message); });
  }).then(function () {
    step('Live video, camera 1 sub stream (8 seconds)');
    return new Promise(function (resolve) {
      var c = new RtspClient({ url: dev.liveUrl(1, 1), user: user, pass: pass, timeout: 15000 });
      var frames = 0, bytes = 0, kind = '?', first = 0;
      c.on('ready', function (r) { kind = r.kind; ok('RTSP stream opened (' + kind + ')'); first = Date.now(); });
      c.on('au', function (au) { frames++; au.nalus.forEach(function (n) { bytes += n.length; }); });
      c.on('error', function (e) { bad('RTSP: ' + e.message); });
      c.start();
      setTimeout(function () {
        c.close();
        var secs = first ? (Date.now() - first) / 1000 : 0;
        if (frames) ok(frames + ' frames, ' + (secs ? (frames / secs).toFixed(1) : '?') + ' fps, ' + (bytes * 8 / 1000 / (secs || 1)).toFixed(0) + ' kbit/s');
        else bad('no video frames received');
        resolve();
      }, 9000);
    });
  });
}).catch(function (e) {
  bad(e.message);
}).then(function () {
  console.log('\nLog written to ' + logFile);
  if (session) session.close();
  setTimeout(function () { process.exit(0); }, 200);
});
