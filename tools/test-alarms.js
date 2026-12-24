#!/usr/bin/env node
'use strict';
// Tests for recorder alarms (lib/alarms.js and tools/alarm-listen.js). Needs nothing running:
// it starts its own fake HTTP event stream, tools/fake-p2p.js and tools/fake-dvrip.js.
//   node tools/test-alarms.js

var http = require('http');
var path = require('path');
var spawn = require('child_process').spawn;
var execFile = require('child_process').execFile;
var alarms = require('../webos/service/lib/alarms');
var dahua = require('../webos/service/lib/dahua');
var P2PTarget = require('../webos/service/lib/p2p/target');
var hs = require('../webos/service/lib/p2p/handshake');

var failures = 0;
function check(c, m) { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) failures++; }
function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
var kids = [];
function start(script, args) {
  var k = spawn(process.execPath, [path.join(__dirname, script)].concat(args || []), { stdio: process.env.VERBOSE ? 'inherit' : 'ignore' });
  kids.push(k);
  return k;
}
process.on('exit', function () { kids.forEach(function (k) { try { k.kill(); } catch (e) { /* ignore */ } }); });

// ---------- parsing ----------
(function () {
  var e = alarms.parseEventLine('Code=VideoMotion;action=Start;index=0\r\n');
  check(e && e.code === 'VideoMotion' && e.action === 'Start' && e.channel === 1 && e.label === 'Motion' && e.presence, 'parses a motion event (index 0 -> CAM 1)');
  e = alarms.parseEventLine('Code=CrossRegionDetection;action=Pulse;index=5;data={"Name":"Shutter;front","Object":{"ObjectType":"Human"}}');
  check(e && e.channel === 6 && e.data && e.data.Name === 'Shutter;front' && e.data.Object.ObjectType === 'Human', 'parses an intrusion event with JSON data containing ;');
  check(alarms.parseEventLine('Heartbeat') === null, 'heartbeat is not an alarm');
  check(alarms.label('SomethingNew') === 'SomethingNew', 'unknown code keeps its own name');

  var parts = [];
  var r = new alarms.PartReader('myboundary', function (b) { parts.push(b); });
  function part(b) { return '--myboundary\r\nContent-Type: text/plain\r\nContent-Length: ' + Buffer.byteLength(b) + '\r\n\r\n' + b + '\r\n'; }
  var stream = part('Code=VideoMotion;action=Start;index=2') + part('Heartbeat') + part('Code=VideoMotion;action=Stop;index=2;data={"Name":"Café"}');
  for (var i = 0; i < stream.length; i += 7) r.push(Buffer.from(stream.slice(i, i + 7)));
  var evs = parts.map(alarms.parseEventLine).filter(Boolean);
  check(parts.length === 3 && evs.length === 2 && evs[0].action === 'Start' && evs[1].action === 'Stop', 'multipart stream split into 7-byte chunks gives ' + evs.length + ' events and a heartbeat');

  var fr = alarms.jsonFrame(0x513ef1d3, 7, { method: 'eventManager.attach' });
  check(fr.head[0] === 0xf6 && fr.head.readUInt32LE(4) === fr.body.length && fr.head.readUInt32LE(24) === 0x513ef1d3, '0xf6 JSON frame header carries length and session');
})();

