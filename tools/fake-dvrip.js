#!/usr/bin/env node
'use strict';
// Simulated DVR speaking the Dahua binary SDK protocol (as captured from gCMOB) for tests.
//   node tools/fake-dvrip.js [--port 25001] [--user admin] [--pass admin123] [--media file.dhav] [--alarm-every 1500]
// After an eventManager.attach (0xf6 JSON-RPC) it pushes a motion/person alarm on camera 3 every --alarm-every ms.
// Login formula used here: MD5(u:rnd:MD5(u:realm:p)) + MD5(u:rnd:gen1(p)).
var net = require('net'), crypto = require('crypto'), fs = require('fs');
var dv = require('../webos/service/lib/p2p/dvrip');
function arg(n, d) { var i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : d; }
var PORT = +arg('port', 25001), USER = arg('user', 'admin'), PASS = arg('pass', 'admin123'), MEDIA = arg('media', '');
var REALM = 'Login to 0123456789abcdef0123456789abcdef';
function M(s) { return crypto.createHash('md5').update(s).digest('hex').toUpperCase(); }
function expect(rnd) { return M(USER + ':' + rnd + ':' + M(USER + ':' + REALM + ':' + PASS)) + M(USER + ':' + rnd + ':' + dv.gen1(PASS)); }
if (process.argv.indexOf('--samples') > 0) { // print login samples for this formula, like the capture gives
  var out = []; for (var k = 0; k < 4; k++) { var r = String(100000 + k * 7919); out.push({ user: USER, realm: REALM, random: r, hash: expect(r) }); }
  console.log(JSON.stringify(out)); process.exit(0);
}
var media = MEDIA ? fs.readFileSync(MEDIA) : null;
var sessionId = 0x513ef1d3, nextConn = 560, pending = {};
function hdr(cmd, len) { var h = Buffer.alloc(32); h[0] = cmd; h[3] = 0x78; h.writeUInt32LE(len, 4); return h; }
function text(sock, o) { var b = Buffer.from(Object.keys(o).map(function (k) { return k + ':' + o[k]; }).join('\r\n') + '\r\n\r\n'); sock.write(Buffer.concat([hdr(0xf4, b.length), b])); }
net.createServer(function (sock) {
  var buf = Buffer.alloc(0), rnd = null, authed = false;
  sock.on('error', function () {});
  sock.on('data', function (d) {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 32) {
      var len = buf.readUInt32LE(4); if (buf.length < 32 + len) break;
      var h = buf.slice(0, 32), body = buf.slice(32, 32 + len); buf = buf.slice(32 + len);
      if (h[0] === 0xa0 && !len) { rnd = String(Math.floor(Math.random() * 1e9)); var ch = Buffer.from('Realm:' + REALM + '\r\nRandom:' + rnd + '\r\n\r\n'); var r = hdr(0xb0, ch.length); r[8] = 1; r[9] = 0x0e; sock.write(Buffer.concat([r, ch])); }
      else if (h[0] === 0xa0) { var ok = body.toString() === USER + '&&' + expect(rnd); var rr = hdr(0xb0, 0); rr[8] = ok ? 0 : 1; rr[9] = ok ? 8 : 1; if (ok) { rr.writeUInt32LE(sessionId, 16); authed = true; } sock.write(rr); console.log('login ' + (ok ? 'OK' : 'REJECTED')); }
      else if (h[0] === 0xa8 && authed) { var n = []; for (var i = 1; i <= 16; i++) n.push('CAM ' + i); var nb = Buffer.from(n.join('&&')); sock.write(Buffer.concat([hdr(0xb8, nb.length), nb])); }
      else if (h[0] === 0xa1) sock.write(hdr(0xb1, 0));
      else if (h[0] === 0xf6 && authed) { // JSON-RPC: alarm subscription (see lib/alarms.js)
        var rq = JSON.parse(body.toString());
        var rp = Buffer.from(JSON.stringify({ id: rq.id, result: rq.method === 'eventManager.attach' || rq.method === 'eventManager.detach', params: null, session: sessionId }));
        sock.write(Buffer.concat([hdr(0xf6, rp.length), rp]));
        if (rq.method === 'eventManager.attach' && !sock.alarmTimer) {
          console.log('alarms attached');
          var n = 0;
          sock.alarmTimer = setInterval(function () {
            if (sock.destroyed) { clearInterval(sock.alarmTimer); return; }
            n++;
            var list = n % 3 === 0 ? [{ Code: 'SmartMotionHuman', Action: 'Pulse', Index: 2, Data: { Object: { Rect: [1, 2, 3, 4] } } }]
              : [{ Code: 'VideoMotion', Action: n % 3 === 1 ? 'Start' : 'Stop', Index: 2 }];
            var ev = Buffer.from(JSON.stringify({ method: 'client.notifyEventStream', params: { SID: 513, eventList: list }, session: sessionId }));
            sock.write(Buffer.concat([hdr(0xf6, ev.length), ev]));
          }, +arg('alarm-every', 1500));
        }
      }
      else if (h[0] === 0xf4) {
        var o = dv.parseText(body);
        if (o.ParameterName === 'Dahua.Device.Network.ControlConnection.Passive' && authed) { var id = nextConn++; pending[id] = null; text(sock, { TransactionID: o.TransactionID, Method: 'AddObjectResponse', ParameterName: o.ParameterName, FaultCode: 'OK', IP: '0.0.0.0', Port: 0, ConnectionID: id }); }
        else if (o.ParameterName === 'Dahua.Device.Network.ControlConnection.AckSubChannel') { var good = +o.SessionID === sessionId && o.ConnectionID in pending; if (good) pending[o.ConnectionID] = sock; text(sock, { TransactionID: o.TransactionID, Method: 'GetParameterNamesResponse', ParameterName: o.ParameterName, SessionID: o.SessionID, ConnectionID: o.ConnectionID, FaultCode: good ? 'OK' : 'Failed' }); }
        else if (o.ParameterName === 'Dahua.Device.Network.Monitor.General' && authed) {
          var subSock = pending[o.ConnectionID];
          text(sock, { TransactionID: o.TransactionID, Method: 'GetParameterNamesResponse', ParameterName: o.ParameterName, FaultCode: subSock ? 'OK' : 'Failed' });
          if (subSock && o.state === '1' && media) { console.log('streaming channel ' + o.channel + ' on ' + o.ConnectionID); var off = 0; (function pump() { if (off >= media.length || subSock.destroyed) return; var chunk = media.slice(off, off + 32768); off += chunk.length; var mh = hdr(0xbc, chunk.length); mh[3] = 0; subSock.write(Buffer.concat([mh, chunk])); setTimeout(pump, 20); })(); }
        }
      }
    }
  });
}).listen(PORT, '127.0.0.1', function () { console.log('fake DVRIP on ' + PORT); });
