#!/usr/bin/env node
// myTcam dev server (no dependencies). Serves the app and either:
//   mock mode (default): a fake CP Plus/Dahua DVR implementing the documented CGI endpoints
//   proxy mode (--target http://DVR_IP[:port]): forwards /cgi-bin/* to a real DVR and adds CORS headers
//
// node tools/dvr-dev-server.js [--port 8090] [--host 127.0.0.1] [--channel-base 1] [--target http://192.168.1.108]
//                              [--allow-origin ORIGIN ...]   (e.g. "null" for a packaged webOS app on file://)
// Mock login (test values only): user "admin", password from MOCK_DVR_PASS or "mock-pass-123".
// Logs stay on this machine; credentials in query strings are masked and auth headers are never logged.

'use strict';

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const args = process.argv.slice(2);
function arg(name, fallback) {
  const i = args.indexOf('--' + name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

const PORT = parseInt(arg('port', '8090'), 10);
const HOST = arg('host', '127.0.0.1');
const TARGET = arg('target', '');
const CHANNEL_BASE = parseInt(arg('channel-base', '1'), 10) === 0 ? 0 : 1;
const CHANNELS = 16;
const USER = 'admin';
const PASS = process.env.MOCK_DVR_PASS || 'mock-pass-123';
const REALM = 'Login to MOCKDVR';
const ROOT = path.resolve(__dirname, '..');
const MEDIA = path.join(__dirname, 'mock-media');
const STATIC_ALLOW = /^\/(index\.html|appinfo\.json|icon\.png|largeIcon\.png|css\/[\w.-]+\.css|js\/[\w.-]+\.js)$/;
const MIME = { '.html': 'text/html', '.json': 'application/json', '.png': 'image/png', '.css': 'text/css', '.js': 'text/javascript' };

function redact(p) {
  return p.replace(/([?&](?:u|p|user|pass|password|loginuse|loginpas)=)[^&]*/gi, '$1***');
}

function log(req, status, note) {
  const t = new Date().toISOString().substring(11, 19);
  console.log(`${t} ${status} ${req.method} ${redact(req.url)}${note ? '  ' + note : ''}`);
}

const ALLOWED_ORIGINS = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]);
args.forEach((a, i) => { if (a === '--allow-origin' && args[i + 1]) ALLOWED_ORIGINS.add(args[i + 1]); });

// Only IP literals or localhost: a DNS name pointing here (DNS rebinding) is refused.
const HOST_OK = new RegExp(`^(localhost|\\d{1,3}(\\.\\d{1,3}){3}|\\[[0-9a-fA-F:.]+\\]):${PORT}$`);

function cors(req, res) {
  const origin = req.headers.origin;
  if (!origin || !ALLOWED_ORIGINS.has(origin)) return;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Headers', 'Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, PUT, OPTIONS');
  res.setHeader('Access-Control-Expose-Headers', 'WWW-Authenticate');
  res.setHeader('Vary', 'Origin');
}

function send(req, res, status, body, type) {
  res.writeHead(status, { 'Content-Type': type || 'text/plain' });
  res.end(body);
  log(req, status);
}

// ---------- static app ----------

function serveStatic(req, res, pathname) {
  if (pathname === '/') pathname = '/index.html';
  if (!STATIC_ALLOW.test(pathname)) return false;
  const file = path.join(ROOT, pathname);
  fs.readFile(file, (err, data) => {
    if (err) return send(req, res, 404, 'Not found');
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(data);
  });
  return true;
}

// ---------- digest auth (mock) ----------

const nonces = new Map();
const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');

const NONCE_TTL = 10 * 60 * 1000;

function challenge(req, res) {
  const now = Date.now();
  for (const [n, t] of nonces) if (now - t > NONCE_TTL) nonces.delete(n);
  while (nonces.size >= 1000) nonces.delete(nonces.keys().next().value);
  const nonce = crypto.randomBytes(16).toString('hex');
  nonces.set(nonce, now);
  res.writeHead(401, {
    'WWW-Authenticate': `Digest realm="${REALM}", qop="auth", nonce="${nonce}", opaque="${md5('mytcam')}"`,
    'Content-Type': 'text/plain'
  });
  res.end('Unauthorized');
  log(req, 401);
}

