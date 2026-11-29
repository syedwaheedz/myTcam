#!/usr/bin/env node
'use strict';
// Wrap an Annex-B H.264/H.265 elementary stream in Dahua DHAV framing, for the InstaOn
// SDK tests (tools/fake-dvrip.js --media). Not used at runtime; test fixture generator only.
//
//   ffmpeg -f lavfi -i testsrc2=size=704x576:rate=25 -t 6 -c:v libx264 -g 25 -bf 0 \
//          -x264-params aud=1 -f h264 test.h264
//   node tools/make-dhav.js test.h264 test.dhav

var fs = require('fs');
var inPath = process.argv[2], outPath = process.argv[3];
if (!inPath || !outPath) { console.error('Usage: node tools/make-dhav.js <in.h264|.h265> <out.dhav>'); process.exit(1); }
var es = fs.readFileSync(inPath);

// Split Annex-B into NAL units (keep start codes out).
function nalus(b) {
  var out = [], start = -1, i = 0;
  while (i + 3 <= b.length) {
    if (b[i] === 0 && b[i + 1] === 0 && (b[i + 2] === 1 || (b[i + 2] === 0 && b[i + 3] === 1))) {
      var sc = b[i + 2] === 1 ? 3 : 4;
      if (start >= 0) out.push(b.slice(start, i));
      start = i + sc; i += sc; continue;
    }
    i++;
  }
  if (start >= 0) out.push(b.slice(start));
  return out;
}

var isH265 = /\.h265$|\.hevc$/i.test(inPath);
function nalType(n) { return isH265 ? (n[0] >> 1) & 0x3f : n[0] & 0x1f; }
var AUD = isH265 ? 35 : 9;
function isKey(t) { return isH265 ? (t >= 16 && t <= 23) || (t >= 32 && t <= 34) : (t === 5 || t === 7 || t === 8); }

// Group NALs into access units at AUD boundaries.
var all = nalus(es), units = [], cur = [];
all.forEach(function (n) {
  if (nalType(n) === AUD && cur.length) { units.push(cur); cur = []; }
  cur.push(n);
});
if (cur.length) units.push(cur);

function annexB(au) {
  return Buffer.concat(au.map(function (n) { return Buffer.concat([Buffer.from([0, 0, 0, 1]), n]); }));
}

var frames = [], ms = 0;
units.forEach(function (au) {
  var payload = annexB(au);
  var key = au.some(function (n) { return isKey(nalType(n)); });
  var flen = 24 + payload.length + 8;
  var head = Buffer.alloc(24);
  head.write('DHAV', 0, 'latin1');
  head[4] = key ? 0xfd : 0xfc;
  head.writeUInt32LE(flen, 12);
  head.writeUInt16LE(ms & 0xffff, 20);
  head[22] = 0; // no extended header
  var tail = Buffer.alloc(8);
  tail.write('dhav', 0, 'latin1');
  tail.writeUInt32LE(flen, 4);
  frames.push(Buffer.concat([head, payload, tail]));
  ms += 40; // 25 fps
});

fs.writeFileSync(outPath, Buffer.concat(frames));
console.log('wrote ' + frames.length + ' DHAV frames (' + (isH265 ? 'H265' : 'H264') + ') to ' + outPath);
