/* MSE player: receives fMP4 over WebSocket from the bridge and plays it in a <video>. */
(function (global) {
  'use strict';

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
    this.retries++;
    var delay = Math.min(15000, 1000 * Math.pow(2, Math.min(this.retries, 4)));
    this.emit('status', (this.lastError ? this.lastError + ' — ' : 'Connection lost — ') + 'retrying in ' + Math.round(delay / 1000) + ' s');
    this.reconnectTimer = setTimeout(function () { self.reconnectTimer = null; self._connect(); }, delay);
  };

  StreamPlayer.prototype._onMeta = function (m) {
    if (m.type === 'error') { this.lastError = m.message; this.emit('error', m.message); return; }
    if (m.type === 'end') { this.ended = true; return; }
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
      if (!this.playing && end > 0) { this.playing = true; this.emit('playing'); }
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
  };

  global.StreamPlayer = StreamPlayer;
})(window);