function authorized(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Digest ')) return false;
  const p = {};
  h.replace(/(\w+)=(?:"([^"]*)"|([^\s,]+))/g, (_, k, a, b) => { p[k] = a !== undefined ? a : b; });
  const issued = nonces.get(p.nonce);
  if (!issued || Date.now() - issued > NONCE_TTL) return false;
  if (p.username !== USER || p.uri !== req.url) return false;
  const ha1 = md5(`${USER}:${REALM}:${PASS}`);
  const ha2 = md5(`${req.method}:${p.uri}`);
  const expected = p.qop ? md5(`${ha1}:${p.nonce}:${p.nc}:${p.cnonce}:${p.qop}:${ha2}`) : md5(`${ha1}:${p.nonce}:${ha2}`);
  return expected === p.response;
}

// ---------- mock CGI ----------

function channelOf(q) {
  const raw = q.get('channel');
  if (raw === null) return 1;
  const n = parseInt(raw, 10) - CHANNEL_BASE + 1;
  return n >= 1 && n <= CHANNELS ? n : null;
}

function frameFile(ch) {
  const f = Math.floor(Date.now() / 200) % 6;
  return path.join(MEDIA, `ch${ch}_f${f}.jpg`);
}

const PRESETS = ['Gate', 'Driveway', 'Porch'];
const searches = new Map();
let nextObject = 1000;

function pad(n) { return String(n).padStart(2, '0'); }

function recordingsFor(cond) {
  const day = (cond.start || '').substring(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return [];
  const fromH = parseInt((cond.start || '').substring(11, 13), 10) || 0;
  const toH = Math.min(23, parseInt((cond.end || '').substring(11, 13), 10) || 23);
  const out = [];
  for (let h = fromH; h <= toH; h += 2) {
    out.push({ StartTime: `${day} ${pad(h)}:00:00`, EndTime: `${day} ${pad(h)}:59:59`, Flags: h % 4 ? 'Timing' : 'Event' });
  }
  return out;
}

function mockCgi(req, res, url) {
  const q = url.searchParams;
  const action = q.get('action');
  const name = url.pathname.replace('/cgi-bin/', '');

  if (name === 'magicBox.cgi') {
    if (action === 'getSystemInfo') return send(req, res, 200, 'deviceType=MOCK-DVR-16CH\nhardwareVersion=1.00\nprocessor=mock\nserialNumber=MOCK000000000000\nupdateSerial=MOCK\n');
    if (action === 'getDeviceType') return send(req, res, 200, 'type=MOCK-DVR-16CH\n');
    if (action === 'getVendor') return send(req, res, 200, 'vendor=Mock\n');
    return send(req, res, 400, 'Error');
  }

  if (name === 'configManager.cgi' && action === 'getConfig') {
    if (q.get('name') === 'ChannelTitle') {
      let body = '';
      for (let i = 0; i < CHANNELS; i++) body += `table.ChannelTitle[${i}].Name=Camera ${i + 1}\n`;
      return send(req, res, 200, body);
    }
    return send(req, res, 400, 'Error');
  }

  if (name === 'snapshot.cgi') {
    const ch = channelOf(q);
    if (!ch) return send(req, res, 400, 'Error');
    return fs.readFile(frameFile(ch), (err, data) => err ? send(req, res, 500, 'Error') : send(req, res, 200, data, 'image/jpeg'));
  }

  if (name === 'mjpg/video.cgi') {
    const ch = channelOf(q);
    if (!ch) return send(req, res, 400, 'Error');
    res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=myboundary' });
    log(req, 200, 'mjpeg stream opened');
    const timer = setInterval(() => {
      fs.readFile(frameFile(ch), (err, data) => {
        if (err || res.writableEnded) return;
        res.write(`--myboundary\r\nContent-Type: image/jpeg\r\nContent-Length: ${data.length}\r\n\r\n`);
        res.write(data);
        res.write('\r\n');
      });
    }, 200);
    req.on('close', () => clearInterval(timer));
    return;
  }

  if (name === 'ptz.cgi') {
    const ch = channelOf(q);
    if (!ch) return send(req, res, 400, 'Error');
    if (action === 'getPresets') {
      return send(req, res, 200, PRESETS.map((n, i) => `presets[${i}].Index=${i + 1}\npresets[${i}].Name=${n}\n`).join(''));
    }
    if (action === 'start' || action === 'stop') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('OK');
      return log(req, 200, `PTZ ch${ch} ${action} ${q.get('code')}`);
    }
    return send(req, res, 400, 'Error');
  }

  if (name === 'mediaFileFind.cgi') {
    if (action === 'factory.create') {
      const id = String(nextObject++);
      searches.set(id, {});
      return send(req, res, 200, `result=${id}\n`);
    }
    const obj = searches.get(q.get('object'));
    if (!obj) return send(req, res, 400, 'Error');
    if (action === 'findFile') {
      obj.channel = channelOf(new URLSearchParams({ channel: q.get('condition.Channel') || String(CHANNEL_BASE) }));
      obj.start = q.get('condition.StartTime');
      obj.end = q.get('condition.EndTime');
      return send(req, res, obj.channel ? 200 : 400, obj.channel ? 'OK' : 'Error');
    }
    if (action === 'findNextFile') {
      const items = recordingsFor(obj);
      let body = `found=${items.length}\n`;
      items.forEach((it, i) => {
        body += `items[${i}].Channel=${obj.channel - 1 + CHANNEL_BASE}\nitems[${i}].StartTime=${it.StartTime}\n` +
          `items[${i}].EndTime=${it.EndTime}\nitems[${i}].Type=dav\nitems[${i}].Flags[0]=${it.Flags}\n` +
          `items[${i}].Duration=3599\n`;
      });
      return send(req, res, 200, body);
    }
    if (action === 'close') return send(req, res, 200, 'OK');
    if (action === 'destroy') { searches.delete(q.get('object')); return send(req, res, 200, 'OK'); }
    return send(req, res, 400, 'Error');
  }

  return send(req, res, 404, 'Not found');
}

