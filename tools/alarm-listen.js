#!/usr/bin/env node
'use strict';
// Listen for the recorder's own alarms (motion, intrusion, tripwire, person detected...)
// and print each one as it happens. It only listens: it never calls or messages anyone.
//
// InstaOn (from anywhere, e.g. Termux on an Android phone):
//   node tools/alarm-listen.js <SERIAL> --user admin --pass '<password>' [--minutes 15]
// Same network as the recorder (Local IP mode):
//   node tools/alarm-listen.js --ip 192.168.1.108 --user admin --pass '<password>' [--http-port 80]
//
// Options: --minutes N  stop after N minutes (default: run until Ctrl+C)
//          --json       also print each alarm as one JSON line
//          -v           show the whole exchange with the recorder
// It writes alarm-listen.log next to where you run it (the password is never written).
// Share that log if no alarms show up.
//
// Logs in to the recorder ONCE. A rejected login is never retried, so a wrong password
// can't lock the recorder's account.

var fs = require('fs');
var path = require('path');
var alarms = require('../webos/service/lib/alarms');
var dahua = require('../webos/service/lib/dahua');
var P2PTarget = require('../webos/service/lib/p2p/target');
var hs = require('../webos/service/lib/p2p/handshake');

var args = process.argv.slice(2);
function opt(n, d) { var i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d; }
function flag(n) { return args.indexOf(n) >= 0; }
var serial = args.filter(function (a, i) { return !/^-/.test(a) && !/^--/.test(args[i - 1] || ''); })[0];
var ip = opt('ip', null);
if (!serial && !ip) {
  console.log('usage: node tools/alarm-listen.js <SERIAL> --user admin --pass <password> [--minutes 15] [--json] [-v]');
  console.log('   or: node tools/alarm-listen.js --ip <recorder IP> --user admin --pass <password> [--http-port 80]');
  process.exit(2);
}
var user = opt('user', 'admin'), pass = opt('pass', '');
var minutes = parseFloat(opt('minutes', '0')) || 0;
var verbose = flag('-v'), asJson = flag('--json');

var logFile = path.resolve(opt('log', 'alarm-listen.log'));
var lines = [];
function log(s) {
  var line = new Date().toISOString().slice(11, 23) + ' ' + String(s).split(pass || '\u0000').join('***');
  lines.push(line);
  if (lines.length > 5000) lines.shift();
  if (verbose) console.log('   ' + line);
  try { fs.writeFileSync(logFile, lines.join('\n') + '\n'); } catch (e) { /* ignore */ }
}
function step(s) { console.log('• ' + s); log('== ' + s); }
function ok(s) { console.log('  ✔ ' + s); log('OK ' + s); }
function bad(s) { console.log('  ✘ ' + s); log('FAIL ' + s); }

var names = [];
var counts = {}, total = 0, started = Date.now();
function clock(d) { return d.toTimeString().slice(0, 8); }
function show(ev) {
  total++;
  counts[ev.label] = (counts[ev.label] || 0) + 1;
  var cam = ev.channel ? 'CAM ' + ev.channel + (names[ev.channel - 1] && names[ev.channel - 1] !== 'CAM ' + ev.channel ? ' (' + names[ev.channel - 1] + ')' : '') : 'Recorder';
  var what = ev.label + (ev.action === 'Start' ? ' started' : ev.action === 'Stop' ? ' stopped' : '');
  console.log(clock(ev.at) + '  ' + cam + '  ' + what);
  log('ALARM ' + JSON.stringify(ev));
  if (asJson) console.log(JSON.stringify(ev));
}

var source = null, target = null;
function finish(code) {
  console.log('');
  var mins = ((Date.now() - started) / 60000).toFixed(1);
  if (total) {
    console.log(total + ' alarm event(s) in ' + mins + ' min:');
    Object.keys(counts).forEach(function (k) { console.log('  ' + k + ': ' + counts[k]); });
  } else {
    console.log('No alarms in ' + mins + ' min.');
  }
  console.log('Log written to ' + logFile);
  try { if (source) source.stop(); } catch (e) { /* ignore */ }
  setTimeout(function () { try { if (target) target.close(); } catch (e) { /* ignore */ } process.exit(code || 0); }, 400);
}
process.on('SIGINT', function () { finish(0); });

