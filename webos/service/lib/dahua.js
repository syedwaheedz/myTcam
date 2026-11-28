'use strict';
// Dahua-compatible HTTP API (used by CP Plus, and other Dahua OEM recorders).

var http = require('http');
var Auth = require('./digest').Auth;

function Device(cfg) {
  this.host = cfg.host;
  this.httpPort = parseInt(cfg.httpPort || 80, 10);
  this.rtspPort = parseInt(cfg.rtspPort || 554, 10);
  this.user = cfg.user || 'admin';
  this.pass = cfg.pass || '';
  this.auth = new Auth(this.user, this.pass);
  this.queue = [];
  this.active = 0;
  this.maxParallel = 2; // recorders get slow with many parallel CGI calls
}

Device.prototype._raw = function (path, timeout) {
  var self = this;
  return new Promise(function (resolve, reject) {
    var headers = { 'User-Agent': 'myTcam-webOS/1.0', Connection: 'keep-alive' };
    var a = self.auth.header('GET', path);
    if (a) headers.Authorization = a;
    var req = http.request({ host: self.host, port: self.httpPort, path: path, method: 'GET', headers: headers }, function (res) {
      var chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) });
      });
    });
    req.setTimeout(timeout || self.httpTimeout || 8000, function () { req.destroy(new Error('Recorder did not answer (HTTP ' + self.host + ':' + self.httpPort + ')')); });
    req.on('error', reject);
    req.end();
  });
};

Device.prototype._get = function (path, timeout) {
  var self = this;
  return this._raw(path, timeout).then(function (res) {
    if (res.status === 401 && res.headers['www-authenticate']) {
      self.auth.setChallenge(res.headers['www-authenticate']);
      return self._raw(path, timeout);
    }
    return res;
  }).then(function (res) {
    if (res.status === 401) throw httpError(401, 'Wrong username or password');
    if (res.status >= 400) throw httpError(res.status, 'Recorder returned HTTP ' + res.status + ' for ' + path.split('?')[0]);
    return res;
  });
};

// limit parallel requests per device
Device.prototype.get = function (path, timeout) {
  var self = this;
  return new Promise(function (resolve, reject) {
    self.queue.push({ path: path, timeout: timeout, resolve: resolve, reject: reject });
    self._pump();
  });
};

Device.prototype._pump = function () {
  var self = this;
  while (this.active < this.maxParallel && this.queue.length) {
    var job = this.queue.shift();
    this.active++;
    this._get(job.path, job.timeout).then(job.resolve, job.reject).then(function () {
      self.active--;
      self._pump();
    });
  }
};

function httpError(status, msg) {
  var e = new Error(msg);
  e.status = status;
  return e;
}

// "key=value" lines -> object
function parseKv(text) {
  var out = {};
  String(text).split(/\r?\n/).forEach(function (line) {
    var i = line.indexOf('=');
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  });
  return out;
}

Device.prototype.info = function () {
  var self = this;
  var result = { host: this.host };
  return this.get('/cgi-bin/magicBox.cgi?action=getSystemInfo').then(function (res) {
    var kv = parseKv(res.body.toString('utf8'));
    result.deviceType = kv.deviceType || kv.updateSerial || '';
    result.serial = kv.serialNumber || '';
    return self.get('/cgi-bin/configManager.cgi?action=getConfig&name=ChannelTitle').catch(function () { return null; });
  }).then(function (res) {
    var names = [];
    if (res) {
      var kv = parseKv(res.body.toString('utf8'));
      Object.keys(kv).forEach(function (k) {
        var m = /ChannelTitle\[(\d+)\]\.Name$/.exec(k);
        if (m) names[parseInt(m[1], 10)] = kv[k];
      });
    }
    result.channels = [];
    for (var i = 0; i < names.length; i++) result.channels.push({ id: i + 1, name: names[i] || ('CAM ' + (i + 1)) });
    return result;
  });
};

