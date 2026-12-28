#!/usr/bin/env node
'use strict';
// Fake Dahua / CP Plus recorder for testing: RTSP (digest auth, RTP over TCP) + HTTP CGI.
// Channel 1 = H.264, channel 2 = H.265, others = H.264. Needs ffmpeg to generate test clips.
//   node tools/fake-dvr.js [--rtsp 8554] [--http 8080] [--user admin] [--pass admin123] [--snapshot picture.jpg]

var net = require('net');
var http = require('http');
var fs = require('fs');
var os = require('os');
var path = require('path');
var crypto = require('crypto');
var execFileSync = require('child_process').execFileSync;

function arg(name, def) {
  var i = process.argv.indexOf('--' + name);
  return i > 0 ? process.argv[i + 1] : def;
}
var RTSP_PORT = parseInt(arg('rtsp', '8554'), 10);
var HTTP_PORT = parseInt(arg('http', '8080'), 10);
var USER = arg('user', 'admin');
var PASS = arg('pass', 'admin123');
var REALM = 'Login to FAKEDVR0001';
var tmp = path.join(os.tmpdir(), 'mytcam-fake-dvr');
fs.mkdirSync(tmp, { recursive: true });

function gen(file, args) {
  var f = path.join(tmp, file);
  if (!fs.existsSync(f)) execFileSync('ffmpeg', ['-y', '-loglevel', 'error'].concat(args, [f]));
  return fs.readFileSync(f);
}
var SRC = ['-f', 'lavfi', '-i', 'testsrc2=size=704x576:rate=25', '-t', '8'];
var clips = {
  H264: gen('test.h264', SRC.concat(['-c:v', 'libx264', '-profile:v', 'main', '-pix_fmt', 'yuv420p', '-g', '25', '-bf', '0', '-x264-params', 'aud=1', '-f', 'h264'])),
  H265: gen('test.h265', SRC.concat(['-c:v', 'libx265', '-pix_fmt', 'yuv420p', '-g', '25', '-bf', '0', '-x265-params', 'aud=1:log-level=error:repeat-headers=1', '-f', 'hevc']))
};
// --snapshot <file.jpg>: answer snapshot requests with your own picture (to try myTcam detection)
var jpeg = arg('snapshot', '') ? fs.readFileSync(arg('snapshot', '')) : gen('snap.jpg', ['-f', 'lavfi', '-i', 'testsrc2=size=704x576', '-frames:v', '1']);

function splitNals(buf) {
  var out = [], i = 0, start = -1;
  while (i + 3 <= buf.length) {
    if (buf[i] === 0 && buf[i + 1] === 0 && (buf[i + 2] === 1 || (buf[i + 2] === 0 && buf[i + 3] === 1))) {
      var sc = buf[i + 2] === 1 ? 3 : 4;
      if (start >= 0) out.push(buf.slice(start, i));
      start = i + sc; i += sc;
    } else i++;
  }
  if (start >= 0) out.push(buf.slice(start));
  return out.map(function (n) { // strip trailing zeros
    var e = n.length; while (e > 0 && n[e - 1] === 0) e--; return n.slice(0, e);
  }).filter(function (n) { return n.length; });
}

function prepare(kind) {
  var nals = splitNals(clips[kind]);
  var type = kind === 'H265' ? function (n) { return (n[0] >> 1) & 0x3f; } : function (n) { return n[0] & 0x1f; };
  var aud = kind === 'H265' ? 35 : 9;
  var aus = [], cur = [];
  var sets = {};
  nals.forEach(function (n) {
    var t = type(n);
    if (t === aud) { if (cur.length) aus.push(cur); cur = []; return; }
    if (kind === 'H264' && (t === 7 || t === 8)) sets[t] = sets[t] || n;
    if (kind === 'H265' && (t >= 32 && t <= 34)) sets[t] = sets[t] || n;
    cur.push(n);
  });
  if (cur.length) aus.push(cur);
  return { kind: kind, aus: aus, sets: sets };
}
var streams = { H264: prepare('H264'), H265: prepare('H265') };

function md5(s) { return crypto.createHash('md5').update(s).digest('hex'); }
function checkDigest(header, method) {
  if (!header) return false;
  if (/^Basic /i.test(header)) return Buffer.from(header.slice(6), 'base64').toString() === USER + ':' + PASS;
  var p = {};
  header.replace(/(\w+)="?([^",]*)"?/g, function (_, k, v) { p[k] = v; });
  var ha1 = md5(USER + ':' + REALM + ':' + PASS);
  var ha2 = md5(method + ':' + p.uri);
  var expect = p.qop ? md5([ha1, p.nonce, p.nc, p.cnonce, p.qop, ha2].join(':')) : md5(ha1 + ':' + p.nonce + ':' + ha2);
  return p.username === USER && expect === p.response;
}

