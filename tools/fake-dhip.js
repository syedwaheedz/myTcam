#!/usr/bin/env node
'use strict';
// Fake Dahua SDK (DHIP) service for tests: 2-step challenge/response login.
//   node tools/fake-dhip.js [--port 8777] [--user admin] [--pass admin123]
var net = require('net'), crypto = require('crypto');
var dhip = require('../webos/service/lib/p2p/dhip');
function arg(n, d) { var i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : d; }
var PORT = +arg('port', 8777), USER = arg('user', 'admin'), PASS = arg('pass', 'admin123');
var REALM = 'Login to TEST', RANDOM = String(Date.now() % 1e9);
var expect = dhip.dahuaHash(USER, PASS, REALM, RANDOM);
function frame(s, id, o) { var b = Buffer.from(JSON.stringify(o)); return Buffer.concat([dhip.header(s, id, b.length), b]); }
net.createServer(function (sock) {
  var buf = Buffer.alloc(0), session = 0;
  sock.on('error', function () {});
  sock.on('data', function (d) {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 32) {
      var bl = buf.readUInt32LE(16); if (buf.length < 32 + bl) break;
      var m = JSON.parse(buf.slice(32, 32 + bl).toString()); buf = buf.slice(32 + bl);
      if (m.method === 'global.login' && !m.params.password) { session = 0x1234abcd; sock.write(frame(session, m.id, { id: m.id, session: session, error: { code: 268632079 }, params: { realm: REALM, random: RANDOM, encryption: 'Default' } })); }
      else if (m.method === 'global.login') { var ok = m.params.password === expect; sock.write(frame(session, m.id, { id: m.id, session: session, result: ok, params: ok ? { keepAliveInterval: 60 } : {} })); }
      else if (m.method === 'magicBox.getSystemInfo') sock.write(frame(session, m.id, { id: m.id, session: session, result: true, params: { deviceType: 'FAKE-NVR-16', serialNumber: 'FAKE' } }));
      else sock.write(frame(session, m.id, { id: m.id, session: session, result: true }));
    }
  });
}).listen(PORT, '127.0.0.1', function () { console.log('fake DHIP on ' + PORT); });
