'use strict';
// Local HTTP + WebSocket bridge between the webOS app and Dahua / CP Plus recorders.

var http = require('http');
var fs = require('fs');
var path = require('path');
var crypto = require('crypto');
var urlMod = require('url');
var WebSocket = require('./ws');
var RtspClient = require('./rtsp').RtspClient;
var Remuxer = require('./remuxer');
var dahua = require('./dahua');
var P2PTarget = require('./p2p/target');
var p2pHandshake = require('./p2p/handshake');
var Watcher = require('./watch').Watcher;

var VERSION = '1.7.0';
var MAX_BUFFERED = 4 * 1024 * 1024;

var MIME = { '.mp4': 'video/mp4', '.jpg': 'image/jpeg', '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css', '.png': 'image/png', '.json': 'application/json', '.svg': 'image/svg+xml' };

// Verify RTSP works (used for P2P, where HTTP CGI is not available) and report the codec.
function rtspProbe(dev, channel) {
  return new Promise(function (resolve, reject) {
    var done = false;
    var c = new RtspClient({ url: dev.liveUrl(channel, 1), user: dev.user, pass: dev.pass, timeout: 20000 });
    function finish(err, meta) { if (done) return; done = true; try { c.close(); } catch (e) {} if (err) reject(err); else resolve(meta); }
    c.on('ready', function (r) { finish(null, { kind: r.kind }); });
    c.on('error', function (e) { finish(e); });
    c.on('close', function () { finish(new Error('RTSP closed before describe')); });
    setTimeout(function () { finish(new Error('RTSP did not respond over the tunnel')); }, 22000);
    c.start();
  });
}

