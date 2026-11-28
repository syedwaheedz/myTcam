'use strict';
// Local web UI: drag an .ipk onto the page and it is installed (and optionally launched) on your webOS screen.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ares = require('./ares');

const PUBLIC = path.join(__dirname, '..', 'public');
const UPLOAD_DIR = path.join(os.tmpdir(), 'mytshare-uploads');
const MAX_UPLOAD = 1024 * 1024 * 1024; // 1 GB

function send(res, status, body, type = 'application/json') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (d) => {
      data += d;
      if (data.length > 1e6) req.destroy();
    });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

// The browser sends the raw file as the request body, with its name in the X-Filename header.
function saveUpload(req) {
  return new Promise((resolve, reject) => {
    const name = path.basename(decodeURIComponent(req.headers['x-filename'] || 'app.ipk')).replace(/[^\w.@-]/g, '_');
    if (!name.toLowerCase().endsWith('.ipk')) return reject(new Error('Only .ipk files can be installed'));
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    const dest = path.join(UPLOAD_DIR, `${Date.now()}-${name}`);
    const out = fs.createWriteStream(dest);
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_UPLOAD) {
        req.destroy();
        out.destroy();
        fs.rm(dest, () => {});
        reject(new Error('File too large'));
      }
    });
    req.pipe(out);
    out.on('finish', () => resolve({ dest, name }));
    out.on('error', reject);
    req.on('error', reject);
  });
}

// Download an .ipk from a link (e.g. a GitHub release asset) so it can be installed without saving it first.
async function download(link) {
  let u;
  try { u = new URL(link); } catch (e) { throw new Error('Enter a full link starting with https://'); }
  if (!/^https?:$/.test(u.protocol)) throw new Error('Only http(s) links are supported');
  const res = await fetch(u, { redirect: 'follow' });
  if (!res.ok) throw new Error(`Download failed: ${res.status} ${res.statusText}`);
  const cd = res.headers.get('content-disposition') || '';
  const fromHeader = (cd.match(/filename\*?=(?:UTF-8'')?"?([^";]+)"?/i) || [])[1];
  const name = path.basename(decodeURIComponent(fromHeader || new URL(res.url).pathname)).replace(/[^\w.@-]/g, '_');
  if (!name.toLowerCase().endsWith('.ipk')) throw new Error(`The link does not point to an .ipk file (got "${name}")`);
  const len = Number(res.headers.get('content-length') || 0);
  if (len > MAX_UPLOAD) throw new Error('File too large');
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  const dest = path.join(UPLOAD_DIR, `${Date.now()}-${name}`);
  await fs.promises.writeFile(dest, Buffer.from(await res.arrayBuffer()));
  return { dest, name };
}

async function installAndClean(device, dest, name, launch) {
  try {
    const log = await ares.install(device, dest);
    const appId = await ares.appIdFromIpk(name);
    let launched = false;
    if (appId && launch) {
      await ares.launch(device, appId);
      launched = true;
    }
    return { ok: true, appId, launched, log };
  } finally {
    fs.rm(dest, () => {});
  }
}

const routes = {
  'GET /api/devices': async () => ares.listDevices(),
  'POST /api/devices': async (req) => ares.addDevice(await readJson(req)),
  'POST /api/devices/remove': async (req) => ares.removeDevice((await readJson(req)).name),
  'POST /api/devices/default': async (req) => ares.setDefault((await readJson(req)).name),
  'GET /api/info': async (req, url) => ({ info: await ares.deviceInfo(url.searchParams.get('device')) }),
  'GET /api/apps': async (req, url) => ares.listApps(url.searchParams.get('device')),
  'POST /api/install': async (req, url) => {
    const { dest, name } = await saveUpload(req);
    return installAndClean(url.searchParams.get('device'), dest, name, url.searchParams.get('launch') === '1');
  },
  'POST /api/install-url': async (req) => {
    const b = await readJson(req);
    const { dest, name } = await download(b.url);
    return installAndClean(b.device, dest, name, !!b.launch);
  },
  'POST /api/launch': async (req) => { const b = await readJson(req); return ares.launch(b.device, b.appId); },
  'POST /api/close': async (req) => { const b = await readJson(req); return ares.closeApp(b.device, b.appId); },
  'POST /api/uninstall': async (req) => { const b = await readJson(req); return ares.uninstall(b.device, b.appId); },
  'POST /api/extend': async (req) => ({ result: await ares.extendDevSession((await readJson(req)).device) }),
};

function createServer() {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const handler = routes[`${req.method} ${url.pathname}`];
    if (handler) {
      try {
        const result = await handler(req, url);
        send(res, 200, result === undefined ? { ok: true } : result);
      } catch (e) {
        send(res, 400, { error: e.message });
      }
      return;
    }
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      return send(res, 200, fs.readFileSync(path.join(PUBLIC, 'index.html')), 'text/html; charset=utf-8');
    }
    send(res, 404, { error: 'Not found' });
  });
}

function serve({ port = 8765, host = '127.0.0.1' } = {}) {
  const server = createServer();
  server.listen(port, host, () => {
    const shown = host === '0.0.0.0' ? 'localhost' : host;
    console.log(`myTShare is running at http://${shown}:${port}`);
    if (host === '0.0.0.0') console.log('Listening on all network interfaces: anyone on your LAN can install apps to your TV.');
  });
  return server;
}

module.exports = { serve, createServer };
