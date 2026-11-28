#!/usr/bin/env node
// Find which port a CP Plus / Dahua DVR answers RTSP on. Installers often move it off 554,
// which makes live view "silently fail". This probe is credential-free, so there is no
// lockout risk: it sends an unauthenticated RTSP OPTIONS and reads only the first status line.
//
//   node tools/find-rtsp-port.js <host> [extra-port ...]
//
// Prints each open port classified as RTSP / HTTP / other, and the first RTSP port to use
// in proxy/go2rtc.yaml (rtsp://user:pass@host:<port>/cam/realmonitor?channel=1&subtype=0).

'use strict';

const net = require('net');

const host = process.argv[2];
if (!host) {
  console.error('Usage: node tools/find-rtsp-port.js <host> [extra-port ...]');
  process.exit(1);
}
const extra = process.argv.slice(3).map(Number).filter((n) => n > 0 && n < 65536);
const PORTS = [554, 25004, 25554, 25003, 25002, 25005, 25000, 25006, 25007, 25008,
  25009, 25010, 8554, 5554, 10554, 7070, 80, 8080, 25080, 37778, 9000].concat(extra);
const TIMEOUT = 2500;

function probe(port) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let data = '';
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve({ port, result });
    };
    sock.setTimeout(TIMEOUT);
    sock.on('timeout', () => finish(data ? 'other (no reply)' : 'closed/filtered'));
    sock.on('error', () => finish('closed'));
    sock.on('data', (chunk) => {
      data += chunk.toString('latin1');
      const line = data.split('\r\n')[0];
      if (/^RTSP\//.test(line)) finish('RTSP  ← ' + line.trim());
      else if (/^HTTP\//.test(line)) finish('HTTP  (' + line.trim() + ')');
      else if (data.length > 200) finish('other');
    });
    sock.connect(port, host, () => {
      sock.write(`OPTIONS rtsp://${host}:${port}/ RTSP/1.0\r\nCSeq: 1\r\nUser-Agent: myTcam\r\n\r\n`);
    });
  });
}

(async function () {
  console.log(`Probing ${host} on ${PORTS.length} ports (credential-free RTSP OPTIONS)...\n`);
  const results = [];
  // small concurrency so a long filtered list does not take forever
  for (let i = 0; i < PORTS.length; i += 6) {
    const batch = await Promise.all(PORTS.slice(i, i + 6).map(probe));
    batch.forEach((r) => { if (!/^closed/.test(r.result)) results.push(r); });
  }
  if (!results.length) {
    console.log('No ports answered. Check the host is reachable and RTSP is enabled on the DVR.');
    return;
  }
  results.sort((a, b) => a.port - b.port).forEach((r) => console.log(`  ${String(r.port).padEnd(6)} ${r.result}`));
  const rtsp = results.filter((r) => r.result.startsWith('RTSP')).map((r) => r.port);
  console.log('');
  if (rtsp.length) console.log(`Use RTSP port ${rtsp[0]} in proxy/go2rtc.yaml.`);
  else console.log('No RTSP port found. The DVR may use a non-standard port, or RTSP is off.');
})();
