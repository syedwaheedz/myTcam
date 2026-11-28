#!/usr/bin/env node
'use strict';
// Decode a gCMOB packet capture (.pcap / .pcapng) and show how it connects over P2P:
// every UDP flow, and for the Dahua tunnel, the PTCP packet types and the plaintext
// payload inside (RTSP / DHIP / etc.).  Usage: node tools/pcap-trace.js capture.pcap
var fs = require('fs');
var file = process.argv[2];
if (!file) { console.log('usage: node tools/pcap-trace.js <capture.pcap|.pcapng>'); process.exit(2); }
var buf = fs.readFileSync(file);

function readPcap(b) {
  var pkts = [], magic = b.readUInt32LE(0), le, nano = false;
  if (magic === 0xa1b2c3d4) le = true; else if (magic === 0xd4c3b2a1) le = false;
  else if (magic === 0xa1b23c4d) { le = true; nano = true; } else if (magic === 0x4d3cb2a1) { le = false; nano = true; }
  else return null;
  var u16 = function (o) { return le ? b.readUInt16LE(o) : b.readUInt16BE(o); };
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
  var pkts = [], off = 0, le = true, linktype = 1;
  while (off + 12 <= b.length) {
    var type = b.readUInt32LE(off);
    if (off === 0 && type === 0x0a0d0d0a) { le = (b.readUInt32LE(off + 8) >>> 0) === 0x1a2b3c4d; }
    var len = le ? b.readUInt32LE(off + 4) : b.readUInt32BE(off + 4);
    if (len < 12 || off + len > b.length) break;
    var U32 = function (o) { return le ? b.readUInt32LE(o) : b.readUInt32BE(o); };
    if (type === 0x00000001) linktype = (le ? b.readUInt16LE(off + 8) : b.readUInt16BE(off + 8));
    if (type === 0x00000006) { var cap = U32(off + 20); pkts.push({ link: linktype, data: b.slice(off + 28, off + 28 + cap) }); }
    else if (type === 0x00000003) { var cap2 = U32(off + 8); pkts.push({ link: linktype, data: b.slice(off + 12, off + 12 + cap2) }); }
    off += len;
  }
  return pkts;
}
function ipPort(data, link) {
  var o = link === 1 ? 14 : (link === 113 ? 16 : (link === 101 ? 0 : 14)); // ETHERNET / LINUX_SLL / RAW
  if (data.length < o + 20) return null;
  var ver = data[o] >>> 4;
  if (ver !== 4) return null;
  if (data[o + 9] !== 17) return null; // UDP only
  var ihl = (data[o] & 0xf) * 4;
  var src = data[o + 12] + '.' + data[o + 13] + '.' + data[o + 14] + '.' + data[o + 15];
  var dst = data[o + 16] + '.' + data[o + 17] + '.' + data[o + 18] + '.' + data[o + 19];
  var uo = o + ihl;
  var sp = data.readUInt16BE(uo), dp = data.readUInt16BE(uo + 2);
  return { src: src, sp: sp, dst: dst, dp: dp, payload: data.slice(uo + 8) };
}
var TYPE = { 0x00: 'sync', 0x10: 'DATA', 0x11: 'bind', 0x12: 'status', 0x13: 'heartbeat', 0x17: 'cmd17', 0x19: 'cmd19', 0x1a: 'cmd1a', 0x1b: 'cmd1b' };
function ascii(b) { return b.toString('latin1').replace(/[^ -~]/g, '.'); }
function ptcp(pl) {
  if (pl.length < 24 || pl.toString('latin1', 0, 4) !== 'PTCP') return null;
  var body = pl.slice(24), t = body.length ? body[0] : -1, info = TYPE[t] || ('0x' + t.toString(16));
  if (t === 0x10 && body.length >= 12) { var realm = body.readUInt32BE(4); var data = body.slice(12); info = 'DATA realm ' + realm.toString(16) + ' len ' + data.length + '  «' + ascii(data.slice(0, 48)) + '»'; }
  else if (t === 0x11 && body.length >= 20) { info = 'bind port ' + body.readUInt32BE(12) + ' ip ' + body[16] + '.' + body[17] + '.' + body[18] + '.' + body[19]; }
  else if (t === 0x12) info = 'status «' + ascii(body.slice(12)) + '»';
  return { body: body.length, type: info };
}

var pkts = (buf.readUInt32LE(0) === 0x0a0d0d0a) ? readPcapng(buf) : readPcap(buf);
if (!pkts) { console.log('Not a recognised pcap/pcapng file (magic ' + buf.slice(0,4).toString('hex') + ')'); process.exit(1); }
var flows = {}, order = [];
pkts.forEach(function (p) {
  var u = ipPort(p.data, p.link); if (!u) return;
  var key = u.src + ':' + u.sp + ' -> ' + u.dst + ':' + u.dp;
  if (!flows[key]) { flows[key] = { n: 0, bytes: 0, ptcp: 0, types: {}, samples: [] }; order.push(key); }
  var f = flows[key]; f.n++; f.bytes += u.payload.length;
  var pt = ptcp(u.payload);
  if (pt) { f.ptcp++; var k = pt.type.split(' ').slice(0, 2).join(' '); f.types[k] = (f.types[k] || 0) + 1;
    if (pt.type.indexOf('DATA') === 0 && f.samples.length < 12) f.samples.push(pt.type); }
});
console.log('Packets: ' + pkts.length + ', UDP flows: ' + order.length + '\n');
order.sort(function (a, b) { return flows[b].bytes - flows[a].bytes; }).forEach(function (k) {
  var f = flows[k];
  console.log(k + '   ' + f.n + ' pkts, ' + f.bytes + ' B' + (f.ptcp ? ', PTCP x' + f.ptcp : ''));
  if (f.ptcp) console.log('    types: ' + Object.keys(f.types).map(function (t) { return t + '×' + f.types[t]; }).join(', '));
  f.samples.forEach(function (s) { console.log('    ' + s); });
});
