'use strict';
// H.264 / H.265 parameter-set parsing: picture size, codec string, avcC / hvcC.

function unescapeRbsp(buf) {
  // Drop emulation-prevention bytes (00 00 03 -> 00 00)
  var out = Buffer.alloc(buf.length);
  var o = 0, zeros = 0;
  for (var i = 0; i < buf.length; i++) {
    var b = buf[i];
    if (zeros >= 2 && b === 3) { zeros = 0; continue; }
    out[o++] = b;
    zeros = b === 0 ? zeros + 1 : 0;
  }
  return out.slice(0, o);
}

function BitReader(buf) {
  this.buf = buf;
  this.pos = 0; // bit position
}
BitReader.prototype.u = function (n) {
  var v = 0;
  for (var i = 0; i < n; i++) {
    var byte = this.buf[this.pos >> 3];
    if (byte === undefined) throw new Error('SPS truncated');
    v = v * 2 + ((byte >> (7 - (this.pos & 7))) & 1);
    this.pos++;
  }
  return v;
};
BitReader.prototype.skip = function (n) { this.pos += n; };
BitReader.prototype.ue = function () {
  var zeros = 0;
  while (this.u(1) === 0) { zeros++; if (zeros > 31) throw new Error('bad exp-golomb'); }
  return Math.pow(2, zeros) - 1 + (zeros ? this.u(zeros) : 0);
};
BitReader.prototype.se = function () {
  var k = this.ue();
  return (k & 1) ? (k + 1) / 2 : -(k / 2);
};

function hex2(n) { return ('0' + n.toString(16)).slice(-2); }

// ---------------- H.264 ----------------
function parseH264Sps(nal) {
  var r = new BitReader(unescapeRbsp(nal.slice(1)));
  var profile = r.u(8), constraint = r.u(8), level = r.u(8);
  r.ue(); // sps id
  var chroma = 1, frameMbsOnly;
  if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].indexOf(profile) >= 0) {
    chroma = r.ue();
    if (chroma === 3) r.u(1);
    r.ue(); r.ue(); r.u(1);
    if (r.u(1)) {
      var lists = chroma !== 3 ? 8 : 12;
      for (var i = 0; i < lists; i++) {
        if (r.u(1)) {
          var size = i < 6 ? 16 : 64, last = 8, next = 8;
          for (var j = 0; j < size; j++) {
            if (next !== 0) next = (last + r.se() + 256) % 256;
            last = next === 0 ? last : next;
          }
        }
      }
    }
  }
  r.ue(); // log2_max_frame_num_minus4
  var pocType = r.ue();
  if (pocType === 0) r.ue();
  else if (pocType === 1) {
    r.u(1); r.se(); r.se();
    var n = r.ue();
    for (var k = 0; k < n; k++) r.se();
  }
  r.ue(); r.u(1);
  var wMbs = r.ue() + 1, hMap = r.ue() + 1;
  frameMbsOnly = r.u(1);
  if (!frameMbsOnly) r.u(1);
  r.u(1);
  var cl = 0, cr = 0, ct = 0, cb = 0;
  if (r.u(1)) { cl = r.ue(); cr = r.ue(); ct = r.ue(); cb = r.ue(); }
  var subW = (chroma === 1 || chroma === 2) ? 2 : 1;
  var subH = chroma === 1 ? 2 : 1;
  var cropX = chroma === 0 ? 1 : subW;
  var cropY = (chroma === 0 ? 1 : subH) * (2 - frameMbsOnly);
  return {
    codec: 'avc1.' + hex2(profile) + hex2(constraint) + hex2(level),
    profile: profile, constraint: constraint, level: level,
    width: wMbs * 16 - cropX * (cl + cr),
    height: (2 - frameMbsOnly) * hMap * 16 - cropY * (ct + cb)
  };
}

function avcC(sps, pps) {
  var parts = [Buffer.from([1, sps[1], sps[2], sps[3], 0xff, 0xe1])];
  var l = Buffer.alloc(2); l.writeUInt16BE(sps.length, 0);
  parts.push(l, sps, Buffer.from([1]));
  var l2 = Buffer.alloc(2); l2.writeUInt16BE(pps.length, 0);
  parts.push(l2, pps);
  return Buffer.concat(parts);
}