// ---------------- RTSP ----------------
net.createServer(function (sock) {
  var buf = '';
  var nonce = crypto.randomBytes(8).toString('hex');
  var timer = null;
  var session = String(Math.floor(Math.random() * 1e9));
  var stream = null;
  sock.on('error', function () {});
  sock.on('close', function () { clearInterval(timer); });
  sock.on('data', function (d) {
    buf += d.toString('latin1');
    var idx;
    while ((idx = buf.indexOf('\r\n\r\n')) >= 0) {
      var head = buf.slice(0, idx); buf = buf.slice(idx + 4);
      handle(head);
    }
  });
  function reply(cseq, status, headers, body) {
    var lines = ['RTSP/1.0 ' + status, 'CSeq: ' + cseq];
    Object.keys(headers || {}).forEach(function (k) { lines.push(k + ': ' + headers[k]); });
    if (body) lines.push('Content-Length: ' + Buffer.byteLength(body));
    sock.write(lines.join('\r\n') + '\r\n\r\n' + (body || ''));
  }
  function handle(head) {
    var lines = head.split('\r\n');
    var rl = lines[0].split(' ');
    var method = rl[0], uri = rl[1];
    var h = {};
    lines.slice(1).forEach(function (l) { var i = l.indexOf(':'); if (i > 0) h[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim(); });
    var cseq = h.cseq;
    if (method === 'OPTIONS' || method === 'GET_PARAMETER') return reply(cseq, '200 OK', { Public: 'OPTIONS, DESCRIBE, SETUP, PLAY, TEARDOWN, GET_PARAMETER' });
    if (!checkDigest(h.authorization, method)) {
      return reply(cseq, '401 Unauthorized', { 'WWW-Authenticate': 'Digest realm="' + REALM + '", nonce="' + nonce + '", stale="FALSE"' });
    }
    if (method === 'DESCRIBE') {
      var m = /channel=(\d+)/.exec(uri);
      var ch = m ? parseInt(m[1], 10) : 1;
      stream = (ch === 2 && !/playback/.test(uri)) ? streams.H265 : streams.H264;
      var s = stream.sets, fmtp;
      if (stream.kind === 'H264') {
        fmtp = 'a=rtpmap:96 H264/90000\r\na=fmtp:96 packetization-mode=1;profile-level-id=4d001f;sprop-parameter-sets=' + s[7].toString('base64') + ',' + s[8].toString('base64') + '\r\n';
      } else {
        fmtp = 'a=rtpmap:98 H265/90000\r\na=fmtp:98 sprop-vps=' + s[32].toString('base64') + ';sprop-sps=' + s[33].toString('base64') + ';sprop-pps=' + s[34].toString('base64') + '\r\n';
      }
      var pt = stream.kind === 'H264' ? 96 : 98;
      var sdp = 'v=0\r\no=- 2251938202 2251938202 IN IP4 0.0.0.0\r\ns=Media Server\r\nc=IN IP4 0.0.0.0\r\nt=0 0\r\na=control:*\r\n' +
        'm=video 0 RTP/AVP ' + pt + '\r\na=control:trackID=0\r\n' + fmtp + 'a=recvonly\r\n' +
        'm=audio 0 RTP/AVP 8\r\na=control:trackID=1\r\na=rtpmap:8 PCMA/8000\r\na=recvonly\r\n';
      return reply(cseq, '200 OK', { 'Content-Type': 'application/sdp', 'Content-Base': uri + '/' }, sdp);
    }
    if (method === 'SETUP') {
      return reply(cseq, '200 OK', { Session: session + ';timeout=60', Transport: 'RTP/AVP/TCP;unicast;interleaved=0-1;ssrc=12345678' });
    }
    if (method === 'PLAY') {
      reply(cseq, '200 OK', { Session: session, Range: 'npt=0.000-' });
      startStreaming(stream.kind === 'H265' ? 98 : 96);
      return;
    }
    if (method === 'TEARDOWN') { reply(cseq, '200 OK', {}); sock.end(); return; }
    reply(cseq, '405 Method Not Allowed', {});
  }
  function startStreaming(pt) {
    var i = 0, ts = Math.floor(Math.random() * 0xffffffff), seq = 0;
    timer = setInterval(function () {
      var au = stream.aus[i % stream.aus.length]; i++;
      ts = (ts + 3600) >>> 0;
      var pkts = [];
      au.forEach(function (n) { pkts = pkts.concat(packetize(stream.kind, n)); });
      pkts.forEach(function (p, k) {
        var hdr = Buffer.alloc(12);
        hdr[0] = 0x80; hdr[1] = (k === pkts.length - 1 ? 0x80 : 0) | pt;
        hdr.writeUInt16BE(seq++ & 0xffff, 2); hdr.writeUInt32BE(ts, 4); hdr.writeUInt32BE(0x12345678, 8);
        var rtp = Buffer.concat([hdr, p]);
        var il = Buffer.from([0x24, 0, 0, 0]); il.writeUInt16BE(rtp.length, 2);
        sock.write(Buffer.concat([il, rtp]));
      });
      // occasional RTCP-ish junk on channel 1 to exercise the demuxer
      if (i % 50 === 0) sock.write(Buffer.from([0x24, 1, 0, 4, 0x81, 0xc9, 0, 1]));
    }, 40);
  }
}).listen(RTSP_PORT, function () { console.log('fake DVR RTSP on', RTSP_PORT); });

var MTU = 1200;
function packetize(kind, nal) {
  if (nal.length <= MTU) return [nal];
  var out = [];
  if (kind === 'H264') {
    var ind = (nal[0] & 0xe0) | 28, t = nal[0] & 0x1f;
    for (var o = 1; o < nal.length; o += MTU) {
      var chunk = nal.slice(o, Math.min(nal.length, o + MTU));
      var fh = t | (o === 1 ? 0x80 : 0) | (o + MTU >= nal.length ? 0x40 : 0);
      out.push(Buffer.concat([Buffer.from([ind, fh]), chunk]));
    }
  } else {
    var t5 = (nal[0] >> 1) & 0x3f;
    var ph = [(nal[0] & 0x81) | (49 << 1), nal[1]];
    for (var p = 2; p < nal.length; p += MTU) {
      var c = nal.slice(p, Math.min(nal.length, p + MTU));
      var f = t5 | (p === 2 ? 0x80 : 0) | (p + MTU >= nal.length ? 0x40 : 0);
      out.push(Buffer.concat([Buffer.from([ph[0], ph[1], f]), c]));
    }
  }
  return out;
}

// ---------------- HTTP CGI ----------------
var finds = {};
http.createServer(function (req, res) {
  var nonce = crypto.randomBytes(8).toString('hex');
  if (!checkDigest(req.headers.authorization, req.method)) {
    res.writeHead(401, { 'WWW-Authenticate': 'Digest realm="' + REALM + '", qop="auth", nonce="' + nonce + '", opaque="5ccc069c403ebaf9f0171e9517f40e41"' });
    return res.end('Unauthorized');
  }
  var u = new URL(req.url, 'http://x');
  var q = u.searchParams;
  var text = function (s) { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end(s); };
  switch (u.pathname) {
    case '/cgi-bin/magicBox.cgi':
      return text('deviceType=CP-UVR-0401E1-IC2\r\nprocessor=ST7108\r\nserialNumber=FAKE0001\r\n');
    case '/cgi-bin/configManager.cgi':
      return text('table.ChannelTitle[0].Name=Gate\r\ntable.ChannelTitle[1].Name=Shop Floor (H.265)\r\ntable.ChannelTitle[2].Name=Cash Counter\r\ntable.ChannelTitle[3].Name=Store Room\r\n');
    case '/cgi-bin/snapshot.cgi':
      res.writeHead(200, { 'Content-Type': 'image/jpeg' }); return res.end(jpeg);
    case '/cgi-bin/ptz.cgi':
      console.log('PTZ', q.get('action'), q.get('channel'), q.get('code'));
      return text('OK');
    case '/cgi-bin/mediaFileFind.cgi': {
      var a = q.get('action');
      if (a === 'factory.create') { var id = String(Math.floor(Math.random() * 1e8)); finds[id] = 0; return text('result=' + id + '\r\n'); }
      if (a === 'findFile') return text('OK');
      if (a === 'findNextFile') {
        var obj = q.get('object');
        if (finds[obj]) return text('found=0\r\n');
        finds[obj] = 1;
        var d = new Date(), pad = function (n) { return (n < 10 ? '0' : '') + n; };
        var day = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
        return text('found=3\r\n' +
          'items[0].StartTime=' + day + ' 08:00:00\r\nitems[0].EndTime=' + day + ' 09:00:00\r\nitems[0].Length=524288000\r\nitems[0].Events[0]=AlarmLocal\r\n' +
          'items[1].StartTime=' + day + ' 09:00:00\r\nitems[1].EndTime=' + day + ' 10:00:00\r\nitems[1].Length=524288000\r\nitems[1].Events[0]=VideoMotion\r\n' +
          'items[2].StartTime=' + day + ' 10:00:00\r\nitems[2].EndTime=' + day + ' 10:31:12\r\nitems[2].Length=262144000\r\n');
      }
      return text('OK');
    }
  }
  res.writeHead(404); res.end('Not found');
}).listen(HTTP_PORT, function () { console.log('fake DVR HTTP on', HTTP_PORT); });
