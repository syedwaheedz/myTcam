'use strict';
// Turns RTP access units (arrays of NAL units + 90 kHz timestamp) into fMP4 segments.

var EventEmitter = require('events').EventEmitter;
var util = require('util');
var codec = require('./codec');
var fmp4 = require('./fmp4');

var DEFAULT_DURATION = 3600; // 25 fps at 90 kHz

// Some CP Plus/Dahua recorders encode the main stream anamorphically (e.g. 960x1080, which
// is half-width 1080p) and signal no aspect ratio, so a player renders it tall and squished.
// When the coded frame is portrait, treat it as 16:9 and set a pixel aspect ratio to match.
function gcd(a, b) { while (b) { var t = b; b = a % b; a = t; } return a || 1; }
function aspect(track) {
  if (track.width >= track.height) return; // normal landscape: square pixels
  var dispW = Math.round(track.height * 16 / 9);
  var g = gcd(dispW, track.width);
  track.displayWidth = dispW;
  track.sarH = dispW / g;
  track.sarV = track.width / g;
}

function Remuxer(kind, paramSets) {
  EventEmitter.call(this);
  this.kind = kind; // 'H264' | 'H265'
  this.vps = null; this.sps = null; this.pps = null;
  this.ready = false;     // init segment emitted
  this.started = false;   // first keyframe seen
  this.pending = null;
  this.seq = 1;
  this.decodeTime = 0;
  this.lastTs = null;
  this.lastDuration = DEFAULT_DURATION;
  this.info = null;
  var self = this;
  (paramSets || []).forEach(function (n) { self._param(n); });
}
util.inherits(Remuxer, EventEmitter);

Remuxer.prototype._type = function (nal) {
  return this.kind === 'H265' ? (nal[0] >> 1) & 0x3f : nal[0] & 0x1f;
};

// returns true if the nal was a parameter set
Remuxer.prototype._param = function (nal) {
  var t = this._type(nal);
  var changed = false;
  if (this.kind === 'H265') {
    if (t === 32) { changed = !this.vps || !this.vps.equals(nal); this.vps = nal; }
    else if (t === 33) { changed = !this.sps || !this.sps.equals(nal); this.sps = nal; }
    else if (t === 34) { changed = !this.pps || !this.pps.equals(nal); this.pps = nal; }
    else return false;
  } else {
    if (t === 7) { changed = !this.sps || !this.sps.equals(nal); this.sps = nal; }
    else if (t === 8) { changed = !this.pps || !this.pps.equals(nal); this.pps = nal; }
    else return false;
  }
  if (changed) this.ready = false;
  return true;
};

Remuxer.prototype._isKey = function (nal) {
  var t = this._type(nal);
  return this.kind === 'H265' ? (t >= 16 && t <= 21) : t === 5;
};

Remuxer.prototype._isVcl = function (nal) {
  var t = this._type(nal);
  return this.kind === 'H265' ? t < 32 : (t >= 1 && t <= 5);
};

Remuxer.prototype._emitInit = function () {
  var track;
  if (this.kind === 'H265') {
    if (!this.vps || !this.sps || !this.pps) return false;
    var hi = codec.parseH265Sps(this.sps);
    track = { type: 'hvc1', width: hi.width, height: hi.height, config: codec.hvcC(this.vps, this.sps, this.pps, hi) };
    this.info = { codec: hi.codec, width: hi.width, height: hi.height };
  } else {
    if (!this.sps || !this.pps) return false;
    var ai = codec.parseH264Sps(this.sps);
    track = { type: 'avc1', width: ai.width, height: ai.height, config: codec.avcC(this.sps, this.pps) };
    this.info = { codec: ai.codec, width: ai.width, height: ai.height };
  }
  aspect(track);
  this.ready = true;
  this.emit('init', { codec: this.info.codec, width: track.displayWidth || track.width, height: track.height, data: fmp4.initSegment(track) });
  return true;
};

// au: { nalus: [Buffer], ts: Number (32-bit RTP timestamp) }
Remuxer.prototype.push = function (au) {
  var self = this;
  var key = false;
  var parts = [];
  au.nalus.forEach(function (nal) {
    if (!nal.length) return;
    var t = self._type(nal);
    if (self._param(nal)) return; // parameter sets live in the init segment
    if (self.kind === 'H264' && t === 9) return; // access unit delimiter
    if (self.kind === 'H265' && t === 35) return;
    if (self._isKey(nal)) key = true;
    var len = Buffer.alloc(4);
    len.writeUInt32BE(nal.length, 0);
    parts.push(len, nal);
  });
  if (!parts.length) return;
  if (!this.started) {
    if (!key) return; // wait for the first keyframe
    this.started = true;
  }
  if (!this.ready) {
    if (!key) return; // re-init only on a keyframe
    this._flush(DEFAULT_DURATION);
    if (!this._emitInit()) { this.started = false; return; }
  }
  var sample = { data: Buffer.concat(parts), key: key, ts: au.ts };
  if (this.pending) {
    var d = ((au.ts - this.pending.ts) | 0);
    if (d <= 0 || d > 90000 * 2) d = this.lastDuration; // timestamp jump / wrap / duplicate
    this.lastDuration = d;
    this._out(this.pending, d);
  }
  this.pending = sample;
};

Remuxer.prototype._flush = function (d) {
  if (this.pending && this.ready) this._out(this.pending, d || this.lastDuration);
  this.pending = null;
};

Remuxer.prototype._out = function (s, duration) {
  var seg = fmp4.mediaSegment(this.seq++, this.decodeTime, [{ data: s.data, duration: duration, key: s.key }]);
  this.decodeTime += duration;
  this.emit('segment', seg, s.key);
};

module.exports = Remuxer;
