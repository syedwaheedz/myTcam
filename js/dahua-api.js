// Dahua / CP Plus DVR HTTP API client (documented CGI interface, HTTP Digest auth)

var DahuaAPI = (function () {
  'use strict';

  var config = { host: '', port: 80, user: '', pass: '', channelBase: 1 };
  var nc = 0;
  var challenge = null;

  function baseUrl() {
    var p = config.port === 80 ? '' : ':' + config.port;
    return 'http://' + config.host + p;
  }

  // Channels are 1-based in the UI; some firmware numbers CGI channels from 0.
  function cgiChannel(channel) {
    return (channel || 1) - 1 + config.channelBase;
  }

  function randomHex(bytes) {
    var a = new Uint8Array(bytes);
    crypto.getRandomValues(a);
    return Array.prototype.map.call(a, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
  }

  function parseChallenge(header) {
    var parts = {};
    var re = /(\w+)=(?:"([^"]*)"|([^\s,]+))/g;
    var m;
    while ((m = re.exec(header)) !== null) parts[m[1]] = m[2] !== undefined ? m[2] : m[3];
    return parts;
  }

  function digestHeader(method, uri) {
    if (!challenge) return null;
    nc++;
    var ncHex = ('00000000' + nc.toString(16)).slice(-8);
    var cnonce = randomHex(8);
    var ha1 = MD5(config.user + ':' + challenge.realm + ':' + config.pass);
    var ha2 = MD5(method + ':' + uri);
    var useQop = challenge.qop && challenge.qop.split(',').map(function (q) { return q.trim(); }).indexOf('auth') !== -1;
    var response = useQop
      ? MD5(ha1 + ':' + challenge.nonce + ':' + ncHex + ':' + cnonce + ':auth:' + ha2)
      : MD5(ha1 + ':' + challenge.nonce + ':' + ha2);
    var h = 'Digest username="' + config.user + '", realm="' + challenge.realm +
      '", nonce="' + challenge.nonce + '", uri="' + uri + '", response="' + response + '"';
    if (useQop) h += ', qop=auth, nc=' + ncHex + ', cnonce="' + cnonce + '"';
    if (challenge.opaque) h += ', opaque="' + challenge.opaque + '"';
    return h;
  }

  function acceptChallenge(xhrOrHeaders) {
    var h = typeof xhrOrHeaders.getResponseHeader === 'function'
      ? xhrOrHeaders.getResponseHeader('WWW-Authenticate')
      : xhrOrHeaders.get('WWW-Authenticate');
    if (!h || h.indexOf('Digest') === -1) return false;
    var c = parseChallenge(h);
    if (c.algorithm && c.algorithm.toUpperCase() !== 'MD5') {
      throw { status: 401, message: 'DVR asks for ' + c.algorithm + ' digest. Allow MD5 under System > Security on the DVR' };
    }
    challenge = c;
    nc = 0;
    return true;
  }

  function request(method, path, opts) {
    opts = opts || {};
    return new Promise(function (resolve, reject) {
      // attempt 0 may reuse a cached nonce; a 401 then means the nonce went stale, so retry once
      function send(attempt) {
        var xhr = new XMLHttpRequest();
        xhr.open(method, baseUrl() + path, true);
        xhr.timeout = opts.timeout || 10000;
        if (opts.responseType) xhr.responseType = opts.responseType;
        var auth = digestHeader(method, path);
        if (auth) xhr.setRequestHeader('Authorization', auth);

        xhr.onload = function () {
          if (xhr.status === 200) {
            var body = opts.responseType ? xhr.response : xhr.responseText;
            if (!opts.responseType && /Authority:\s*check failure/i.test(body)) {
              reject({ status: 403, message: 'Account lacks permission for this action' });
              return;
            }
            resolve({ status: 200, data: body });
          } else if (xhr.status === 401 && attempt === 0) {
            var fresh;
            try { fresh = acceptChallenge(xhr); } catch (e) { reject(e); return; }
            if (fresh) { send(1); return; }
            challenge = null;
            reject({ status: 401, message: 'DVR did not offer Digest login' });
          } else if (xhr.status === 401) {
            challenge = null;
            reject({ status: 401, message: 'Invalid credentials' });
          } else {
            reject({ status: xhr.status, message: xhr.statusText || 'HTTP ' + xhr.status });
          }
        };
        xhr.onerror = function () { reject({ status: 0, message: 'Network error (unreachable or blocked)' }); };
        xhr.ontimeout = function () { reject({ status: 0, message: 'Request timeout' }); };
        xhr.send(null);
      }
      send(0);
    });
  }

  function get(path, opts) { return request('GET', path, opts); }

  function ensureAuth() {
    return challenge ? Promise.resolve() : get('/cgi-bin/magicBox.cgi?action=getDeviceType');
  }

  function parseKV(text) {
    var result = {};
    text.split('\n').forEach(function (line) {
      line = line.trim();
      var eq = line.indexOf('=');
      if (eq > 0) result[line.substring(0, eq).trim()] = line.substring(eq + 1).trim();
    });
    return result;
  }

  function init(cfg) {
    config.host = cfg.host || '';
    config.port = parseInt(cfg.port, 10) || 80;
    config.user = cfg.user || 'admin';
    config.pass = cfg.pass || '';
    config.channelBase = parseInt(cfg.channelBase, 10) === 0 ? 0 : 1;
    nc = 0;
    challenge = null;
  }

  function getDeviceInfo() {
    return get('/cgi-bin/magicBox.cgi?action=getSystemInfo').then(function (res) { return parseKV(res.data); });
  }

  function getConfig(name) {
    return get('/cgi-bin/configManager.cgi?action=getConfig&name=' + encodeURIComponent(name))
      .then(function (res) { return parseKV(res.data); });
  }

  function getSnapshot(channel) {
    return get('/cgi-bin/snapshot.cgi?channel=' + cgiChannel(channel), { responseType: 'blob', timeout: 15000 })
      .then(function (res) { return res.data; });
  }

  // MJPEG over fetch so the Digest header can be attached; frames are split on JPEG SOI/EOI markers.
  function openMjpeg(channel, subtype, onFrame, onError) {
    var controller = new AbortController();
    var path = '/cgi-bin/mjpg/video.cgi?channel=' + cgiChannel(channel) + '&subtype=' + (subtype != null ? subtype : 1);
    var stopped = false;

    function start(attempt) {
      return fetch(baseUrl() + path, {
        headers: challenge ? { Authorization: digestHeader('GET', path) } : {},
        signal: controller.signal
      }).then(function (res) {
        if (res.status === 401 && attempt === 0 && acceptChallenge(res.headers)) return start(1);
        if (!res.ok || !res.body) throw { status: res.status, message: 'MJPEG unavailable (HTTP ' + res.status + ')' };
        return pump(res.body.getReader());
      });
    }

    function pump(reader) {
      var buf = new Uint8Array(0);
      function read() {
        return reader.read().then(function (r) {
          if (r.done || stopped) return;
          var next = new Uint8Array(buf.length + r.value.length);
          next.set(buf);
          next.set(r.value, buf.length);
          buf = next;
          var soi = -1;
          for (var i = 0; i < buf.length - 1; i++) {
            if (buf[i] === 0xff && buf[i + 1] === 0xd8 && soi < 0) soi = i;
            else if (soi >= 0 && buf[i] === 0xff && buf[i + 1] === 0xd9) {
              onFrame(new Blob([buf.subarray(soi, i + 2)], { type: 'image/jpeg' }));
              buf = buf.slice(i + 2);
              i = -1;
              soi = -1;
            }
          }
          if (buf.length > 4 * 1024 * 1024) buf = new Uint8Array(0);
          return read();
        });
      }
      return read();
    }

    ensureAuth().then(function () { return start(0); }).catch(function (err) {
      if (!stopped && onError) onError(err);
    });
    return { stop: function () { stopped = true; controller.abort(); } };
  }

  function rtspUrl(channel, subtype) {
    return 'rtsp://' + encodeURIComponent(config.user) + ':' + encodeURIComponent(config.pass) + '@' +
      config.host + ':554/cam/realmonitor?channel=' + (channel || 1) + '&subtype=' + (subtype != null ? subtype : 1);
  }

  function rtspPlaybackUrl(channel, startTime, endTime) {
    function fmt(t) { return t.replace(/[-: T]/g, '_'); }
    return 'rtsp://' + encodeURIComponent(config.user) + ':' + encodeURIComponent(config.pass) + '@' +
      config.host + ':554/cam/playback?channel=' + (channel || 1) +
      '&starttime=' + fmt(startTime) + '&endtime=' + fmt(endTime);
  }

  // PTZ: straight moves use arg2 as speed; diagonals use arg1 and arg2.
  function ptzArgs(code, speed) {
    var diag = /^(LeftUp|RightUp|LeftDown|RightDown)$/.test(code);
    return '&arg1=' + (diag ? speed : 0) + '&arg2=' + speed + '&arg3=0';
  }

  function ptzStart(channel, code, speed) {
    return get('/cgi-bin/ptz.cgi?action=start&channel=' + cgiChannel(channel) + '&code=' + code + ptzArgs(code, speed || 4));
  }

  function ptzStop(channel, code, speed) {
    return get('/cgi-bin/ptz.cgi?action=stop&channel=' + cgiChannel(channel) + '&code=' + code + ptzArgs(code, speed || 4));
  }

  function ptzGotoPreset(channel, preset) {
    return get('/cgi-bin/ptz.cgi?action=start&channel=' + cgiChannel(channel) +
      '&code=GotoPreset&arg1=0&arg2=' + preset + '&arg3=0');
  }

  function ptzGetPresets(channel) {
    return get('/cgi-bin/ptz.cgi?action=getPresets&channel=' + cgiChannel(channel)).then(function (res) {
      var kv = parseKV(res.data);
      var presets = {};
      Object.keys(kv).forEach(function (k) {
        var m = k.match(/presets\[(\d+)\]\.(Index|Name)$/);
        if (m) {
          presets[m[1]] = presets[m[1]] || {};
          presets[m[1]][m[2]] = kv[k];
        }
      });
      return Object.keys(presets).map(function (k) { return presets[k]; });
    });
  }

  function findRecordings(channel, startTime, endTime) {
    var objectId;
    function cleanup() {
      if (!objectId) return;
      get('/cgi-bin/mediaFileFind.cgi?action=close&object=' + objectId).catch(function () {});
      get('/cgi-bin/mediaFileFind.cgi?action=destroy&object=' + objectId).catch(function () {});
    }
    return get('/cgi-bin/mediaFileFind.cgi?action=factory.create').then(function (res) {
      objectId = parseKV(res.data).result;
      if (!objectId) throw { status: 0, message: 'Recording search not supported' };
      return get('/cgi-bin/mediaFileFind.cgi?action=findFile&object=' + objectId +
        '&condition.Channel=' + cgiChannel(channel) +
        '&condition.StartTime=' + encodeURIComponent(startTime) +
        '&condition.EndTime=' + encodeURIComponent(endTime) +
        '&condition.Types[0]=dav');
    }).then(function () {
      return get('/cgi-bin/mediaFileFind.cgi?action=findNextFile&object=' + objectId + '&count=100');
    }).then(function (res) {
      cleanup();
      return parseRecordings(res.data);
    }, function (err) {
      cleanup();
      throw err;
    });
  }

  function parseRecordings(text) {
    var items = [];
    text.split('\n').forEach(function (line) {
      var m = line.trim().match(/^items\[(\d+)\]\.(\w+)(?:\[0\])?=(.*)$/);
      if (m) {
        var idx = parseInt(m[1], 10);
        items[idx] = items[idx] || {};
        items[idx][m[2]] = m[3];
      }
    });
    return items.filter(Boolean);
  }

  return {
    init: init,
    testConnection: getDeviceInfo,
    getDeviceInfo: getDeviceInfo,
    getConfig: getConfig,
    getSnapshot: getSnapshot,
    openMjpeg: openMjpeg,
    rtspUrl: rtspUrl,
    rtspPlaybackUrl: rtspPlaybackUrl,
    ptzStart: ptzStart,
    ptzStop: ptzStop,
    ptzGotoPreset: ptzGotoPreset,
    ptzGetPresets: ptzGetPresets,
    findRecordings: findRecordings
  };
})();
