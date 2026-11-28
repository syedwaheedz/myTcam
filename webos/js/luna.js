/* Luna service bridge + locating the myTcam bridge server. */
(function (global) {
  'use strict';

  var subscriptions = []; // keep references so subscriptions are not garbage-collected

  function lunaCall(uri, params, onResponse) {
    if (typeof global.PalmServiceBridge === 'undefined') return null;
    var bridge = new global.PalmServiceBridge();
    bridge.onservicecallback = function (msg) {
      var data;
      try { data = JSON.parse(msg); } catch (e) { data = { returnValue: false, errorText: 'bad response' }; }
      if (onResponse) onResponse(data);
    };
    bridge.call(uri, JSON.stringify(params || {}));
    if (params && params.subscribe) subscriptions.push(bridge);
    return bridge;
  }

  function ping(base, timeoutMs) {
    return new Promise(function (resolve, reject) {
      var done = false;
      var t = setTimeout(function () { if (!done) { done = true; reject(new Error('timeout')); } }, timeoutMs || 3000);
      fetch(base.replace(/\/$/, '') + '/api/ping').then(function (r) { return r.json(); }).then(function (j) {
        if (done) return; done = true; clearTimeout(t);
        if (j && j.ok) resolve(j); else reject(new Error('not a myTcam bridge'));
      }).catch(function (e) { if (!done) { done = true; clearTimeout(t); reject(e); } });
    });
  }

  // Resolve the base URL of the bridge server:
  // 1. user-configured address, 2. ?bridge= in the URL, 3. the service packaged in the app,
  // 4. the page's own origin (when opened from tools/bridge.js in a desktop browser).
  function findBridge(configured) {
    var qs = /[?&]bridge=([^&]+)/.exec(global.location.search);
    var explicit = configured || (qs ? decodeURIComponent(qs[1]) : '');
    if (explicit) return ping(explicit, 4000).then(function (j) { return { base: explicit.replace(/\/$/, ''), version: j.version, via: 'configured' }; });

    if (typeof global.PalmServiceBridge !== 'undefined') {
      return new Promise(function (resolve, reject) {
        var answered = false;
        lunaCall('luna://com.mytcam.app.service/start', { subscribe: true }, function (res) {
          if (answered) return;
          answered = true;
          if (res.returnValue && res.port) {
            var base = 'http://127.0.0.1:' + res.port;
            // give the server a moment on first launch
            var tries = 0;
            (function attempt() {
              ping(base, 2000).then(function (j) { resolve({ base: base, version: j.version, via: 'service' }); }, function (e) {
                if (++tries < 5) setTimeout(attempt, 500); else reject(e);
              });
            })();
          } else reject(new Error(res.errorText || 'The myTcam service did not start'));
        });
        setTimeout(function () { if (!answered) { answered = true; reject(new Error('The myTcam service did not answer')); } }, 12000);
      });
    }
    if (/^https?:/.test(global.location.protocol)) {
      var origin = global.location.origin;
      return ping(origin, 3000).then(function (j) { return { base: origin, version: j.version, via: 'origin' }; });
    }
    return Promise.reject(new Error('No bridge found. Set a bridge address in Settings.'));
  }

  function exitApp() {
    try {
      if (global.webOS && global.webOS.platformBack) return global.webOS.platformBack();
      if (global.PalmSystem && global.PalmSystem.platformBack) return global.PalmSystem.platformBack();
    } catch (e) { /* ignore */ }
    global.close();
  }

  global.Luna = { call: lunaCall, findBridge: findBridge, ping: ping, exitApp: exitApp };
})(window);
