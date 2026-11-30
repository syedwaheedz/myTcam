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

var VERSION = '1.5.2';
var MAX_BUFFERED = 4 * 1024 * 1024;

var MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css', '.png': 'image/png', '.json': 'application/json', '.svg': 'image/svg+xml' };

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
        var key = cfgKey(cfg);
        var token = Object.keys(sessions).filter(function (t) { return sessions[t].key === key; })[0];
        if (!token) {
          token = crypto.randomBytes(16).toString('hex');
          sessions[token] = p2p
            ? { key: key, p2p: new P2PTarget(cfg, log), lastUsed: Date.now() }
            : { key: key, device: new dahua.Device(cfg), lastUsed: Date.now() };
        }
        send(res, 200, { ok: true, token: token });
      }).catch(function (e) { send(res, 400, { ok: false, error: e.message }); });
    }

    if (p.indexOf('/api/') === 0) {
      var s = getSession(q.token);
      if (!s) return send(res, 403, { ok: false, error: 'unknown session' });
      return deviceOf(s).then(function (dev) { return route(dev); }, function (e) { fail(res, e); });
    }

    if (req.method === 'GET' && serveStatic(req, res, p)) return;
    send(res, 404, { ok: false, error: 'not found' });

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
      resolve({ server: server, port: server.address().port });
    });
  });
}

module.exports = { createServer: createServer, VERSION: VERSION };
