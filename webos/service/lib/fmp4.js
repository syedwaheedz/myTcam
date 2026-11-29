'use strict';
// Minimal fragmented-MP4 writer for one video track (H.264 avc1 / H.265 hvc1).
// Output is fed straight into Media Source Extensions in the TV browser engine.

var TIMESCALE = 90000; // RTP video clock

function box(type, payloads) {
  var body = Buffer.concat(payloads || []);
  var hdr = Buffer.alloc(8);
  hdr.writeUInt32BE(body.length + 8, 0);
  hdr.write(type, 4, 'ascii');
  return Buffer.concat([hdr, body]);
}

function fullbox(type, version, flags, payloads) {
  var vf = Buffer.alloc(4);
  vf.writeUInt32BE(((version & 0xff) << 24 | (flags & 0xffffff)) >>> 0, 0);
  return box(type, [vf].concat(payloads || []));
}

function u32(n) { var b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0, 0); return b; }
function u16(n) { var b = Buffer.alloc(2); b.writeUInt16BE(n & 0xffff, 0); return b; }
function zeros(n) { return Buffer.alloc(n); }

var MATRIX = Buffer.concat([u32(0x00010000), u32(0), u32(0), u32(0), u32(0x00010000), u32(0), u32(0), u32(0), u32(0x40000000)]);

// track: { type: 'avc1'|'hvc1', width, height, config: Buffer (avcC/hvcC body) }
function initSegment(track) {
  var ftyp = box('ftyp', [Buffer.from('isom'), u32(0x200), Buffer.from('isomiso2iso6avc1mp41')]);

  var mvhd = fullbox('mvhd', 0, 0, [
    u32(0), u32(0), u32(1000), u32(0), u32(0x00010000), u16(0x0100), zeros(10), MATRIX, zeros(24), u32(2)
  ]);
  var tkhd = fullbox('tkhd', 0, 3, [
    u32(0), u32(0), u32(1), u32(0), u32(0), zeros(8), u16(0), u16(0), u16(0), u16(0), MATRIX,
    u32((track.displayWidth || track.width) << 16), u32(track.height << 16)
  ]);
  var mdhd = fullbox('mdhd', 0, 0, [u32(0), u32(0), u32(TIMESCALE), u32(0), u16(0x55c4), u16(0)]);
  var hdlr = fullbox('hdlr', 0, 0, [u32(0), Buffer.from('vide'), zeros(12), Buffer.from('VideoHandler\0')]);
  var vmhd = fullbox('vmhd', 0, 1, [zeros(8)]);
  var dinf = box('dinf', [fullbox('dref', 0, 0, [u32(1), fullbox('url ', 0, 1)])]);

  var configBox = box(track.type === 'hvc1' ? 'hvcC' : 'avcC', [track.config]);
  var entryParts = [
    zeros(6), u16(1), // reserved, data_reference_index
    zeros(16),
    u16(track.width), u16(track.height),
    u32(0x00480000), u32(0x00480000), u32(0), u16(1),
    zeros(32), u16(0x18), u16(0xffff),
    configBox
  ];
  // Pixel aspect ratio for anamorphic streams, so the player shows the right shape.
  if (track.sarH && track.sarV && track.sarH !== track.sarV) entryParts.push(box('pasp', [u32(track.sarH), u32(track.sarV)]));
  var sampleEntry = box(track.type, entryParts);
  var stbl = box('stbl', [
    fullbox('stsd', 0, 0, [u32(1), sampleEntry]),
    fullbox('stts', 0, 0, [u32(0)]),
    fullbox('stsc', 0, 0, [u32(0)]),
    fullbox('stsz', 0, 0, [u32(0), u32(0)]),
    fullbox('stco', 0, 0, [u32(0)])
  ]);
  var minf = box('minf', [vmhd, dinf, stbl]);
  var mdia = box('mdia', [mdhd, hdlr, minf]);
  var trak = box('trak', [tkhd, mdia]);
  var mvex = box('mvex', [fullbox('trex', 0, 0, [u32(1), u32(1), u32(0), u32(0), u32(0)])]);
  var moov = box('moov', [mvhd, trak, mvex]);
  return Buffer.concat([ftyp, moov]);
}

// samples: [{ data: Buffer (length-prefixed NALs), duration, key }]
function mediaSegment(seq, baseTime, samples) {
  var mfhd = fullbox('mfhd', 0, 0, [u32(seq)]);
  var tfhd = fullbox('tfhd', 0, 0x020000, [u32(1)]);
  var hi = Math.floor(baseTime / 0x100000000), lo = baseTime % 0x100000000;
  var tfdt = fullbox('tfdt', 1, 0, [u32(hi), u32(lo)]);
  var entries = [];
  var total = 0;
  samples.forEach(function (s) {
    entries.push(u32(s.duration), u32(s.data.length), u32(s.key ? 0x02000000 : 0x01010000));
    total += s.data.length;
  });
  // trun size = 8 hdr + 4 vf + 4 count + 4 offset + 12*n
  var trunSize = 20 + 12 * samples.length;
  var trafSize = 8 + tfhd.length + tfdt.length + trunSize;
  var moofSize = 8 + mfhd.length + trafSize;
  var trun = fullbox('trun', 0, 0x000701, [u32(samples.length), u32(moofSize + 8)].concat(entries));
  var moof = box('moof', [mfhd, box('traf', [tfhd, tfdt, trun])]);
  var mdatHdr = Buffer.alloc(8);
  mdatHdr.writeUInt32BE(total + 8, 0);
  mdatHdr.write('mdat', 4, 'ascii');
  return Buffer.concat([moof, mdatHdr].concat(samples.map(function (s) { return s.data; })));
}

module.exports = { initSegment: initSegment, mediaSegment: mediaSegment, TIMESCALE: TIMESCALE };