// ---------------- H.265 ----------------
function parseH265Sps(nal) {
  var rbsp = unescapeRbsp(nal.slice(2));
  var r = new BitReader(rbsp);
  r.u(4);
  var maxSubLayersMinus1 = r.u(3);
  var temporalIdNesting = r.u(1);
  var ptlStart = r.pos;
  var profileSpace = r.u(2), tier = r.u(1), profileIdc = r.u(5);
  var compat = r.u(32);
  var constraintBytes = [];
  for (var c = 0; c < 6; c++) constraintBytes.push(r.u(8));
  var levelIdc = r.u(8);
  var subProfile = [], subLevel = [];
  for (var i = 0; i < maxSubLayersMinus1; i++) { subProfile.push(r.u(1)); subLevel.push(r.u(1)); }
  if (maxSubLayersMinus1 > 0) for (var j = maxSubLayersMinus1; j < 8; j++) r.u(2);
  for (var s = 0; s < maxSubLayersMinus1; s++) {
    if (subProfile[s]) r.skip(88);
    if (subLevel[s]) r.skip(8);
  }
  r.ue(); // sps id
  var chroma = r.ue();
  if (chroma === 3) r.u(1);
  var w = r.ue(), h = r.ue();
  if (r.u(1)) {
    var subW = (chroma === 1 || chroma === 2) ? 2 : 1, subH = chroma === 1 ? 2 : 1;
    var cl = r.ue(), cr = r.ue(), ct = r.ue(), cb = r.ue();
    w -= subW * (cl + cr); h -= subH * (ct + cb);
  }
  var bitDepthLuma = r.ue() + 8, bitDepthChroma = r.ue() + 8;

  // codec string: hvc1.<space><profile>.<compat reversed>.<tier><level>.<constraints>
  var rev = 0;
  for (var b = 0; b < 32; b++) if (compat & (1 << b) || (b === 31 && compat >= 0x80000000)) rev |= (1 << (31 - b));
  rev = rev >>> 0;
  var cons = constraintBytes.slice();
  while (cons.length && cons[cons.length - 1] === 0) cons.pop();
  var codec = 'hvc1.' + ['', 'A', 'B', 'C'][profileSpace] + profileIdc + '.' + rev.toString(16).toUpperCase() +
    '.' + (tier ? 'H' : 'L') + levelIdc + (cons.length ? '.' + cons.map(function (x) { return x.toString(16).toUpperCase(); }).join('.') : '');
  return {
    codec: codec, width: w, height: h, chroma: chroma,
    bitDepthLuma: bitDepthLuma, bitDepthChroma: bitDepthChroma,
    profileSpace: profileSpace, tier: tier, profileIdc: profileIdc, compat: compat >>> 0,
    constraintBytes: constraintBytes, levelIdc: levelIdc,
    maxSubLayersMinus1: maxSubLayersMinus1, temporalIdNesting: temporalIdNesting,
    ptlStart: ptlStart
  };
}

function hvcC(vps, sps, pps, info) {
  var head = Buffer.alloc(23);
  head[0] = 1;
  head[1] = (info.profileSpace << 6) | (info.tier << 5) | info.profileIdc;
  head.writeUInt32BE(info.compat >>> 0, 2);
  for (var i = 0; i < 6; i++) head[6 + i] = info.constraintBytes[i];
  head[12] = info.levelIdc;
  head.writeUInt16BE(0xf000, 13);
  head[15] = 0xfc;
  head[16] = 0xfc | (info.chroma & 3);
  head[17] = 0xf8 | ((info.bitDepthLuma - 8) & 7);
  head[18] = 0xf8 | ((info.bitDepthChroma - 8) & 7);
  head.writeUInt16BE(0, 19);
  head[21] = ((info.maxSubLayersMinus1 + 1) << 3) | (info.temporalIdNesting << 2) | 3;
  head[22] = 3;
  var parts = [head];
  [[32, vps], [33, sps], [34, pps]].forEach(function (a) {
    var hdr = Buffer.alloc(5);
    hdr[0] = 0x80 | a[0];
    hdr.writeUInt16BE(1, 1);
    hdr.writeUInt16BE(a[1].length, 3);
    parts.push(hdr, a[1]);
  });
  return Buffer.concat(parts);
}

module.exports = {
  unescapeRbsp: unescapeRbsp,
  parseH264Sps: parseH264Sps,
  parseH265Sps: parseH265Sps,
  avcC: avcC,
  hvcC: hvcC
};