function createServer(opts) {
  opts = opts || {};
  var sessions = {};
  var streams = 0;
  var log = opts.log || function () {};

  function cfgKey(c) { return [c.mode, c.serial, c.cloudServer, c.host, c.httpPort, c.rtspPort, c.user, c.pass].join('\u0000'); }

  // Turn what the app sends for a recorder into a connection config.
  function makeCfg(b) {
    var p2p = b.mode === 'p2p';
    if (p2p && !b.serial) throw new Error('serial number is required');
    if (!p2p && !b.host) throw new Error('host is required');
    var cfg = p2p
      ? { mode: 'p2p', serial: String(b.serial).trim().toUpperCase(), cloud: b.cloud || 'auto', cloudServer: b.cloudServer || '', user: b.user || 'admin', pass: b.pass || '' }
      : { mode: 'ip', host: String(b.host).trim(), httpPort: b.httpPort || 80, rtspPort: b.rtspPort || 554, user: b.user || 'admin', pass: b.pass || '' };
    if (p2p) cfg.trace = true;
    if (p2p && cfg.cloudServer) {
      var cs = String(cfg.cloudServer).trim().replace(/^\w+:\/\//, '');
      var ci = cs.lastIndexOf(':');
      cfg.cloudConfig = Object.assign({}, p2pHandshake.CLOUDS.instaon, { server: ci > 0 ? cs.slice(0, ci) : cs, port: ci > 0 ? parseInt(cs.slice(ci + 1), 10) : 8800 });
      cfg.cloud = 'custom';
    }
    if (p2p && opts.p2pCloudConfig) { cfg.cloudConfig = opts.p2pCloudConfig; cfg.cloud = 'custom'; } // tests
    return cfg;
  }

  // One connection per recorder, shared by the app's sessions and the alarm watcher
  // (one InstaOn tunnel and one recorder login, not one per screen).
  var targets = {};
  function targetFor(cfg) {
    var k = cfgKey(cfg);
    if (!targets[k]) targets[k] = new P2PTarget(cfg, log);
    return targets[k];
  }
  var devicesByKey = {};
  function deviceFor(cfg) {
    var k = cfgKey(cfg);
    if (!devicesByKey[k]) devicesByKey[k] = new dahua.Device(cfg);
    return devicesByKey[k];
  }

  var watcher = null;
  if (opts.dataDir) {
    try {
      watcher = new Watcher({ dataDir: opts.dataDir, log: log, targetFor: targetFor, deviceFor: deviceFor, notifyBase: opts.notifyBase });
    } catch (e) { log('alerts disabled: ' + e.message); watcher = null; }
  }

  // Every session resolves to a dahua.Device: directly by IP, or through an InstaOn tunnel.
  function deviceOf(s) {
    return s.p2p ? s.p2p.getDevice() : Promise.resolve(s.device);
  }

  function getSession(token) {
    var s = token && sessions[token];
    if (s) s.lastUsed = Date.now();
    return s || null;
  }

  setInterval(function () {
    var now = Date.now();
    Object.keys(sessions).forEach(function (t) {
      if (now - sessions[t].lastUsed > 12 * 3600 * 1000) delete sessions[t];
    });
  }, 600000).unref();

  function send(res, status, obj) {
    var body = Buffer.from(JSON.stringify(obj));
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': body.length, 'Cache-Control': 'no-store' });
    res.end(body);
  }

  function fail(res, err) {
    send(res, err && err.status === 401 ? 401 : 502, { ok: false, error: (err && err.message) || String(err) });
  }

  function readBody(req) {
    return new Promise(function (resolve, reject) {
      var chunks = [], size = 0;
      req.on('data', function (c) { size += c.length; if (size > 65536) { reject(new Error('body too large')); req.destroy(); } else chunks.push(c); });
      req.on('end', function () {
        try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { reject(e); }
      });
      req.on('error', reject);
    });
  }

  function serveStatic(req, res, pathname) {
    if (!opts.staticDir) return false;
    var rel = decodeURIComponent(pathname === '/' ? '/index.html' : pathname);
    var file = path.normalize(path.join(opts.staticDir, rel));
    if (file.indexOf(path.normalize(opts.staticDir)) !== 0) return false;
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return false;
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
    return true;
  }

  // Send a file, honouring Range requests so <video> can seek in clips.
  function serveFile(req, res, file) {
    var size = fs.statSync(file).size;
    var type = MIME[path.extname(file)] || 'application/octet-stream';
    var m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
    if (m) {
      var start = m[1] ? parseInt(m[1], 10) : Math.max(0, size - parseInt(m[2], 10));
      var end = m[1] && m[2] ? Math.min(parseInt(m[2], 10), size - 1) : size - 1;
      if (start >= size) { res.writeHead(416, { 'Content-Range': 'bytes */' + size }); return res.end(); }
      res.writeHead(206, { 'Content-Type': type, 'Content-Length': end - start + 1, 'Content-Range': 'bytes ' + start + '-' + end + '/' + size, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' });
      return fs.createReadStream(file, { start: start, end: end }).pipe(res);
    }
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': size, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  }

  var server = http.createServer(function (req, res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    var u = urlMod.parse(req.url, true);
    var q = u.query;
    var p = u.pathname;

    if (p === '/api/ping') return send(res, 200, { ok: true, version: VERSION, streams: streams });

    if (p === '/api/p2pscan') {
      return p2pHandshake.scan({ serial: q.serial ? String(q.serial).trim().toUpperCase() : '', log: log })
        .then(function (r) { send(res, 200, { ok: true, result: r }); }, function (e) { fail(res, e); });
    }

    if (p === '/api/session' && req.method === 'POST') {
      return readBody(req).then(function (b) {
        var cfg = makeCfg(b);
        var key = cfgKey(cfg);
        var token = Object.keys(sessions).filter(function (t) { return sessions[t].key === key; })[0];
        if (!token) {
          token = crypto.randomBytes(16).toString('hex');
          sessions[token] = cfg.mode === 'p2p'
            ? { key: key, p2p: targetFor(cfg), lastUsed: Date.now() }
            : { key: key, device: deviceFor(cfg), lastUsed: Date.now() };
        }
        send(res, 200, { ok: true, token: token });
      }).catch(function (e) { send(res, 400, { ok: false, error: e.message }); });
    }

    if (p.indexOf('/api/watch') === 0 || p.indexOf('/api/events') === 0) return watchRoute();

    if (p.indexOf('/api/') === 0) {
      var s = getSession(q.token);
      if (!s) return send(res, 403, { ok: false, error: 'unknown session' });
      return deviceOf(s).then(function (dev) { return route(dev); }, function (e) { fail(res, e); });
    }

    if (req.method === 'GET' && serveStatic(req, res, p)) return;
    send(res, 404, { ok: false, error: 'not found' });

    // ---------- alerts (no recorder session needed) ----------
    function watchRoute() {
      if (!watcher) return send(res, 503, { ok: false, error: 'Alerts are not available on this device (no storage).' });
      if (p === '/api/watch' && req.method === 'GET') return send(res, 200, { ok: true, status: watcher.status() });
      if (p === '/api/watch/recorders' && req.method === 'POST') {
        return readBody(req).then(function (b) {
          watcher.setRecorders((b.recorders || []).map(function (r) {
            return { id: r.id, name: r.name, channels: r.channels, cfg: makeCfg(r) };
          }));
          send(res, 200, { ok: true, status: watcher.status() });
        }).catch(function (e) { send(res, 400, { ok: false, error: e.message }); });
      }
      if (p === '/api/watch/rules' && req.method === 'POST') {
        return readBody(req).then(function (b) { send(res, 200, { ok: true, rules: watcher.setRules(b) }); })
          .catch(function (e) { send(res, 400, { ok: false, error: e.message }); });
      }
      if (p === '/api/watch/notify' && req.method === 'POST') {
        return readBody(req).then(function (b) { send(res, 200, { ok: true, notify: watcher.setNotify(b) }); })
          .catch(function (e) { send(res, 400, { ok: false, error: e.message }); });
      }
      if (p === '/api/watch/test' && req.method === 'POST') {
        return readBody(req).then(function (b) {
          var ev = watcher.test(b.recorderId, b.channel ? parseInt(b.channel, 10) : 0);
          send(res, 200, { ok: true, event: ev });
        }).catch(function (e) { send(res, 400, { ok: false, error: e.message }); });
      }
      if (p === '/api/events' && req.method === 'GET') {
        var n = Math.min(500, parseInt(q.limit || '100', 10) || 100);
        var list = q.alerts ? watcher.events.filter(function (e) { return e.alert; }) : watcher.events;
        return send(res, 200, { ok: true, events: list.slice(0, n), armed: watcher.status().armed });
      }
      if (p === '/api/events/clear' && req.method === 'POST') { watcher.clearEvents(); return send(res, 200, { ok: true }); }
      if (p === '/api/events/stream') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
        res.write('retry: 3000\n\n');
        var onEv = function (e) { res.write('event: event\ndata: ' + JSON.stringify(e) + '\n\n'); };
        var onUp = function (e) { res.write('event: update\ndata: ' + JSON.stringify(e) + '\n\n'); };
        var onSt = function (e) { res.write('event: status\ndata: ' + JSON.stringify(e) + '\n\n'); };
        watcher.on('event', onEv); watcher.on('event-update', onUp); watcher.on('status', onSt);
        var hb = setInterval(function () { res.write(': hb\n\n'); }, 25000);
        req.on('close', function () { clearInterval(hb); watcher.removeListener('event', onEv); watcher.removeListener('event-update', onUp); watcher.removeListener('status', onSt); });
        return;
      }
      if (p === '/api/events/clip' || p === '/api/events/snapshot') {
        var f = watcher.file(q.id, p === '/api/events/clip' ? '.mp4' : '.jpg');
        if (!f) return send(res, 404, { ok: false, error: 'not found' });
        return serveFile(req, res, f);
      }
      return send(res, 404, { ok: false, error: 'not found' });
    }

    function route(dev) {
      if (p === '/api/p2plog') {
        return send(res, 200, { ok: true, log: s.p2p ? s.p2p.fullLog() : [], via: s.p2p && s.p2p.via });
      }
      if (p === '/api/p2pprobe') {
        if (!s.p2p) return send(res, 400, { ok: false, error: 'not a P2P recorder' });
        return s.p2p.getDevice().then(function () {
          return s.p2p.probePorts();
        }).then(function (r) { send(res, 200, { ok: true, ports: r }); }, function (e) { fail(res, e); });
      }
      if (p === '/api/sdkdiag') {
        if (!s.p2p) return send(res, 400, { ok: false, error: 'not a P2P recorder' });
        return s.p2p.sdkDiag().then(function (r) { send(res, 200, { ok: true, result: r }); }, function (e) { fail(res, e); });
      }
      if (p === '/api/info') {
        // Over InstaOn the DVR is reached with the SDK protocol gCMOB uses (port 25001).
        if (dev.p2p) {
          return s.p2p.dvrInfo().then(function (info) { send(res, 200, { ok: true, info: info }); }, function (e) { fail(res, e); });
        }
        return dev.info().then(function (i) {
          if (dev.via) i.via = 'InstaOn ' + dev.via;
          send(res, 200, { ok: true, info: i });
        }, function (e) { fail(res, e); });
      }

      if (p === '/api/snapshot') {
        // Works over InstaOn too: the DVR's HTTP snapshot.cgi is reachable on the forwarded
        // port 80, which lets the grid show JPEG thumbnails (TVs can't render many live videos).
        return dev.snapshot(parseInt(q.ch || '1', 10)).then(function (r) {
          res.writeHead(200, { 'Content-Type': r.headers['content-type'] || 'image/jpeg', 'Content-Length': r.body.length, 'Cache-Control': 'no-store' });
          res.end(r.body);
        }, function (e) { fail(res, e); });
      }

      if (p === '/api/ptz') {
        if (dev.p2p) return send(res, 501, { ok: false, error: 'PTZ is not available over InstaOn.' });
        return dev.ptz(parseInt(q.ch || '1', 10), q.action, q.code, parseInt(q.speed || '4', 10))
          .then(function () { send(res, 200, { ok: true }); }, function (e) { fail(res, e); });
      }

      if (p === '/api/records') {
        if (dev.p2p) return send(res, 501, { ok: false, error: 'Recording search is not available over InstaOn; use Play by hour.' });
        var st = dahua.parseLocal(q.start), en = dahua.parseLocal(q.end);
        if (!st || !en) return send(res, 400, { ok: false, error: 'start/end required as YYYY-MM-DD HH:MM:SS' });
        return dev.findRecordings(parseInt(q.ch || '1', 10), st, en)
          .then(function (f) { send(res, 200, { ok: true, files: f }); }, function (e) { fail(res, e); });
      }
      return send(res, 404, { ok: false, error: 'not found' });
    }
  });

  server.on('upgrade', function (req, sock) {
    var u = urlMod.parse(req.url, true);
    if (u.pathname !== '/api/stream') { sock.destroy(); return; }
    var ws = WebSocket.upgrade(req, sock);
    if (!ws) return;
    var client = null;
    var started = false;
    streams++;
    ws.on('close', function () { streams--; if (client) client.close(); });
    ws.on('message', function (msg, binary) {
      if (binary || started) return;
      started = true;
      var cmd;
      try { cmd = JSON.parse(msg); } catch (e) { ws.sendText(JSON.stringify({ type: 'error', message: 'bad request' })); ws.close(); return; }
      var s = getSession(cmd.token);
      if (!s) { ws.sendText(JSON.stringify({ type: 'error', message: 'unknown session' })); ws.close(); return; }
      if (s.p2p) ws.sendText(JSON.stringify({ type: 'status', message: 'Connecting through InstaOn…' }));
      deviceOf(s).then(function (dev) { if (ws.open) startStream(dev, cmd); }, function (e) {
        ws.sendText(JSON.stringify({ type: 'error', message: e.message }));
        ws.close();
      });
    });

    function startStream(dev, cmd) {
      var ch = parseInt(cmd.ch || 1, 10);
      var rtspUrl;
      if (cmd.mode === 'playback') {
        var st = dahua.parseLocal(cmd.start), en = dahua.parseLocal(cmd.end);
        if (!st || !en) { ws.sendText(JSON.stringify({ type: 'error', message: 'playback needs start and end' })); ws.close(); return; }
        rtspUrl = dev.playbackUrl(ch, st, en);
      } else {
        rtspUrl = dev.liveUrl(ch, cmd.sub ? 1 : 0);
      }
      if (dev.openLive) {
        if (cmd.mode === 'playback') { ws.sendText(JSON.stringify({ type: 'error', message: 'Playback over InstaOn is not available yet; live view works.' })); ws.close(); return; }
        log('stream (InstaOn SDK) camera', ch, cmd.sub ? 'sub' : 'main');
        client = dev.openLive(ch, !!cmd.sub);
      } else {
        log('stream', rtspUrl);
        client = new RtspClient({ url: rtspUrl, user: dev.user, pass: dev.pass });
      }
      var waitKey = false;
      client.on('ready', function (r) {
        var mux = new Remuxer(r.kind, r.paramSets);
        mux.on('init', function (i) {
          ws.sendText(JSON.stringify({ type: 'init', codec: i.codec, width: i.width, height: i.height, kind: r.kind }));
          ws.sendBinary(i.data);
        });
        mux.on('segment', function (seg, key) {
          // Back-pressure: if the app can't keep up, skip to the next keyframe.
          if (ws.bufferedAmount() > MAX_BUFFERED) { waitKey = true; return; }
          if (waitKey && !key) return;
          waitKey = false;
          ws.sendBinary(seg);
        });
        client.on('au', function (au) {
          try { mux.push(au); } catch (e) { log('remux error', e.message); }
        });
        ws.sendText(JSON.stringify({ type: 'connected', kind: r.kind }));
      });
      // Audio (InstaOn SDK): G.711 can't go through MSE, so it rides its own channel —
      // a text "audio" descriptor, then raw G.711 frames each tagged with an "AUD1" marker
      // (no fMP4 box can start with those bytes), which the client decodes with Web Audio.
      client.on('audioReady', function (a) {
        ws.sendText(JSON.stringify({ type: 'audio', codec: a.codec, rate: a.rate, channels: a.channels }));
      });
      client.on('audio', function (a) {
        if (ws.bufferedAmount() > MAX_BUFFERED) return; // drop audio before video under back-pressure
        ws.sendBinary(Buffer.concat([Buffer.from('AUD1'), a.data]));
      });
      client.on('error', function (e) {
        log('rtsp error', e.message);
        ws.sendText(JSON.stringify({ type: 'error', message: e.message }));
      });
      client.on('close', function () {
        ws.sendText(JSON.stringify({ type: 'end' }));
        ws.close();
      });
      client.start();
    }
  });

  return new Promise(function (resolve, reject) {
    server.once('error', reject);
    server.listen(opts.port || 0, opts.host || '127.0.0.1', function () {
      if (watcher) watcher.start(); // only once the port is ours (a failed listen is retried)
      resolve({ server: server, port: server.address().port, watcher: watcher });
    });
  });
}

module.exports = { createServer: createServer, VERSION: VERSION };
