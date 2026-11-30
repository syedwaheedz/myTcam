/* MSE player: receives fMP4 over WebSocket from the bridge and plays it in a <video>.
   Audio (G.711) rides a side channel and plays through Web Audio, since MSE can't decode it. */
(function (global) {
  'use strict';

  // G.711 expansion tables (byte -> signed 16-bit sample), built once.
  function buildAlaw() {
    var t = new Int16Array(256);
    for (var a = 0; a < 256; a++) {
      var x = a ^ 0x55, m = (x & 0x0f) << 4, seg = (x & 0x70) >> 4, v;
      if (seg === 0) v = m + 8; else if (seg === 1) v = m + 0x108; else v = (m + 0x108) << (seg - 1);
      t[a] = (x & 0x80) ? v : -v;
    }
    return t;
  }
  function buildUlaw() {
    var t = new Int16Array(256);
    for (var u = 0; u < 256; u++) {
      var x = ~u & 0xff, v = (((x & 0x0f) << 3) + 0x84) << ((x & 0x70) >> 4);
      t[u] = (x & 0x80) ? (0x84 - v) : (v - 0x84);
    }
    return t;
  }
  var ALAW = buildAlaw(), ULAW = buildUlaw();

  function StreamPlayer(video, opts) {
    this.video = video;
    this.opts = opts || {};
    this.live = this.opts.mode !== 'playback';
    this.ws = null;
    this.ms = null;
    this.sb = null;
    this.queue = [];
    this.closed = false;
    this.lastData = 0;
    this.timer = null;
    this.retries = 0;
    this.listeners = {};
  }

  StreamPlayer.supports = function (codec) {
    var MS = global.MediaSource || global.WebKitMediaSource;
    return !!(MS && MS.isTypeSupported('video/mp4; codecs="' + codec + '"'));
  };

  StreamPlayer.prototype.on = function (ev, fn) { (this.listeners[ev] = this.listeners[ev] || []).push(fn); return this; };
  StreamPlayer.prototype.emit = function (ev, a) { (this.listeners[ev] || []).forEach(function (f) { f(a); }); };

  // base: bridge base URL; msg: { token, ch, sub, mode, start, end }
  StreamPlayer.prototype.start = function (base, msg) {
    this.base = base;
    this.msg = msg;
    this._connect();
    var self = this;
    this.timer = setInterval(function () { self._tick(); }, 500);
  };

  StreamPlayer.prototype._connect = function () {
    var self = this;
    if (this.closed) return;
    this._teardownMedia();
    this.emit('status', 'Connecting…');
    var ws = new WebSocket(this.base.replace(/^http/, 'ws') + '/api/stream');
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    this.lastData = Date.now();
    this.gotInit = false;
    this.info = null;
    ws.onopen = function () { ws.send(JSON.stringify(self.msg)); };
    ws.onmessage = function (e) {
      self.lastData = Date.now();
      if (typeof e.data === 'string') return self._onMeta(JSON.parse(e.data));
      var u = new Uint8Array(e.data);
      // Audio frames are tagged "AUD1"; no fMP4 box can start with those bytes.
      if (u.length > 4 && u[0] === 0x41 && u[1] === 0x55 && u[2] === 0x44 && u[3] === 0x31) return self._audioFrame(u.subarray(4));
      if (!self.unsupported) self._append(e.data);
    };
    ws.onclose = function () {
      if (ws !== self.ws || self.closed) return;
      if (self.ended && !self.live) { self.emit('status', 'End of recording'); return; }
      self._scheduleReconnect();
    };
    ws.onerror = function () { /* onclose follows */ };
  };

  StreamPlayer.prototype._scheduleReconnect = function () {
    var self = this;
    if (this.closed || this.reconnectTimer) return;
    // A wrong password / unidentified login will not fix itself; retrying only adds noise.
    if (this.lastError && /not identified|rejected the login/.test(this.lastError)) { this.emit('status', this.lastError); return; }
    // A channel that never produces video (no camera on it) should stop trying, so the grid
    // does not keep reconnecting to empty channels. A 404 means that channel has no source.
    if (this.opts.giveUpNoVideo && !this.everPlayed) {
      if (/404|not found|no camera|no video/i.test(this.lastError || '')) { this.emit('novideo'); return; }
      if (!this.giveUpAt) this.giveUpAt = Date.now() + this.opts.giveUpNoVideo;
      if (Date.now() >= this.giveUpAt) { this.emit('novideo'); return; }
    }
    this.retries++;
    var delay = Math.min(15000, 1000 * Math.pow(2, Math.min(this.retries, 4)));
    this.emit('status', (this.lastError ? this.lastError + ' — ' : 'Connection lost — ') + 'retrying in ' + Math.round(delay / 1000) + ' s');
    this.reconnectTimer = setTimeout(function () { self.reconnectTimer = null; self._connect(); }, delay);
  };

  StreamPlayer.prototype._onMeta = function (m) {
    if (m.type === 'error') { this.lastError = m.message; this.emit('error', m.message); return; }
    if (m.type === 'end') { this.ended = true; return; }
    if (m.type === 'audio') { this.audioCodec = m.codec; this.audioRate = m.rate || 8000; this.emit('audio', m); return; }
    if (m.type === 'connected') { this.emit('status', 'Waiting for video…'); return; }
    if (m.type === 'status') { this.emit('status', m.message); return; }
    if (m.type === 'init') {
      this.info = m;
      this.emit('info', m);
      if (!StreamPlayer.supports(m.codec)) {
        this.unsupported = true;
        this.emit('unsupported', m);
        return;
      }
      if (!this.ms) this._createMedia(m.codec);
      this.lastError = null;
      this.retries = 0;
    }
  };

  StreamPlayer.prototype._createMedia = function (codec) {
    var self = this;
    var MS = global.MediaSource || global.WebKitMediaSource;
    this.ms = new MS();
    this.queue = [];
    this.video.src = URL.createObjectURL(this.ms);
    this.ms.addEventListener('sourceopen', function () {
      try {
        self.sb = self.ms.addSourceBuffer('video/mp4; codecs="' + codec + '"');
      } catch (e) {
        self.unsupported = true;
        self.emit('unsupported', self.info);
        return;
      }
      self.sb.addEventListener('updateend', function () { self._pump(); });
      self.sb.addEventListener('error', function () { self.emit('status', 'Decoder error'); });
      self._pump();
    });
    var p = this.video.play();
    if (p && p.catch) p.catch(function () {});
  };

  // ---- audio (Web Audio): decode G.711 and schedule gaplessly ----
  StreamPlayer.prototype._audioCtx = function () {
    if (this.ctx) return this.ctx;
    var AC = global.AudioContext || global.webkitAudioContext;
    if (!AC) return null;
    this.ctx = new AC();
    this.gain = this.ctx.createGain();
    this.gain.gain.value = this.audioMuted ? 0 : 1;
    this.gain.connect(this.ctx.destination);
    return this.ctx;
  };
  StreamPlayer.prototype._audioFrame = function (bytes) {
    this.hasAudio = true;
    if (this.audioMuted) return;
    var ctx = this._audioCtx();
    if (!ctx) return;
    if (ctx.state === 'suspended') ctx.resume();
    var tbl = this.audioCodec === 'ulaw' ? ULAW : ALAW, n = bytes.length;
    var buf = ctx.createBuffer(1, n, this.audioRate || 8000), ch = buf.getChannelData(0);
    for (var i = 0; i < n; i++) ch[i] = tbl[bytes[i]] / 32768;
    var src = ctx.createBufferSource();
    src.buffer = buf; src.connect(this.gain);
    var now = ctx.currentTime;
    // Keep a small lead; if we fall behind (underrun), resync to a fresh lead.
    if (!this.nextAudio || this.nextAudio < now) this.nextAudio = now + 0.2;
    src.start(this.nextAudio);
    this.nextAudio += buf.duration;
  };
  StreamPlayer.prototype.setAudioMuted = function (muted) {
    this.audioMuted = muted;
    if (this.gain) this.gain.gain.value = muted ? 0 : 1;
    if (!muted && this.ctx && this.ctx.state === 'suspended') this.ctx.resume();
  };

  StreamPlayer.prototype._append = function (buf) {
    this.queue.push(buf);
    if (this.queue.length > 400 && this.sb) {
      // way behind: keep init segments and drop the rest; the next keyframe recovers
      this.queue = [];
    }
    this._pump();
  };

  StreamPlayer.prototype._pump = function () {
    if (!this.sb || this.sb.updating || !this.queue.length) return;
    if (this.ms.readyState !== 'open') return;
    try {
      this.sb.appendBuffer(this.queue.shift());
    } catch (e) {
      if (e.name === 'QuotaExceededError') this._trim(true);
    }
  };

  StreamPlayer.prototype._trim = function (force) {
    var v = this.video, sb = this.sb;
    if (!sb || sb.updating || !v.buffered.length) return;
    var start = v.buffered.start(0);
    var keep = this.live ? 8 : 30;
    if (force || v.currentTime - start > keep * 2) {
      try { sb.remove(start, Math.max(start, v.currentTime - keep)); } catch (e) { /* ignore */ }
    }
  };

  StreamPlayer.prototype._tick = function () {
    var v = this.video;
    if (v.buffered.length) {
      var end = v.buffered.end(v.buffered.length - 1);
      if (!this.playing && end > 0) { this.playing = true; this.everPlayed = true; this.emit('playing'); }
      if (this.live) {
        // stay close to the live edge
        if (end - v.currentTime > 1.5 || v.currentTime < v.buffered.start(0)) v.currentTime = Math.max(v.buffered.start(0), end - 0.25);
      } else if (v.currentTime < v.buffered.start(0)) {
        v.currentTime = v.buffered.start(0);
      }
      if (v.paused && !this.userPaused) { var p = v.play(); if (p && p.catch) p.catch(function () {}); }
      this._trim(false);
    }
    // stalled stream: reconnect
    // before the first picture allow time for an InstaOn connection to come up
    var stallMs = this.info ? 12000 : 45000;
    if (!this.unsupported && this.ws && Date.now() - this.lastData > stallMs && !(this.ended && !this.live)) {
      this.lastError = 'No video from recorder';
      try { this.ws.close(); } catch (e) { /* ignore */ }
      this.ws = null;
      this._scheduleReconnect();
    }
  };

  StreamPlayer.prototype._teardownMedia = function () {
    if (this.ws) { var w = this.ws; this.ws = null; try { w.close(); } catch (e) { /* ignore */ } }
    this.sb = null;
    this.queue = [];
    this.playing = false;
    this.unsupported = false;
    this.ended = false;
    if (this.ms) {
      try { if (this.ms.readyState === 'open') this.ms.endOfStream(); } catch (e) { /* ignore */ }
      this.ms = null;
    }
    try {
      this.video.pause();
      this.video.removeAttribute('src');
      this.video.load();
    } catch (e2) { /* ignore */ }
  };

  StreamPlayer.prototype.stop = function () {
    this.closed = true;
    clearInterval(this.timer);
    clearTimeout(this.reconnectTimer);
    this._teardownMedia();
    if (this.ctx) { try { this.ctx.close(); } catch (e) { /* ignore */ } this.ctx = null; this.gain = null; this.nextAudio = 0; }
  };

  // Stop streaming but KEEP the video on its last decoded frame (don't clear src). Used by the
  // grid cycler so a tile keeps showing a still image after its turn, while the decoder is freed.
  // Capturing a hardware-decoded video to a canvas returns black on many TVs, so the frozen
  // <video> element itself is the thumbnail.
  StreamPlayer.prototype.freeze = function () {
    this.closed = true;
    clearInterval(this.timer);
    clearTimeout(this.reconnectTimer);
    if (this.ws) { var w = this.ws; this.ws = null; try { w.close(); } catch (e) { /* ignore */ } }
    try { if (this.ms && this.ms.readyState === 'open') this.ms.endOfStream(); } catch (e) { /* ignore */ }
    try { this.video.pause(); } catch (e) { /* ignore */ }
    if (this.ctx) { try { this.ctx.close(); } catch (e) { /* ignore */ } this.ctx = null; this.gain = null; this.nextAudio = 0; }
  };

  global.StreamPlayer = StreamPlayer;
})(window);
