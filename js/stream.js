// Stream manager: HLS (via go2rtc proxy), MJPEG or snapshot polling, one handle per channel.

var StreamManager = (function () {
  'use strict';

  var mode = 'snapshot';
  var proxyUrl = '';
  var handles = {};

  function init(cfg) {
    mode = cfg.mode || 'snapshot';
    proxyUrl = (cfg.proxyUrl || '').replace(/\/$/, '');
  }

  // Stream names must match proxy/go2rtc.yaml.
  function streamName(channel, subtype) {
    return 'dvr_ch' + channel + (subtype === 0 ? '_main' : '_sub');
  }

  function hlsUrl(name) {
    return proxyUrl + '/api/stream.m3u8?src=' + encodeURIComponent(name);
  }

  function showFrame(img, blob) {
    var old = img.dataset.objectUrl;
    var url = URL.createObjectURL(blob);
    img.onload = function () { if (old) URL.revokeObjectURL(old); };
    img.dataset.objectUrl = url;
    img.src = url;
  }

  function markOffline(container, channel, message) {
    var badge = container.querySelector('.cell-status');
    if (!badge) {
      badge = document.createElement('div');
      badge.className = 'cell-status';
      container.appendChild(badge);
    }
    badge.textContent = message || 'CH ' + channel + ' offline';
  }

  function clearStatus(container) {
    var badge = container.querySelector('.cell-status');
    if (badge) badge.textContent = '';
  }

  function startSnapshots(channel, img, container, intervalMs) {
    var timer = null;
    var stopped = false;
    function tick() {
      DahuaAPI.getSnapshot(channel).then(function (blob) {
        if (stopped) return;
        showFrame(img, blob);
        clearStatus(container);
      }).catch(function (err) {
        if (stopped) return;
        markOffline(container, channel, err.status === 401 ? 'Login failed'
          : err.status === 400 ? 'No such channel: check CGI channel numbering' : null);
      }).then(function () {
        if (!stopped) timer = setTimeout(tick, intervalMs);
      });
    }
    tick();
    return { stop: function () { stopped = true; clearTimeout(timer); } };
  }

  function playHls(video, src) {
    // webOS media pipeline plays HLS natively when the MIME type is set.
    var source = document.createElement('source');
    source.src = src;
    source.type = 'application/vnd.apple.mpegurl';
    video.appendChild(source);
    var p = video.play();
    if (p && p.catch) p.catch(function () {});
  }

  function play(channel, container, opts) {
    opts = opts || {};
    stop(channel);
    var subtype = opts.subtype != null ? opts.subtype : 1;
    var el;
    var handle;

    if (mode === 'hls' && proxyUrl) {
      el = document.createElement('video');
      el.autoplay = true;
      el.muted = true;
      el.addEventListener('error', function () { markOffline(container, channel, 'Stream unavailable'); }, true);
      playHls(el, hlsUrl(opts.streamName || streamName(channel, subtype)));
      handle = { stop: function () { el.pause(); el.removeAttribute('src'); el.innerHTML = ''; el.load(); } };
    } else {
      el = document.createElement('img');
      el.alt = 'CH ' + channel;
      var interval = opts.snapshotIntervalMs || 2000;
      if (mode === 'mjpeg') {
        var fallback = null;
        var mj = DahuaAPI.openMjpeg(channel, subtype, function (blob) {
          showFrame(el, blob);
          clearStatus(container);
        }, function () {
          fallback = startSnapshots(channel, el, container, interval);
        });
        handle = { stop: function () { mj.stop(); if (fallback) fallback.stop(); } };
      } else {
        handle = startSnapshots(channel, el, container, interval);
      }
    }

    container.appendChild(el);
    handles[channel] = { el: el, handle: handle };
    return el;
  }

  function stop(channel) {
    var h = handles[channel];
    if (!h) return;
    h.handle.stop();
    if (h.el.dataset && h.el.dataset.objectUrl) URL.revokeObjectURL(h.el.dataset.objectUrl);
    if (h.el.parentNode) h.el.parentNode.removeChild(h.el);
    delete handles[channel];
  }

  function stopAll() {
    Object.keys(handles).forEach(stop);
  }

  // The temporary go2rtc stream carries the DVR login in its source URL, so it is removed as soon as playback ends.
  var playbackStream = null;

  function preparePlayback(name, rtspSource) {
    if (mode !== 'hls' || !proxyUrl) return Promise.reject({ message: 'Playback needs HLS mode with a go2rtc proxy' });
    var url = proxyUrl + '/api/streams?name=' + encodeURIComponent(name) + '&src=' + encodeURIComponent(rtspSource);
    playbackStream = name;
    return fetch(url, { method: 'PUT' }).then(function (res) {
      if (!res.ok) throw { message: 'Proxy refused playback stream (HTTP ' + res.status + ')' };
      return name;
    }, function () {
      throw { message: 'Cannot reach the go2rtc proxy' };
    });
  }

  function endPlayback() {
    if (!playbackStream || !proxyUrl) return;
    fetch(proxyUrl + '/api/streams?src=' + encodeURIComponent(playbackStream), { method: 'DELETE' }).catch(function () {});
    playbackStream = null;
  }

  return {
    init: init,
    play: play,
    stop: stop,
    stopAll: stopAll,
    preparePlayback: preparePlayback,
    endPlayback: endPlayback,
    getMode: function () { return mode; }
  };
})();
