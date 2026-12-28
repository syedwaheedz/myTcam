'use strict';
// "Smart detection": checks camera pictures for people and vehicles on this device and turns
// what it finds into events, like the recorder's own alarms. Only runs while alerts are armed.
//
// Loop, one camera at a time: take a snapshot, compare it with that camera's last picture,
// and only if enough of it changed (or a minute has passed) run the detection model.

var EventEmitter = require('events').EventEmitter;
var util = require('util');

// opts: { detector, cameras() -> [{ rec, ch }], snapshot(rec, ch) -> Promise<Buffer jpeg>,
//         settings() -> { every, minScore, objects }, armed() -> bool, log }
function SmartWatch(opts) {
  EventEmitter.call(this);
  this.opts = opts;
  this.log = opts.log || function () {};
  this.cams = {};            // "rec:ch" -> { thumb, checkedAt, runAt, lastFound }
  this.idx = 0;
  this.running = false;
  this.state = 'off';
  this.detail = '';
  this.stats = { frames: 0, runs: 0, found: 0, ms: 0 };
}
util.inherits(SmartWatch, EventEmitter);

SmartWatch.prototype._set = function (state, detail) {
  if (state === this.state && detail === this.detail) return;
  this.state = state; this.detail = detail || '';
  this.emit('state', { state: state, detail: this.detail });
};

SmartWatch.prototype.start = function () {
  if (this.running) return;
  this.running = true;
  var self = this;
  this._set('loading', 'preparing detection');
  this.opts.detector.load().then(function () {
    if (!self.running) return;
    self._set('running', self.opts.detector.backend);
    self._loop();
  }, function (e) {
    self.running = false;
    self._set('error', e.message);
  });
};

SmartWatch.prototype.stop = function () {
  this.running = false;
  clearTimeout(this.timer);
  this._set('off', '');
};

SmartWatch.prototype._next = function (ms) {
  var self = this;
  clearTimeout(this.timer);
  if (!this.running) return;
  this.timer = setTimeout(function () { self._loop(); }, ms);
  if (this.timer.unref) this.timer.unref();
};

SmartWatch.prototype._loop = function () {
  var self = this;
  if (!this.running) return;
  if (!this.opts.armed()) { this._set('idle', 'not armed now'); return this._next(15000); }
  var cams = this.opts.cameras();
  if (!cams.length) { this._set('idle', 'no cameras'); return this._next(10000); }
  var s = this.opts.settings();
  var now = Date.now();
  // the next camera that is due
  var pick = null;
  for (var n = 0; n < cams.length; n++) {
    var c = cams[(this.idx + n) % cams.length];
    var st = this.cams[c.rec.id + ':' + c.ch];
    if (!st || (!(st.skipUntil > now) && now - st.checkedAt >= s.every * 1000)) { pick = c; this.idx = (this.idx + n + 1) % cams.length; break; }
  }
  if (!pick) return this._next(300);
  this._set('running', this.opts.detector.backend + ', ' + cams.length + ' camera' + (cams.length > 1 ? 's' : ''));
  var key = pick.rec.id + ':' + pick.ch;
  this.checkCamera(pick, s).then(function () {
    self.cams[key].fails = 0;
    self._next(150);
  }, function (e) {
    // a camera that keeps failing (no camera on that channel, say) is left alone for a while
    var st = self.cams[key];
    st.fails = (st.fails || 0) + 1;
    if (st.fails >= 3) { st.skipUntil = Date.now() + 10 * 60000; st.fails = 0; }
    if (st.fails <= 1) self.log('[detect] ' + pick.rec.name + ' CAM ' + pick.ch + ': ' + e.message);
    self._next(1000);
  });
};

// Check one camera now. Resolves the objects found (or null when nothing was run).
SmartWatch.prototype.checkCamera = function (cam, s) {
  var self = this, det = this.opts.detector;
  var key = cam.rec.id + ':' + cam.ch;
  var st = this.cams[key] || (this.cams[key] = { thumb: null, checkedAt: 0, runAt: 0, lastFound: 0, fails: 0, skipUntil: 0 });
  st.checkedAt = Date.now();
  return this.opts.snapshot(cam.rec, cam.ch).then(function (jpeg) {
    var img = det.decode(jpeg);
    self.stats.frames++;
    var th = det.thumb(img);
    var change = det.changed(st.thumb, th);
    st.thumb = th;
    // run the model on a change, and at least once a minute (someone standing still)
    if (change < 0.004 && Date.now() - st.runAt < 60000) return null;
    st.runAt = Date.now();
    return det.detect(img, s.minScore).then(function (objs) {
      self.stats.runs++; self.stats.ms = det.lastMs;
      var wanted = objs.filter(function (o) { return o.kind === 'person' || (s.objects === 'all' && o.kind === 'vehicle'); });
      if (!wanted.length) return objs;
      // the same thing still in view: one event per camera per gap (at least 30 s)
      if (Date.now() - st.lastFound < (s.gap || 30) * 1000) return objs;
      st.lastFound = Date.now();
      self.stats.found++;
      var people = wanted.filter(function (o) { return o.kind === 'person'; }).length;
      var vehicles = wanted.length - people;
      self.emit('found', {
        rec: cam.rec, ch: cam.ch, objects: wanted, people: people, vehicles: vehicles,
        snapshot: det.annotate(img, wanted)
      });
      return objs;
    });
  });
};

module.exports = { SmartWatch: SmartWatch };
