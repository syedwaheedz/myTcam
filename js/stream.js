// Stream Manager — handles HLS (via proxy), MJPEG, and snapshot polling modes

var StreamManager = (function () {
  'use strict';

  var mode = 'snapshot'; // 'hls', 'mjpeg', 'snapshot'
  var proxyUrl = '';
  var channels = [];
  var pollTimers = {};
  var activeElements = {};

  function init(cfg) {
    mode = cfg.mode || 'snapshot';
    proxyUrl = (cfg.proxyUrl || '').replace(/\/$/, '');
  }

  function hlsUrl(channel, subtype) {
    if (!proxyUrl) return null;
    // go2rtc format: /api/stream.m3u8?src=<name>
    // MediaMTX format: /<stream_name>/index.m3u8
    // Generic: assume go2rtc naming convention dvr_ch<N>
    var streamName = 'dvr_ch' + channel + (subtype === 0 ? '_main' : '_sub');
    return proxyUrl + '/api/stream.m3u8?src=' + encodeURIComponent(streamName);
  }

  function createStreamElement(channel, container, subtype) {
    var st = subtype != null ? subtype : 1;
    var el;

    if (mode === 'hls') {
      el = document.createElement('video');
      el.autoplay = true;
      el.muted = true;
      el.playsInline = true;
      var src = hlsUrl(channel, st);
      if (src) {
        var source = document.createElement('source');
        source.src = src;
        source.type = 'application/vnd.apple.mpegurl';
        el.appendChild(source);
      }
    } else if (mode === 'mjpeg') {
      el = document.createElement('img');
      el.src = DahuaAPI.mjpegUrl(channel, st);
      el.alt = 'CH ' + channel;
      el.onerror = function () {
        el.src = '';
        var offline = document.createElement('div');
        offline.className = 'cell-offline';
        offline.textContent = 'CH ' + channel + ' offline';
        if (el.parentNode) el.parentNode.replaceChild(offline, el);
      };
    } else {
      // Snapshot polling
      el = document.createElement('img');
      el.alt = 'CH ' + channel;
      el.dataset.channel = channel;
      startSnapshotPoll(channel, el);
    }

    activeElements[channel] = el;
    container.appendChild(el);
    return el;
  }

  function startSnapshotPoll(channel, imgEl) {
    function refresh() {
      var url = DahuaAPI.snapshotUrl(channel);
      // Add cache buster
      var sep = url.indexOf('?') > -1 ? '&' : '?';
      imgEl.src = url + sep + '_t=' + Date.now();
    }
    refresh();
    pollTimers[channel] = setInterval(refresh, 2000);
  }

  function stopChannel(channel) {
    if (pollTimers[channel]) {
      clearInterval(pollTimers[channel]);
      delete pollTimers[channel];
    }
    var el = activeElements[channel];
    if (el) {
      if (el.tagName === 'VIDEO') {
        el.pause();
        el.removeAttribute('src');
        el.load();
      }
      if (el.parentNode) el.parentNode.removeChild(el);
      delete activeElements[channel];
    }
  }

  function stopAll() {
    Object.keys(pollTimers).forEach(function (ch) {
      clearInterval(pollTimers[ch]);
    });
    pollTimers = {};
    Object.keys(activeElements).forEach(function (ch) {
      var el = activeElements[ch];
      if (el && el.tagName === 'VIDEO') {
        el.pause();
        el.removeAttribute('src');
        el.load();
      }
    });
    activeElements = {};
  }

  function upgradeToMainStream(channel, container) {
    stopChannel(channel);
    return createStreamElement(channel, container, 0);
  }

  function getMode() { return mode; }

  return {
    init: init,
    createStreamElement: createStreamElement,
    stopChannel: stopChannel,
    stopAll: stopAll,
    upgradeToMainStream: upgradeToMainStream,
    hlsUrl: hlsUrl,
    getMode: getMode
  };
})();