Device.prototype.snapshot = function (channel) {
  return this.get('/cgi-bin/snapshot.cgi?channel=' + encodeURIComponent(channel), 10000);
};

Device.prototype.ptz = function (channel, action, code, speed) {
  var path = '/cgi-bin/ptz.cgi?action=' + (action === 'stop' ? 'stop' : 'start') +
    '&channel=' + encodeURIComponent(channel) + '&code=' + encodeURIComponent(code) +
    '&arg1=0&arg2=' + encodeURIComponent(speed || 4) + '&arg3=0';
  return this.get(path);
};

function pad(n) { return (n < 10 ? '0' : '') + n; }

// "2026-11-28 10:00:00" style for CGI search
function cgiTime(d) {
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + '%20' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
}

// "2026_11_28_10_00_00" style for RTSP playback
function rtspTime(d) {
  return d.getFullYear() + '_' + pad(d.getMonth() + 1) + '_' + pad(d.getDate()) + '_' + pad(d.getHours()) + '_' + pad(d.getMinutes()) + '_' + pad(d.getSeconds());
}

// Search recordings for one channel between two Date objects (recorder local time).
Device.prototype.findRecordings = function (channel, start, end) {
  var self = this;
  var obj = null;
  var files = [];
  return this.get('/cgi-bin/mediaFileFind.cgi?action=factory.create').then(function (res) {
    var kv = parseKv(res.body.toString('utf8'));
    obj = kv.result;
    if (!obj) throw new Error('Recording search is not supported by this recorder');
    return self.get('/cgi-bin/mediaFileFind.cgi?action=findFile&object=' + obj +
      '&condition.Channel=' + channel + '&condition.StartTime=' + cgiTime(start) +
      '&condition.EndTime=' + cgiTime(end) + '&condition.Types[0]=dav');
  }).then(function next() {
    return self.get('/cgi-bin/mediaFileFind.cgi?action=findNextFile&object=' + obj + '&count=100').then(function (res) {
      var kv = parseKv(res.body.toString('utf8'));
      var found = parseInt(kv.found || '0', 10);
      for (var i = 0; i < found; i++) {
        var p = 'items[' + i + '].';
        if (!kv[p + 'StartTime']) continue;
        files.push({
          start: kv[p + 'StartTime'],
          end: kv[p + 'EndTime'],
          size: parseInt(kv[p + 'Length'] || '0', 10),
          events: Object.keys(kv).filter(function (k) { return k.indexOf(p + 'Events[') === 0; }).map(function (k) { return kv[k]; })
        });
      }
      if (found >= 100 && files.length < 1000) return next();
      return null;
    });
  }).then(function () {
    return self.get('/cgi-bin/mediaFileFind.cgi?action=close&object=' + obj).catch(function () {});
  }).then(function () {
    if (obj) self.get('/cgi-bin/mediaFileFind.cgi?action=destroy&object=' + obj).catch(function () {});
    return files;
  }, function (err) {
    if (obj) self.get('/cgi-bin/mediaFileFind.cgi?action=destroy&object=' + obj).catch(function () {});
    throw err;
  });
};

Device.prototype.liveUrl = function (channel, subtype) {
  return 'rtsp://' + this.host + ':' + this.rtspPort + '/cam/realmonitor?channel=' + channel + '&subtype=' + (subtype || 0);
};

Device.prototype.playbackUrl = function (channel, start, end) {
  return 'rtsp://' + this.host + ':' + this.rtspPort + '/cam/playback?channel=' + channel +
    '&starttime=' + rtspTime(start) + '&endtime=' + rtspTime(end);
};

// Parse "2026-11-28 10:00:00" (recorder local time) into a Date in the same wall-clock time.
function parseLocal(s) {
  var m = /(\d{4})-(\d{1,2})-(\d{1,2})[ T_](\d{1,2}):(\d{1,2}):(\d{1,2})/.exec(String(s));
  if (!m) return null;
  return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
}

module.exports = { Device: Device, parseKv: parseKv, parseLocal: parseLocal };