// ---------- proxy to real DVR ----------

function proxyCgi(req, res) {
  const target = new URL(TARGET);
  const headers = { Host: target.host };
  if (req.headers.authorization) headers.Authorization = req.headers.authorization;
  const upstream = http.request({
    hostname: target.hostname,
    port: target.port || 80,
    method: req.method,
    path: req.url,
    headers,
    timeout: 15000
  }, (up) => {
    const out = {};
    ['content-type', 'content-length', 'www-authenticate'].forEach((k) => { if (up.headers[k]) out[k] = up.headers[k]; });
    res.writeHead(up.statusCode, out);
    up.pipe(res);
    log(req, up.statusCode, 'proxied');
  });
  upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
  upstream.on('error', (e) => {
    if (!res.headersSent) send(req, res, 502, 'DVR unreachable: ' + e.message);
  });
  req.on('close', () => upstream.destroy());
  upstream.end();
}

// ---------- server ----------

http.createServer((req, res) => {
  if (!HOST_OK.test(req.headers.host || '')) return send(req, res, 421, 'Unexpected Host header');
  cors(req, res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const url = new URL(req.url, 'http://localhost');

  if (url.pathname.startsWith('/cgi-bin/')) {
    // Plain CGI names only, so encoded tricks like /cgi-bin/..%2fRPC2 never reach the DVR.
    if (!/^\/cgi-bin\/[A-Za-z0-9_]+(\/[A-Za-z0-9_]+)*\.cgi$/.test(url.pathname)) return send(req, res, 400, 'Error');
    if (TARGET) return proxyCgi(req, res);
    if (!authorized(req)) return challenge(req, res);
    return mockCgi(req, res, url);
  }
  if (req.method === 'GET' && serveStatic(req, res, url.pathname)) return;
  send(req, res, 404, 'Not found');
}).listen(PORT, HOST, () => {
  const mode = TARGET ? 'proxy to ' + new URL(TARGET).host : 'mock DVR (CGI channels start at ' + CHANNEL_BASE + ')';
  console.log(`myTcam dev server on http://${HOST}:${PORT}  ·  ${mode}`);
  if (!TARGET) console.log('In the app use host ' + HOST + ', port ' + PORT + ', user admin and the mock password from MOCK_DVR_PASS or the default in this file.');
});