var quietTimer = null;
function watchQuiet() {
  // A hint after 2 quiet minutes, so a silent run isn't mistaken for a broken one.
  quietTimer = setTimeout(function () {
    if (!total) console.log('  (No alarms yet. Walk in front of a camera that has motion detection switched on in the recorder: Main Menu → Event → Video Detect.)');
  }, 120000);
  if (quietTimer.unref) quietTimer.unref();
}
function startTimer() {
  if (minutes > 0) setTimeout(function () { finish(0); }, minutes * 60000);
  watchQuiet();
}

if (ip) {
  // ---------- same network: HTTP event stream ----------
  var dev = new dahua.Device({ host: ip, httpPort: opt('http-port', 80), user: user, pass: pass });
  step('Reading recorder info from ' + ip);
  dev.info().then(function (info) {
    names = info.channels.map(function (c) { return c.name; });
    ok((info.deviceType || 'recorder') + ', ' + info.channels.length + ' cameras');
  }, function (e) {
    if (e.status === 401) { bad('Wrong username or password'); finish(1); throw e; }
    bad('recorder info: ' + e.message + ' (carrying on)');
  }).then(function () {
    step('Subscribing to alarms (HTTP event stream)');
    source = new alarms.HttpAlarms(dev, { trace: log });
    source.on('subscribed', function () { ok('Listening. Alarms will show below as they happen. Ctrl+C to stop.'); });
    source.on('alarm', show);
    source.on('disconnected', function (e) { bad('stream dropped (' + e.message + '), reconnecting'); });
    source.on('error', function (e) { bad(e.message); finish(1); });
    source.start();
    startTimer();
  }).catch(function () {});
} else {
  // ---------- InstaOn ----------
  var cfg = { serial: serial, user: user, pass: pass, cloud: opt('cloud', 'auto') };
  var srv = opt('server', null); // testing against tools/fake-p2p.js
  if (srv) { var p = srv.split(':'); cfg.cloudConfig = Object.assign({}, hs.CLOUDS.easy4ip, { server: p[0], port: parseInt(p[1], 10) }); cfg.cloud = 'instaon'; }
  target = new P2PTarget(cfg, log);
  step('Connecting to ' + serial + ' through InstaOn');
  target.getDevice().then(function () {
    ok('Tunnel up (' + target.via + ')');
    step('Logging in to the recorder (once)');
    return target.getDvr();
  }).then(function (d) {
    ok('Logged in');
    return d.channelNames().then(function (n) {
      if (n) { names = n; ok(n.length + ' cameras: ' + n.slice(0, 4).join(', ') + (n.length > 4 ? ', …' : '')); }
      return d;
    });
  }).then(function (d) {
    step('Asking the recorder to send its alarms');
    source = new alarms.DvripAlarms(d, { trace: log });
    source.on('alarm', show);
    source.on('disconnected', function () { bad('connection to the recorder closed'); finish(1); });
    source.on('rawframe', function (f) { if (!verbose) log('(raw frame 0x' + f.cmd.toString(16) + ' noted above)'); });
    return source.start().then(function (r) {
      if (r.ok) ok('Listening. Alarms will show below as they happen. Ctrl+C to stop.');
      else {
        bad('The recorder did not accept the alarm request: ' + JSON.stringify(r.reply.error || r.reply).slice(0, 200));
        console.log('  Still listening for 2 minutes in case it sends alarms another way. Share alarm-listen.log afterwards.');
        if (!minutes) minutes = 2;
      }
      startTimer();
    }, function (e) {
      bad('No answer to the alarm request (' + e.message + ').');
      console.log('  This recorder may want alarms asked for another way over InstaOn. Still listening for 2 minutes;');
      console.log('  trigger motion on a camera, then share alarm-listen.log so the next step can be built from it.');
      if (!minutes) minutes = 2;
      startTimer();
    });
  }).catch(function (e) {
    bad(e.message);
    finish(1);
  });
}
