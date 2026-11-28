// Dahua / CP Plus DVR HTTP API Client
// Supports: CGI endpoints with Digest Auth, snapshots, PTZ, config, recording search

var DahuaAPI = (function () {
  'use strict';

  var config = { host: '', port: 80, user: '', pass: '' };
  var nc = 0;
  var savedAuth = null;

  function baseUrl() {
    var p = config.port === 80 ? '' : ':' + config.port;
    return 'http://' + config.host + p;
  }

  function generateCnonce() {
    var chars = '0123456789abcdef';
    var s = '';
    for (var i = 0; i < 16; i++) s += chars[Math.floor(Math.random() * 16)];
    return s;
  }

  function parseDigestChallenge(header) {
    var parts = {};
    var re = /(\w+)=(?:"([^"]+)"|([^\s,]+))/g;
    var m;
    while ((m = re.exec(header)) !== null) {
      parts[m[1]] = m[2] || m[3];
    }
    return parts;
  }

  function buildDigestHeader(method, uri, challenge) {
    nc++;
    var ncHex = ('00000000' + nc.toString(16)).slice(-8);
    var cnonce = generateCnonce();
    var ha1 = MD5(config.user + ':' + challenge.realm + ':' + config.pass);
    var ha2 = MD5(method + ':' + uri);
    var response;
    if (challenge.qop) {
      response = MD5(ha1 + ':' + challenge.nonce + ':' + ncHex + ':' + cnonce + ':auth:' + ha2);
    } else {
      response = MD5(ha1 + ':' + challenge.nonce + ':' + ha2);
    }
    var header = 'Digest username="' + config.user + '"' +
      ', realm="' + challenge.realm + '"' +
      ', nonce="' + challenge.nonce + '"' +
      ', uri="' + uri + '"' +
      ', response="' + response + '"';
    if (challenge.qop) {
      header += ', qop=auth, nc=' + ncHex + ', cnonce="' + cnonce + '"';
    }
    if (challenge.opaque) {
      header += ', opaque="' + challenge.opaque + '"';
    }
    return header;
  }

  function request(method, path, opts) {
    opts = opts || {};
    var uri = path;
    var url = baseUrl() + path;

    return new Promise(function (resolve, reject) {
      function doRequest(authHeader) {
        var xhr = new XMLHttpRequest();
        xhr.open(method, url, true);
        xhr.timeout = opts.timeout || 10000;
        if (opts.responseType) xhr.responseType = opts.responseType;
        if (authHeader) xhr.setRequestHeader('Authorization', authHeader);
        if (opts.contentType) xhr.setRequestHeader('Content-Type', opts.contentType);

        xhr.onload = function () {
          if (xhr.status === 200) {
            resolve({ status: 200, data: opts.responseType === 'blob' ? xhr.response : xhr.responseText, headers: xhr.getAllResponseHeaders() });
          } else if (xhr.status === 401 && !authHeader) {
            var wwwAuth = xhr.getResponseHeader('WWW-Authenticate');
            if (wwwAuth && wwwAuth.indexOf('Digest') !== -1) {
              savedAuth = parseDigestChallenge(wwwAuth);
              var digest = buildDigestHeader(method, uri, savedAuth);
              doRequest(digest);
            } else {
              reject({ status: 401, message: 'Auth method not supported' });
            }
          } else if (xhr.status === 401 && authHeader) {
            savedAuth = null;
            reject({ status: 401, message: 'Invalid credentials' });
          } else {
            reject({ status: xhr.status, message: xhr.statusText });
          }
        };

        xhr.onerror = function () { reject({ status: 0, message: 'Network error' }); };
        xhr.ontimeout = function () { reject({ status: 0, message: 'Request timeout' }); };
        xhr.send(opts.body || null);
      }

      if (savedAuth) {
        var digest = buildDigestHeader(method, uri, savedAuth);
        doRequest(digest);
      } else {
        doRequest(null);
      }
    });
  }

  function get(path, opts) { return request('GET', path, opts); }

  function parseKVResponse(text) {
    var result = {};
    var lines = text.split('\n');
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim();
      if (!line || line.indexOf('=') === -1) continue;
      var eq = line.indexOf('=');
      var key = line.substring(0, eq).trim();
      var val = line.substring(eq + 1).trim();
      result[key] = val;
    }
    return result;
  }

  // Public API

  function init(cfg) {
    config.host = cfg.host || '';
    config.port = parseInt(cfg.port, 10) || 80;
    config.user = cfg.user || 'admin';
    config.pass = cfg.pass || '';
    nc = 0;
    savedAuth = null;
  }

  function testConnection() {
    return get('/cgi-bin/magicBox.cgi?action=getSystemInfo').then(function (res) {
      return { ok: true, info: parseKVResponse(res.data) };
    });
  }

  function getDeviceInfo() {
    return get('/cgi-bin/magicBox.cgi?action=getSystemInfo').then(function (res) {
      return parseKVResponse(res.data);
    });
  }

  function getDeviceType() {
    return get('/cgi-bin/magicBox.cgi?action=getDeviceType').then(function (res) {
      return parseKVResponse(res.data);
    });
  }

  function getConfig(name) {
    return get('/cgi-bin/configManager.cgi?action=getConfig&name=' + encodeURIComponent(name)).then(function (res) {
      return parseKVResponse(res.data);
    });
  }

  function setConfig(params) {
    var qs = Object.keys(params).map(function (k) {
      return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]);
    }).join('&');
    return get('/cgi-bin/configManager.cgi?action=setConfig&' + qs).then(function (res) {
      return res.data.trim() === 'OK';
    });
  }

  function snapshotUrl(channel) {
    var ch = (channel || 1) - 1;
    return baseUrl() + '/cgi-bin/snapshot.cgi?channel=' + ch;
  }

  function getSnapshot(channel) {
    var ch = (channel || 1) - 1;
    return get('/cgi-bin/snapshot.cgi?channel=' + ch, { responseType: 'blob', timeout: 15000 });
  }

  function mjpegUrl(channel, subtype) {
    return baseUrl() + '/cgi-bin/mjpg/video.cgi?channel=' + (channel || 1) + '&subtype=' + (subtype != null ? subtype : 1);
  }

  function rtspUrl(channel, subtype) {
    var ch = channel || 1;
    var st = subtype != null ? subtype : 1;
    return 'rtsp://' + encodeURIComponent(config.user) + ':' + encodeURIComponent(config.pass) +
      '@' + config.host + ':554/cam/realmonitor?channel=' + ch + '&subtype=' + st;
  }

  // PTZ

  function ptzStart(channel, code, speed) {
    var sp = speed || 4;
    var arg1 = 0, arg2 = sp;
    return get('/cgi-bin/ptz.cgi?action=start&channel=' + channel +
      '&code=' + code + '&arg1=' + arg1 + '&arg2=' + arg2 + '&arg3=0');
  }

  function ptzStop(channel, code, speed) {
    var sp = speed || 4;
    return get('/cgi-bin/ptz.cgi?action=stop&channel=' + channel +
      '&code=' + code + '&arg1=0&arg2=' + sp + '&arg3=0');
  }

  function ptzGotoPreset(channel, preset) {
    return get('/cgi-bin/ptz.cgi?action=start&channel=' + channel +
      '&code=GotoPreset&arg1=0&arg2=' + preset + '&arg3=0');
  }

  function ptzGetPresets(channel) {
    return get('/cgi-bin/ptz.cgi?action=getPresets&channel=' + channel).then(function (res) {
      return parseKVResponse(res.data);
    });
  }

  // Recording search

  var findObjects = {};

  function findRecordings(channel, startTime, endTime) {
    return get('/cgi-bin/mediaFileFind.cgi?action=factory.create').then(function (res) {
      var kv = parseKVResponse(res.data);
      var objectId = kv.result;
      findObjects[objectId] = true;

      var st = startTime.replace(/T/, ' ');
      var et = endTime.replace(/T/, ' ');
      return get('/cgi-bin/mediaFileFind.cgi?action=findFile&object=' + objectId +
        '&condition.Channel=' + ((channel || 1) - 1) +
        '&condition.StartTime=' + encodeURIComponent(st) +
        '&condition.EndTime=' + encodeURIComponent(et) +
        '&condition.Types[0]=dav&condition.Flags[0]=Event&condition.Flags[1]=Manual&condition.Flags[2]=Timing'
      ).then(function () {
        return get('/cgi-bin/mediaFileFind.cgi?action=findNextFile&object=' + objectId + '&count=100');
      }).then(function (res2) {
        get('/cgi-bin/mediaFileFind.cgi?action=close&object=' + objectId);
        get('/cgi-bin/mediaFileFind.cgi?action=destroy&object=' + objectId);
        delete findObjects[objectId];
        return parseRecordingResults(res2.data);
      });
    });
  }

  function parseRecordingResults(text) {
    var items = [];
    var lines = text.split('\n');
    var current = null;
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim();
      if (!line) continue;
      var match = line.match(/^found=(\d+)/);
      if (match) continue;
      var kv = line.match(/^items\[(\d+)\]\.(\w+)=(.+)/);
      if (kv) {
        var idx = parseInt(kv[1], 10);
        while (items.length <= idx) items.push({});
        items[idx][kv[2]] = kv[3];
      }
    }
    return items;
  }

  function rtspPlaybackUrl(channel, startTime, endTime) {
    var st = startTime.replace(/[-:T]/g, '_').replace(/ /g, '_');
    var et = endTime.replace(/[-:T]/g, '_').replace(/ /g, '_');
    return 'rtsp://' + encodeURIComponent(config.user) + ':' + encodeURIComponent(config.pass) +
      '@' + config.host + ':554/cam/playback?channel=' + (channel || 1) +
      '&starttime=' + st + '&endtime=' + et;
  }

  // Events (long poll)

  function subscribeEvents(codes, onEvent) {
    var codeList = codes || 'All';
    var url = baseUrl() + '/cgi-bin/eventManager.cgi?action=attach&codes=[' + codeList + ']&heartbeat=5';
    var xhr = new XMLHttpRequest();
    xhr.open('GET', url, true);
    if (savedAuth) {
      xhr.setRequestHeader('Authorization', buildDigestHeader('GET',
        '/cgi-bin/eventManager.cgi?action=attach&codes=[' + codeList + ']&heartbeat=5', savedAuth));
    }
    xhr.onprogress = function () {
      var text = xhr.responseText;
      var parts = text.split('--myboundary');
      for (var i = 1; i < parts.length; i++) {
        var body = parts[i].split('\r\n\r\n')[1];
        if (body && onEvent) onEvent(body.trim());
      }
    };
    xhr.onerror = function () { };
    xhr.send();
    return xhr;
  }

  // Storage

  function getStorageInfo() {
    return get('/cgi-bin/storageDevice.cgi?action=getDeviceAllInfo').then(function (res) {
      return parseKVResponse(res.data);
    });
  }

  return {
    init: init,
    testConnection: testConnection,
    getDeviceInfo: getDeviceInfo,
    getDeviceType: getDeviceType,
    getConfig: getConfig,
    setConfig: setConfig,
    snapshotUrl: snapshotUrl,
    getSnapshot: getSnapshot,
    mjpegUrl: mjpegUrl,
    rtspUrl: rtspUrl,
    ptzStart: ptzStart,
    ptzStop: ptzStop,
    ptzGotoPreset: ptzGotoPreset,
    ptzGetPresets: ptzGetPresets,
    findRecordings: findRecordings,
    rtspPlaybackUrl: rtspPlaybackUrl,
    subscribeEvents: subscribeEvents,
    getStorageInfo: getStorageInfo,
    baseUrl: baseUrl,
    get: get
  };
})();
