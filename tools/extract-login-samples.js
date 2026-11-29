#!/usr/bin/env node
'use strict';
// Extract DVR login samples ({user, realm, random, hash}) from a gCMOB / iCMOB / DMSS
// packet capture (.pcap / .pcapng). Works for InstaOn P2P (DVRIP inside PTCP over UDP)
// and for the app's local SDK proxy on loopback (TCP). Each "user&&<64-hex>" login answer
// is paired with the most recent "Realm:/Random:" challenge before it.
//
// The login tokens can straddle packet boundaries, so transport payloads are reassembled
// per direction before scanning.
//
// Usage:  node tools/extract-login-samples.js capture.pcap [output.json]
//         Default output: webos/service/lib/p2p/login-samples.json
var fs = require('fs'), path = require('path');
var file = process.argv[2];
if (!file) { console.log('Usage: node tools/extract-login-samples.js <capture.pcap|.pcapng> [output.json]'); process.exit(2); }
var outPath = process.argv[3] || path.join(__dirname, '..', 'webos', 'service', 'lib', 'p2p', 'login-samples.json');
var buf = fs.readFileSync(file);

function readPcap(b) {
  var pkts = [], magic = b.readUInt32LE(0), le;
  if (magic === 0xa1b2c3d4 || magic === 0xa1b23c4d) le = true;
  else if (magic === 0xd4c3b2a1 || magic === 0x4d3cb2a1) le = false;
  else return null;
  var u32 = function (o) { return le ? b.readUInt32LE(o) : b.readUInt32BE(o); };
  var linktype = u32(20), off = 24;
  while (off + 16 <= b.length) {
    var incl = u32(off + 8); off += 16;
    if (off + incl > b.length) break;
    pkts.push({ link: linktype, data: b.slice(off, off + incl) }); off += incl;
  }
  return pkts;
}
function readPcapng(b) {
  var pkts = [], off = 0, le = true, links = [];
  while (off + 12 <= b.length) {
    var type = b.readUInt32LE(off);
    if (type === 0x0a0d0d0a) le = b.readUInt32LE(off + 8) === 0x1a2b3c4d;
    var U32 = function (o) { return le ? b.readUInt32LE(o) : b.readUInt32BE(o); };
    var len = U32(off + 4);
    if (len < 12 || off + len > b.length) break;
    if (type === 0x00000001) links.push(le ? b.readUInt16LE(off + 8) : b.readUInt16BE(off + 8));
    if (type === 0x00000006) { var cap = U32(off + 20); pkts.push({ link: links[U32(off + 8)] || 1, data: b.slice(off + 28, off + 28 + cap) }); }
    else if (type === 0x00000003) { var cap2 = U32(off + 8); pkts.push({ link: links[0] || 1, data: b.slice(off + 12, off + 12 + cap2) }); }
    off += len;
  }
  return pkts;
}
// Decode one IPv4 packet to {flow, payload}; flow keys a direction so we can reassemble a stream.
function decode(data, link) {
  var o = link === 1 ? 14 : link === 113 ? 16 : link === 276 ? 20 : (link === 0 || link === 101 || link === 12 || link === 108) ? 4 : 14;
  if (link === 1 && data.length > 14 && data.readUInt16BE(12) === 0x8100) o = 18; // VLAN
  if (data.length < o + 20 || (data[o] >>> 4) !== 4) return null;
  var ihl = (data[o] & 0xf) * 4, proto = data[o + 9], t = o + ihl;
  var src = data.readUInt32BE(o + 12), dst = data.readUInt32BE(o + 16);
  var pl, sp, dp;
  if (proto === 17 && data.length >= t + 8) { sp = data.readUInt16BE(t); dp = data.readUInt16BE(t + 2); pl = data.slice(t + 8); }
  else if (proto === 6 && data.length >= t + 20) { sp = data.readUInt16BE(t); dp = data.readUInt16BE(t + 2); pl = data.slice(t + ((data[t + 12] >>> 4) * 4)); }
  else return null;
  if (!pl.length) return null;
  // Unwrap PTCP DATA (InstaOn P2P tunnel): "PTCP" + 24-byte header, body[0]=0x10 DATA, payload at +12.
  if (pl.length >= 36 && pl.toString('latin1', 0, 4) === 'PTCP') {
    var body = pl.slice(24);
    if (body.length >= 12 && body[0] === 0x10) pl = body.slice(12); else return null;
  }
  return { flow: proto + ':' + src + ':' + sp + '>' + dst + ':' + dp, payload: pl };
}

var pkts = buf.readUInt32LE(0) === 0x0a0d0d0a ? readPcapng(buf) : readPcap(buf);
if (!pkts) { console.log('Not a recognised pcap/pcapng file: ' + file); process.exit(1); }

// The challenge (DVR -> client) and the answer (client -> DVR) travel on opposite
// directions, so scan all payloads in capture order as one stream and pair each answer
// with the most recent challenge. Concatenating in packet order also rejoins a token that
// was split across two segments of the same direction.
var stream = [];
pkts.forEach(function (p) { var d = decode(p.data, p.link); if (d) stream.push(d.payload); });
var s = Buffer.concat(stream).toString('latin1');

var EVENT_RE = /Realm:([^\r\n]{1,128})[\r\n]+Random:([0-9A-Za-z]{1,64})|([A-Za-z0-9_.@-]{1,32})&&([0-9A-Fa-f]{64})(?![0-9A-Fa-f])/g;
var samples = [], seen = {}, nCh = 0, nLogin = 0, lastCh = null, m;
while ((m = EVENT_RE.exec(s))) {
  if (m[1]) { lastCh = { realm: m[1], random: m[2] }; nCh++; continue; }
  nLogin++;
  if (!lastCh) continue;
  var key = lastCh.random + '|' + m[4].toUpperCase();
  if (seen[key]) continue; seen[key] = 1;
  samples.push({ user: m[3], realm: lastCh.realm, random: lastCh.random, hash: m[4].toUpperCase() });
}

if (!samples.length) {
  console.log('No login exchanges found in ' + file);
  console.log('  packets: ' + pkts.length + ', directions: ' + order.length + ', challenges: ' + nCh + ', login answers: ' + nLogin);
  console.log('Capture the app from a COLD start (fully quit it first) so it re-authenticates, then try again.');
  process.exit(1);
}
fs.writeFileSync(outPath, JSON.stringify(samples, null, 2) + '\n');
console.log('Extracted ' + samples.length + ' login sample(s) -> ' + outPath);
samples.forEach(function (s, i) { console.log('  [' + i + '] user=' + s.user + '  realm=' + s.realm.slice(0, 40) + '  random=' + s.random + '  hash=' + s.hash.slice(0, 12) + '...'); });
if (samples.length < 2) console.log('Tip: capture 2-3 logins so the formula match is unambiguous.');