// ---------- same network: HTTP event stream ----------
function httpTest() {
  var hits = 0;
  var srv = http.createServer(function (req, res) {
    hits++;
    if (req.url.indexOf('/cgi-bin/eventManager.cgi?action=attach') !== 0) { res.writeHead(404); return res.end(); }
    if (!/^Digest /.test(req.headers.authorization || '') || req.headers['x-bad'] || srv.reject) {
      res.writeHead(401, { 'WWW-Authenticate': 'Digest realm="Login to FAKE", qop="auth", nonce="abc123", opaque="x"' });
      return res.end('Unauthorized');
    }
    res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=myboundary' });
    var n = 0;
    var t = setInterval(function () {
      n++;
      var body = n === 2 ? 'Heartbeat' : n === 3 ? 'Code=CrossLineDetection;action=Pulse;index=3;data={"Name":"Rule1"}' : 'Code=VideoMotion;action=' + (n === 1 ? 'Start' : 'Stop') + ';index=0';
      res.write('--myboundary\r\nContent-Type: text/plain\r\nContent-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body + '\r\n');
    }, 150);
    req.on('close', function () { clearInterval(t); });
  });
  return new Promise(function (resolve) { srv.listen(0, '127.0.0.1', resolve); }).then(function () {
    var port = srv.address().port;
    var dev = new dahua.Device({ host: '127.0.0.1', httpPort: port, user: 'admin', pass: 'admin123' });
    var src = new alarms.HttpAlarms(dev), got = [];
    src.on('alarm', function (e) { got.push(e); });
    src.start();
    return wait(1200).then(function () {
      src.stop();
      check(got.length >= 3 && got[0].label === 'Motion' && got.some(function (e) { return e.code === 'CrossLineDetection' && e.channel === 4; }),
        'Local IP: ' + got.length + ' alarms received over the HTTP event stream (digest login)');
      // wrong password: stop after one challenge, never hammer the recorder
      srv.reject = true; hits = 0;
      var bad = new alarms.HttpAlarms(new dahua.Device({ host: '127.0.0.1', httpPort: port, user: 'admin', pass: 'wrong' })), err = null;
      bad.on('error', function (e) { err = e; });
      bad.start();
      return wait(2500).then(function () {
        bad.stop();
        check(err && /Wrong username or password/.test(err.message) && hits === 2, 'Local IP: wrong password stops after ' + hits + ' requests (no retry loop)');
        srv.close();
      });
    });
  });
}

// ---------- InstaOn: fake cloud + fake SDK recorder ----------
function instaonTest() {
  start('fake-p2p.js');
  start('fake-dvrip.js', ['--port', '25101', '--alarm-every', '400']);
  var cloud = Object.assign({}, hs.CLOUDS.easy4ip, { server: '127.0.0.1', port: 18800 });
  var t = new P2PTarget({ serial: 'TESTINSTAON00001', user: 'admin', pass: 'admin123', cloud: 'instaon', cloudConfig: cloud });
  var src;
  return wait(800).then(function () { return t.getDvr(); }).then(function (d) {
    src = new alarms.DvripAlarms(d);
    var got = [];
    src.on('alarm', function (e) { got.push(e); });
    return src.start().then(function (r) {
      check(r.ok, 'InstaOn: recorder accepted eventManager.attach');
      return wait(2000);
    }).then(function () {
      src.stop();
      check(got.length >= 3 && got.every(function (e) { return e.channel === 3; }) && got.some(function (e) { return e.label === 'Person detected'; }),
        'InstaOn: ' + got.length + ' alarms received on camera 3 (motion and person)');
      t.close();
    });
  }).catch(function (e) { check(false, 'InstaOn: ' + e.message); try { t.close(); } catch (x) { /* ignore */ } });
}

// ---------- the command-line tool, end to end over InstaOn ----------
function cliTest() {
  var log = path.join(require('os').tmpdir(), 'alarm-listen-test.log');
  return new Promise(function (resolve) {
    execFile(process.execPath, [path.join(__dirname, 'alarm-listen.js'), 'TESTINSTAON00001', '--pass', 'admin123',
      '--server', '127.0.0.1:18800', '--minutes', '0.06', '--log', log], { timeout: 30000 }, function (err, out) {
      var txt = String(out || '');
      check(!err && /CAM 3\s+Motion started/.test(txt) && /alarm event\(s\)/.test(txt), 'alarm-listen.js prints alarms and a summary' + (err ? ' (' + err.message + ')' : ''));
      var logTxt = '';
      try { logTxt = require('fs').readFileSync(log, 'utf8'); } catch (e) { /* ignore */ }
      check(logTxt.length > 0 && logTxt.indexOf('admin123') < 0, 'alarm-listen.log is written and never contains the password');
      if (process.env.VERBOSE || err) console.log(txt);
      resolve();
    });
  });
}

httpTest().then(instaonTest).then(cliTest).then(function () {
  console.log(failures ? failures + ' FAILED' : 'all alarm tests passed');
  process.exit(failures ? 1 : 0);
});
