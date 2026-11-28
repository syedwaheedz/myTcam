'use strict';
// Thin promise wrappers around LG's official webOS CLI (ares-*), installed as a dependency.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const https = require('https');

const BIN_DIR = path.join(__dirname, '..', 'node_modules', '.bin');

function bin(name) {
  const local = path.join(BIN_DIR, process.platform === 'win32' ? `${name}.cmd` : name);
  return fs.existsSync(local) ? local : name; // fall back to a globally installed CLI
}

function run(name, args, { input, timeoutMs = 180000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin(name), args, { shell: process.platform === 'win32' });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`${name} timed out`));
    }, timeoutMs);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(`Could not run ${name}: ${e.message}. Did you run "npm install"?`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const text = (out + err).trim();
      // ares tools sometimes exit 0 while printing an error line
      if (code !== 0 || /^\s*ares-[\w-]+: ERR!/m.test(text)) {
        reject(new Error(text || `${name} exited with code ${code}`));
      } else {
        resolve(out.trim());
      }
    });
    if (input !== undefined) {
      child.stdin.write(input);
      child.stdin.end();
    }
  });
}

const dev = (device) => (device ? ['-d', device] : []);

async function listDevices() {
  const raw = await run('ares-setup-device', ['-F']);
  const start = raw.indexOf('[');
  const list = JSON.parse(start >= 0 ? raw.slice(start) : '[]');
  return list.map((d) => ({
    name: d.name,
    host: d.deviceinfo && d.deviceinfo.ip,
    port: d.deviceinfo && d.deviceinfo.port,
    isDefault: !!d.default,
    description: d.details && d.details.description,
  }));
}

// Pair a TV running the Developer Mode app: register it, then fetch its ssh key using the passphrase shown on screen.
async function addDevice({ name, host, passphrase }) {
  if (!/^[\w.-]+$/.test(name || '')) throw new Error('Device name may only contain letters, numbers, ".", "_" and "-"');
  if (!/^[\w.:-]+$/.test(host || '')) throw new Error('Invalid IP address');
  if (!/^[A-Za-z0-9]{6}$/.test(passphrase || '')) throw new Error('Passphrase is the 6-character code shown in the Developer Mode app');
  const existing = (await listDevices()).some((d) => d.name === name);
  if (existing) await run('ares-setup-device', ['-r', name]);
  await run('ares-setup-device', [
    '-a', name,
    '-i', `host=${host}`,
    '-i', 'port=9922',
    '-i', 'username=prisoner',
    '-i', `description=${name}`,
  ]);
  try {
    await run('ares-novacom', ['-d', name, '--getkey'], { input: passphrase + '\n', timeoutMs: 30000 });
  } catch (e) {
    await run('ares-setup-device', ['-r', name]).catch(() => {});
    throw new Error(`${e.message}\nCheck that the screen is on, the Developer Mode app is open with "Key Server" ON, and the IP is correct.`);
  }
  return { name, host };
}

const removeDevice = (name) => run('ares-setup-device', ['-r', name]);
const setDefault = (name) => run('ares-setup-device', ['-f', name]);

async function listApps(device) {
  const raw = await run('ares-install', [...dev(device), '-l']);
  return raw.split('\n').map((s) => s.trim()).filter((s) => s && !/^ares-/.test(s));
}

async function appIdFromIpk(ipkPath) {
  // IPK file names produced by ares-package are "<appid>_<version>_<arch>.ipk"
  const m = path.basename(ipkPath).match(/^(.+?)_\d[\w.]*_\w+\.ipk$/i);
  return m ? m[1] : null;
}

const install = (device, ipkPath) => run('ares-install', [...dev(device), ipkPath], { timeoutMs: 600000 });
const uninstall = (device, appId) => run('ares-install', [...dev(device), '-r', appId]);
const launch = (device, appId) => run('ares-launch', [...dev(device), appId]);
const closeApp = (device, appId) => run('ares-launch', [...dev(device), '-c', appId]);

async function packageApp(srcDir, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const before = new Set(fs.readdirSync(outDir));
  await run('ares-package', ['-o', outDir, srcDir]);
  const ipk = fs.readdirSync(outDir).find((f) => f.endsWith('.ipk') && !before.has(f))
    || fs.readdirSync(outDir).filter((f) => f.endsWith('.ipk')).sort().pop();
  if (!ipk) throw new Error('ares-package did not produce an .ipk');
  return path.join(outDir, ipk);
}

async function deviceInfo(device) {
  return run('ares-device', [...dev(device), '-i'], { timeoutMs: 20000 });
}

// The Developer Mode session expires after ~50 hours. LG's Developer Mode app refreshes it by calling this
// endpoint with the session token stored on the TV; we do the same so you don't have to open the app.
async function extendDevSession(device) {
  const token = (await run('ares-novacom', [...dev(device), '--run', 'cat /var/luna/preferences/devmode_enabled'], { timeoutMs: 20000 })).trim();
  if (!/^[A-Za-z0-9]+$/.test(token)) throw new Error('Could not read the Developer Mode session token from the device');
  const url = `https://developer.lge.com/secure/ResetDevModeSession.dev?sessionToken=${token}`;
  const body = await new Promise((resolve, reject) => {
    https.get(url, (res) => {
      let data = '';
      res.on('data', (d) => (data += d));
      res.on('end', () => (res.statusCode === 200 ? resolve(data) : reject(new Error(`LG server returned ${res.statusCode}`))));
    }).on('error', reject);
  });
  return body.trim();
}

module.exports = {
  run, listDevices, addDevice, removeDevice, setDefault, listApps, appIdFromIpk,
  install, uninstall, launch, closeApp, packageApp, deviceInfo, extendDevSession,
};
