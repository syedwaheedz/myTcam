/* myTcam app (webOS, Android phone / TV, browser): recorders, live grid, full-screen live with PTZ,
   playback, alerts with clips, rules. */
(function () {
  'use strict';

  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };
  var KEY = Nav.KEY;
  var VERSION = '1.8.0';

  // ---------------- storage ----------------
  var store = {
    get: function (k, d) { try { var v = localStorage.getItem('mytcam.' + k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
    set: function (k, v) { try { localStorage.setItem('mytcam.' + k, JSON.stringify(v)); } catch (e) { /* ignore */ } }
  };
  var devices = store.get('devices', []);
  // columns x rows for each layout; 8 (4x2) suits 21:9 ultrawide monitors and 8-channel recorders
  var LAYOUTS = { 1: [1, 1], 4: [2, 2], 8: [4, 2], 9: [3, 3], 16: [4, 4] };
  var wideScreen = window.innerWidth / window.innerHeight > 2;
  var settings = Object.assign({ gridMode: 'snapshot', snapInterval: 2, fullStream: 'main', bridgeUrl: '', layout: wideScreen ? 8 : 4 }, store.get('settings', {}));
  if (!LAYOUTS[settings.layout]) settings.layout = 4;
  function saveDevices() { store.set('devices', devices); syncWatchSoon(); }
  function saveSettings() { store.set('settings', settings); }

  // ---------------- bridge ----------------
  var bridge = null;       // { base, version, via }
  var bridgeError = null;
  var tokens = {};         // deviceId -> token

  var bridgePromise = null;
  function connectBridge() {
    if (bridgePromise) return bridgePromise;
    bridge = null;
    bridgePromise = Luna.findBridge(settings.bridgeUrl).then(function (b) {
      bridge = b; bridgeError = null; tokens = {};
      $('#about-text').textContent = 'myTcam ' + VERSION + ' · bridge ' + b.version + ' (' + b.via + ': ' + b.base + ')';
      onBridgeReady();
      return b;
    }, function (e) {
      bridgeError = e.message || String(e);
      $('#about-text').textContent = 'myTcam ' + VERSION + ' · bridge not available: ' + bridgeError;
      throw e;
    });
    bridgePromise.then(function () { bridgePromise = null; }, function () { bridgePromise = null; });
    return bridgePromise;
  }

  function api(path, opts) {
    if (!bridge) return Promise.reject(new Error(bridgeError || 'Bridge not ready'));
    return fetch(bridge.base + path, opts).then(function (r) {
      return r.json().then(function (j) {
        if (!j.ok) { var e = new Error(j.error || ('HTTP ' + r.status)); e.status = r.status; throw e; }
        return j;
      });
    });
  }

  function session(dev, force) {
    if (tokens[dev.id] && !force) return Promise.resolve(tokens[dev.id]);
    return api('/api/session', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(dev.mode === 'p2p'
        ? { mode: 'p2p', serial: dev.serial, cloud: dev.cloud || 'auto', cloudServer: dev.cloudServer || '', user: dev.user, pass: dev.pass }
        : { host: dev.host, httpPort: dev.httpPort, rtspPort: dev.rtspPort, user: dev.user, pass: dev.pass })
    }).then(function (j) { tokens[dev.id] = j.token; return j.token; });
  }

  // call an API needing a device session; re-creates the session if the bridge restarted
  function devApi(dev, path) {
    return session(dev).then(function (t) {
      return api(path + (path.indexOf('?') < 0 ? '?' : '&') + 'token=' + t).catch(function (e) {
        if (e.status === 403) return session(dev, true).then(function (t2) { return api(path + (path.indexOf('?') < 0 ? '?' : '&') + 'token=' + t2); });
        throw e;
      });
    });
  }

  // ---------------- screens ----------------
  var stack = [];
  var screens = {};
  function register(name, def) { screens[name] = def; }

  function show(name, params, replace) {
    var cur = stack[stack.length - 1];
    if (cur && screens[cur.name].leave) screens[cur.name].leave();
    if (replace) stack.pop();
    stack.push({ name: name, params: params || {} });
    activate();
  }
  function back() {
    var cur = stack[stack.length - 1];
    if (cur && screens[cur.name].back && screens[cur.name].back() === true) return;
    if (stack.length <= 1) {
      if (cur && cur.name !== 'home') { goTab('home'); return; }
      Luna.exitApp(); return;
    }
    if (screens[cur.name].leave) screens[cur.name].leave();
    stack.pop();
    activate(true);
  }
  // Top-level sections (side rail on wide screens, bottom tabs on phones).
  function goTab(name) {
    var cur = stack[stack.length - 1];
    if (cur && cur.name === name && stack.length === 1) { Nav.first(); return; }
    if (cur && screens[cur.name].leave) screens[cur.name].leave();
    stack = [{ name: name, params: {} }];
    activate();
  }
  $$('[data-tab]').forEach(function (b) {
    b.addEventListener('click', function () { goTab(b.getAttribute('data-tab')); });
  });
  var IMMERSIVE = { player: 1, clip: 1 };
  function activate(returning) {
    var top = stack[stack.length - 1];
    document.body.classList.toggle('immersive', !!IMMERSIVE[top.name]);
    var root = stack[0].name;
    $$('[data-tab]').forEach(function (b) { b.classList.toggle('selected', b.getAttribute('data-tab') === root); });
    $$('.screen').forEach(function (s) { s.classList.remove('active'); });
    var el = $('#screen-' + top.name);
    el.classList.add('active');
    Nav.setScope(function () { return el; });
    Nav.onKey(screens[top.name].key || null);
    screens[top.name].enter(top.params, returning);
  }
  Nav.onBack(back);
  document.addEventListener('click', function (e) {
    if (e.target.closest && e.target.closest('[data-back]')) back();
  });

  var toastTimer = null;
  function toast(msg) {
    var t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('show'); }, 3500);
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
  }
  function findDevice(id) { return devices.filter(function (d) { return d.id === id; })[0]; }
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function ymd(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }

  // ---------------- Home ----------------
  register('home', {
    enter: function (p, returning) {
      var list = $('#device-list');
      var html = devices.map(function (d) {
        return '<div class="card" data-focus data-dev="' + esc(d.id) + '">' +
          '<div class="title">' + esc(d.name || d.host) + '</div>' +
          '<div class="sub">' + (d.mode === 'p2p' ? 'InstaOn · ' + esc(d.serial) : esc(d.host)) + (d.model ? ' · ' + esc(d.model) : '') + '</div>' +
          '<div class="sub">' + (d.channels && d.channels.length ? d.channels.length + ' cameras' : '') + '</div>' +
          '<span class="badge" data-status="' + esc(d.id) + '">…</span></div>';
      }).join('');
      html += '<div class="card add" data-focus id="card-add"><div class="plus">+</div><div>Add recorder</div></div>';
      list.innerHTML = html;
      $$('.card[data-dev]', list).forEach(function (c) {
        c.addEventListener('click', function () { show('grid', { id: c.getAttribute('data-dev'), page: 0 }); });
      });
      $('#card-add').addEventListener('click', function () { show('device', {}); });
      Nav.first(returning && p.lastFocus ? '[data-dev="' + p.lastFocus + '"]' : '.card');
      this.refreshStatus();
    },
    refreshStatus: function () {
      var ready = bridge ? Promise.resolve() : connectBridge();
      ready.then(function () {
        devices.forEach(function (d) {
          var badge = $('[data-status="' + d.id + '"]');
          devApi(d, '/api/info').then(function (j) {
            if (badge) { badge.textContent = 'Online'; badge.className = 'badge ok'; }
            d.model = j.info.deviceType || d.model;
            if (j.info.channels && j.info.channels.length) d.channels = j.info.channels;
            saveDevices();
          }, function (e) {
            if (badge) { badge.textContent = e.status === 401 ? 'Wrong password' : 'Offline'; badge.className = 'badge err'; }
          });
        });
      }, function () {
        $$('[data-status]').forEach(function (b) { b.textContent = 'Bridge not running'; b.className = 'badge err'; });
        toast('The myTcam bridge is not running: ' + bridgeError);
      });
    },
    leave: function () {
      var c = Nav.current();
      var top = stack[stack.length - 1];
      if (c && c.getAttribute('data-dev')) top.params.lastFocus = c.getAttribute('data-dev');
    }
  });
  $('#btn-settings').addEventListener('click', function () { goTab('settings'); });

  // ---------------- Add / edit device ----------------
  var form = $('#device-form');
  var screenDevice = $('#screen-device');
  function setConnMode(m) {
    screenDevice.setAttribute('data-mode', m);
    $$('[data-conn]').forEach(function (b) { b.classList.toggle('selected', b.getAttribute('data-conn') === m); });
  }
  $$('[data-conn]').forEach(function (b) {
    b.addEventListener('click', function () { setConnMode(b.getAttribute('data-conn')); });
  });
  function formValues() {
    return {
      mode: screenDevice.getAttribute('data-mode') || 'ip',
      serial: form.serial.value.trim().toUpperCase().replace(/\s+/g, ''),
      cloudServer: form.cloudServer.value.trim(),
      name: form.name.value.trim(),
      host: form.host.value.trim().replace(/^https?:\/\//, '').replace(/\/.*$/, ''),
      httpPort: parseInt(form.httpPort.value, 10) || 80,
      rtspPort: parseInt(form.rtspPort.value, 10) || 554,
      user: form.user.value.trim() || 'admin',
      pass: form.pass.value
    };
  }
  function formStatus(msg, cls) { var s = $('#device-form-status'); s.textContent = msg; s.className = 'status ' + (cls || ''); }

  register('device', {
    enter: function (p) {
      var d = p.id ? findDevice(p.id) : null;
      this.editing = d;
      $('#device-form-title').textContent = d ? 'Edit recorder' : 'Add recorder';
      setConnMode(d ? (d.mode || 'ip') : 'p2p');
      form.serial.value = d && d.serial ? d.serial : '';
      form.cloudServer.value = d && d.cloudServer ? d.cloudServer : '';
      $('#diag').className = 'diag'; $('#diag').textContent = '';
      var dh = $('#device-help'); if (dh) dh.classList.remove('has-trace');
      form.name.value = d ? d.name : '';
      form.host.value = d ? d.host : '';
      form.httpPort.value = d ? d.httpPort : 80;
      form.rtspPort.value = d ? d.rtspPort : 554;
      form.user.value = d ? d.user : 'admin';
      form.pass.value = d ? d.pass : '';
      $('#btn-delete').style.display = d ? '' : 'none';
      formStatus('');
      Nav.first(d ? '#btn-test' : '[data-conn="p2p"]');
    }
  });

  function formError(v) {
    if (v.mode === 'p2p' && !/^[0-9A-Z]{8,}$/.test(v.serial)) return 'Enter the serial number (SN) from gCMOB';
    if (v.mode !== 'p2p' && !v.host) return 'Enter the IP address of the recorder';
    return null;
  }
  function runPortProbe() {
    if (!tokens.__test) return Promise.resolve();
    var box = $('#diag'); box.className = 'diag show';
    var help = $('#device-help'); if (help) help.classList.add('has-trace');
    box.textContent = 'Testing login and live video the way gCMOB does… (up to 30 s)';
    return api('/api/sdkdiag?token=' + tokens.__test).catch(function () {});
  }
  function showTunnelLog() {
    if (!tokens.__test) return;
    api('/api/p2plog?token=' + tokens.__test).then(function (j) {
      if (!j.log || !j.log.length) return;
      var box = $('#diag');
      box.className = 'diag show';
      var help = $('#device-help'); if (help) help.classList.add('has-trace');
      box.textContent = 'Tunnel trace' + (j.via ? ' (' + j.via + ')' : '') + ':\n' + j.log.join('\n');
      box.scrollTop = box.scrollHeight;
    }).catch(function () {});
  }
  function testDevice(v) {
    formStatus(v.mode === 'p2p' ? 'Connecting through InstaOn to ' + v.serial + '… (can take up to 30 s)' : 'Connecting to ' + v.host + '…');
    var tmp = Object.assign({ id: '__test' }, v);
    delete tokens.__test;
    var ready = bridge ? Promise.resolve() : connectBridge();
    return ready.then(function () { return devApi(tmp, '/api/info'); }).then(function (j) {
      formStatus('Connected: ' + (j.info.deviceType || 'recorder') + ' with ' + j.info.channels.length + ' cameras' + (j.info.via ? ' (' + j.info.via + ')' : ''), 'ok');
      if (v.mode === 'p2p') showTunnelLog();
      return j.info;
    }, function (e) {
      formStatus((e.message || String(e)) + (v.mode === 'p2p' ? ' — running the SDK test…' : ''), 'err');
      if (v.mode === 'p2p') return runPortProbe().then(showTunnelLog, showTunnelLog).then(function () { throw e; });
      throw e;
    });
  }

  $('#btn-test').addEventListener('click', function () {
    var v = formValues();
    var fe = formError(v);
    if (fe) { formStatus(fe, 'err'); return; }
    testDevice(v).catch(function () {});
  });

  $('#btn-save').addEventListener('click', function () {
    var v = formValues();
    var fe = formError(v);
    if (fe) { formStatus(fe, 'err'); return; }
    var scr = screens.device;
    function commit(info) {
      var d = scr.editing;
      if (!d) { d = { id: 'd' + Date.now().toString(36) }; devices.push(d); }
      Object.assign(d, v);
      if (!d.name) d.name = (info && info.deviceType) || v.host || v.serial;
      if (info) { d.model = info.deviceType; if (info.channels.length) d.channels = info.channels; }
      if (!d.channels || !d.channels.length) d.channels = [1, 2, 3, 4].map(function (i) { return { id: i, name: 'CAM ' + i }; });
      delete tokens[d.id];
      saveDevices();
      toast('Saved ' + d.name);
      back();
    }
    testDevice(v).then(commit, function () {
      formStatus('Could not reach the recorder, saved anyway. You can edit it later.', 'err');
      setTimeout(function () { commit(null); }, 1200);
    });
  });

  // Show / hide the password so typos and auto-capitalisation can be spotted.
  $('#btn-showpass').addEventListener('click', function (e) {
    e.preventDefault();
    var f = document.querySelector('#screen-device input[name="pass"]');
    var show = f.type === 'password';
    f.type = show ? 'text' : 'password';
    this.textContent = show ? 'Hide' : 'Show';
    passCount();
  });
  function passCount() {
    var f = document.querySelector('#screen-device input[name="pass"]'), c = $('#pass-count');
    if (!f || !c) return;
    var v = f.value, sp = /^\s|\s$/.test(v);
    c.textContent = f.type === 'text' ? '(' + v.length + ' characters' + (sp ? ', starts/ends with a space!' : '') + ')' : '';
  }
  document.querySelector('#screen-device input[name="pass"]').addEventListener('input', passCount);

  $('#btn-diag').addEventListener('click', function () {
    var v = formValues();
    var box = $('#diag');
    box.className = 'diag show';
    var dhelp = $('#device-help'); if (dhelp) dhelp.classList.add('has-trace');
    box.textContent = 'Probing CP Plus / Dahua cloud servers… (about 5 s)';
    var ready = bridge ? Promise.resolve() : connectBridge();
    ready.then(function () { return api('/api/p2pscan?serial=' + encodeURIComponent(v.serial)); }).then(function (j) {
      var r = j.result, out = ['DNS:'];
      Object.keys(r.dns).forEach(function (h) { out.push('  ' + h + ' → ' + r.dns[h]); });
      out.push('Answers' + (v.serial ? ' for ' + v.serial : '') + ':');
      if (!r.answers.length) out.push('  none — no server answered on the ports tried');
      r.answers.forEach(function (a) { out.push('  ' + a.server + '  ' + a.code + ' ' + a.status + '  ' + a.body); });
      box.textContent = out.join('\n');
    }).catch(function (e) { box.textContent = 'Diagnostics failed: ' + e.message; });
  });

  $('#btn-delete').addEventListener('click', function () {
    var d = screens.device.editing;
    if (!d) return;
    var btn = $('#btn-delete');
    if (!btn.dataset.confirm) { btn.dataset.confirm = '1'; btn.textContent = 'Press again to delete'; setTimeout(function () { delete btn.dataset.confirm; btn.textContent = 'Delete'; }, 3000); return; }
    delete btn.dataset.confirm; btn.textContent = 'Delete';
    devices = devices.filter(function (x) { return x.id !== d.id; });
    saveDevices();
    toast('Deleted ' + (d.name || d.host));
    stack = [stack[0]];
    activate(true);
  });

  // ---------------- Live grid ----------------
  var gridState = { tiles: [], timers: [], players: [], paused: false };

  function stopGrid() {
    gridState.timers.forEach(clearTimeout);
    gridState.timers = [];
    gridState.players.forEach(function (p) { p.stop(); });
    gridState.players = [];
    gridState.tiles.forEach(function (t) { t.dead = true; });
    gridState.tiles = [];
  }

  function snapshotLoop(tile, dev, ch, img, stateEl, interval, detectEmpty) {
    tile.dead = false;
    var every = (interval || settings.snapInterval || 2) * 1000;
    function next(delay) { gridState.timers.push(setTimeout(load, delay)); }
    function putImg(url, revokable) {
      var old = img.getAttribute('src');
      img.src = url; stateEl.style.display = 'none';
      if (img.parentNode) img.parentNode.classList.add('live-on'); // green = feed is up
      if (revokable && old && old.indexOf('blob:') === 0) setTimeout(function () { URL.revokeObjectURL(old); }, 200);
    }
    function markEmpty() {
      img.removeAttribute('src');
      if (img.parentNode) img.parentNode.classList.remove('live-on');
      stateEl.style.display = ''; stateEl.className = 'state nocam'; stateEl.textContent = 'No camera';
    }
    function markFail(msg) { stateEl.style.display = ''; stateEl.className = 'state'; stateEl.textContent = msg || 'No picture'; }
    function load() {
      if (tile.dead) return;
      if (gridState.paused) { next(500); return; } // paused: keep the last frame, check back
      session(dev).then(function (t) {
        var url = bridge.base + '/api/snapshot?token=' + t + '&ch=' + ch + '&_=' + Date.now();
        if (!detectEmpty) {
          var n = new Image();
          n.onload = function () { if (tile.dead) return; putImg(n.src); next(every); };
          n.onerror = function () { if (tile.dead) return; markFail(); next(Math.max(5000, every)); };
          n.src = url; return;
        }
        // P2P: a channel with no camera returns a tiny black placeholder (~3.5 KB); a real
        // camera is larger. Flag the small ones as "No camera" (real cameras are never flagged).
        fetch(url).then(function (r) { if (!r.ok) throw new Error('http'); return r.blob(); }).then(function (b) {
          if (tile.dead) return;
          if (b.size < 4000) { markEmpty(); next(Math.max(8000, every)); }
          else { putImg(URL.createObjectURL(b), true); next(every); }
        }).catch(function () { if (tile.dead) return; markFail(); next(Math.max(5000, every)); });
      }, function (e) { markFail(e.message); next(8000); });
    }
    load();
  }

  register('grid', {
    enter: function (p, returning) {
      var dev = findDevice(p.id);
      if (!dev) { back(); return; }
      this.dev = dev;
      this.p = p;
      var self = this;
      var ready = bridge ? Promise.resolve() : connectBridge();
      ready.then(function () { self.render(returning); }, function () {
        $('#grid').innerHTML = '<div class="tile empty"><div class="state">The myTcam bridge is not running.<br>' + esc(bridgeError) + '</div></div>';
        Nav.first();
      });
    },
    render: function (returning) {
      stopGrid();
      var dev = this.dev, p = this.p;
      var chans = dev.channels || [];
      // Phones held upright show every camera in a scrolling two-column list instead of pages.
      var upright = window.matchMedia && window.matchMedia('(max-aspect-ratio: 1/1), (max-width: 760px)').matches;
      var layout = upright ? Math.max(1, Math.min(32, chans.length)) : (settings.layout || 4);
      var pages = Math.max(1, Math.ceil(chans.length / layout));
      if (p.page >= pages) p.page = 0;
      var shape = LAYOUTS[layout] || [2, 2];
      var grid = $('#grid');
      grid.style.gridTemplateColumns = 'repeat(' + shape[0] + ', 1fr)';
      grid.style.gridTemplateRows = 'repeat(' + shape[1] + ', 1fr)';
      $('#grid-title').textContent = dev.name || dev.host;
      $('#grid-pager').textContent = pages > 1 ? 'Page ' + (p.page + 1) + ' / ' + pages : '';
      // Re-lay out the camera grid when a phone or tablet is rotated.
  var resizeTimer = null;
  window.addEventListener('resize', function () {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function () {
      var top = stack[stack.length - 1];
      if (top && top.name === 'grid' && screens.grid.dev) screens.grid.render(true);
    }, 300);
  });
  $$('[data-layout]').forEach(function (b) { b.classList.toggle('selected', +b.getAttribute('data-layout') === layout); });
      var slice = chans.slice(p.page * layout, p.page * layout + layout);
      var isP2P = dev.mode === 'p2p';
      // Channels the recorder has no camera on: once learned, don't auto-load them again. A tap re-probes.
      dev.noCam = dev.noCam || [];
      var self = this;
      // IP cameras: show live on small layouts, else periodic snapshots. P2P: thumbnail cycling.
      // The grid uses JPEG snapshots (refreshing images), not live video: a TV can only render
      // one or two video planes, so many live tiles stay black. P2P and IP cameras both fetch
      // /api/snapshot; live full-motion is in the full-screen view. (IP cameras can still opt
      // into live tiles on small layouts.)
      var ipLive = !isP2P && settings.gridMode === 'live' && layout <= 4;
      // Over the relay, snapshots are serialised, so refresh a bit slower on bigger layouts.
      var snapEvery = isP2P ? Math.max(2, Math.ceil(layout / 4)) : (settings.snapInterval || 2);
      var html = '';
      for (var i = 0; i < layout; i++) {
        var c = slice[i];
        if (!c) { html += '<div class="tile empty"></div>'; continue; }
        var inner = ipLive ? '<video muted autoplay playsinline></video>' : '<img alt="">';
        html += '<div class="tile" data-focus data-ch="' + c.id + '">' + inner +
          '<div class="state">Loading…</div>' +
          '<div class="label"><span>' + esc(c.name) + '</span><span class="muted">CH ' + c.id + '</span></div></div>';
      }
      grid.innerHTML = html;
      $$('.tile[data-ch]', grid).forEach(function (tile) {
        var ch = +tile.getAttribute('data-ch');
        var tileObj = {};
        gridState.tiles.push(tileObj);
        tile.addEventListener('click', function () { show('player', { id: dev.id, ch: ch }); });
        if (ipLive) {
          var stateEl = $('.state', tile);
          var pl = new StreamPlayer($('video', tile), { mode: 'live' });
          pl.audioMuted = true; // grid is silent; audio is per-camera in full screen
          pl.on('status', function (s) { stateEl.style.display = ''; stateEl.textContent = s; });
          pl.on('error', function (s) { stateEl.style.display = ''; stateEl.textContent = s; });
          pl.on('playing', function () { stateEl.style.display = 'none'; tile.classList.add('live-on'); });
          pl.on('unsupported', function (m) { stateEl.style.display = ''; stateEl.textContent = 'This monitor cannot decode ' + m.kind + ' here.'; });
          session(dev).then(function (t) { pl.start(bridge.base, { token: t, ch: ch, sub: 1 }); });
          gridState.players.push(pl);
        } else {
          snapshotLoop(tileObj, dev, ch, $('img', tile), $('.state', tile), snapEvery, isP2P);
        }
      });
      var playBtn = $('#btn-grid-play');
      if (playBtn) playBtn.textContent = gridState.paused ? '▶' : '⏸';
      var focusCh = returning && p.lastCh ? '[data-ch="' + p.lastCh + '"]' : '.tile[data-ch]';
      Nav.first(focusCh);
    },
    key: function (e, code) {
      var p = screens.grid.p;
      if (code === KEY.CH_UP || code === KEY.CH_DOWN) { screens.grid.page(code === KEY.CH_UP ? 1 : -1); return true; }
      if (code >= 49 && code <= 57) { // number keys 1-9 open that camera
        var n = code - 48;
        var dev = screens.grid.dev;
        if (dev && dev.channels && dev.channels[n - 1]) { show('player', { id: dev.id, ch: dev.channels[n - 1].id }); return true; }
      }
      if (code === KEY.ENTER) {
        var cur = Nav.current();
        if (cur && cur.getAttribute('data-ch')) p.lastCh = cur.getAttribute('data-ch');
      }
      return false;
    },
    page: function (d) {
      var p = this.p, dev = this.dev, layout = settings.layout || 4;
      var pages = Math.max(1, Math.ceil((dev.channels || []).length / layout));
      p.page = (p.page + d + pages) % pages;
      this.render(false);
    },
    leave: function () {
      var c = Nav.current();
      if (c && c.getAttribute('data-ch')) this.p.lastCh = c.getAttribute('data-ch');
      stopGrid();
    }
  });
  $$('[data-layout]').forEach(function (b) {
    b.addEventListener('click', function () {
      settings.layout = +b.getAttribute('data-layout');
      saveSettings();
      screens.grid.p.page = 0;
      screens.grid.render(false);
      Nav.first('[data-layout="' + settings.layout + '"]');
    });
  });
  $('#btn-grid-play').addEventListener('click', function () {
    // The snapshot loops check gridState.paused: paused keeps the last frame, resume refreshes.
    gridState.paused = !gridState.paused;
    this.textContent = gridState.paused ? '▶' : '⏸';
    this.title = gridState.paused ? 'Resume live' : 'Pause live';
  });
  $('#btn-prev-page').addEventListener('click', function () { screens.grid.page(-1); Nav.first('#btn-prev-page'); });
  $('#btn-next-page').addEventListener('click', function () { screens.grid.page(1); Nav.first('#btn-next-page'); });
  $('#btn-playback').addEventListener('click', function () {
    var c = Nav.current();
    show('playback', { id: screens.grid.dev.id, ch: (screens.grid.p.lastCh && +screens.grid.p.lastCh) || 1 });
  });
  $('#btn-edit-device').addEventListener('click', function () { show('device', { id: screens.grid.dev.id }); });

  // ---------------- Player ----------------
  var overlayTimer = null;
  function pokeOverlay() {
    var o = $('#player-overlay');
    o.classList.remove('hidden');
    clearTimeout(overlayTimer);
    overlayTimer = setTimeout(function () {
      if (!screens.player.ptz) o.classList.add('hidden');
    }, 5000);
  }

  function chanName(dev, ch) {
    var c = (dev.channels || []).filter(function (x) { return x.id === ch; })[0];
    return c ? c.name : 'CH ' + ch;
  }

  register('player', {
    enter: function (p) {
      var dev = findDevice(p.id);
      if (!dev) { back(); return; }
      this.dev = dev;
      this.p = p;
      this.ptz = false;
      $('#screen-player').classList.remove('ptz-on');
      if (p.sub === undefined) p.sub = settings.fullStream === 'sub';
      this.play();
      pokeOverlay();
      Nav.first('#btn-stream');
    },
    play: function () {
      var self = this, p = this.p, dev = this.dev;
      this.stop();
      var isPb = p.mode === 'playback';
      $('#player-title').textContent = (isPb ? 'Playback · ' : '') + chanName(dev, p.ch) + '  ·  ' + (dev.name || dev.host);
      $('#player-live-dot').className = 'live-dot' + (isPb ? ' pb' : '');
      $('#player-info').textContent = isPb ? p.start + ' → ' + p.end.slice(11) : '';
      $('#btn-stream').textContent = p.sub ? 'Sub stream' : 'Main stream';
      $('#btn-stream').style.display = isPb ? 'none' : '';
      $('#btn-ptz').style.display = (isPb || dev.mode === 'p2p') ? 'none' : '';
      $('#btn-ch-playback').style.display = isPb ? 'none' : '';
      $('#btn-live').style.display = isPb ? '' : 'none';
      var msg = $('#player-msg');
      var snap = $('#player-snap');
      snap.style.display = 'none';
      msg.textContent = 'Connecting…';
      var player = new StreamPlayer($('#video'), { mode: isPb ? 'playback' : 'live' });
      player.audioMuted = true; // start silent; the Audio button turns it on (a user gesture)
      this.player = player;
      var audioBtn = $('#btn-audio');
      audioBtn.style.display = 'none';
      audioBtn.textContent = '🔇 Audio';
      player.on('audio', function () { audioBtn.style.display = ''; });
      player.on('status', function (s) { if (!player.playing || /retry|End/.test(s)) msg.textContent = s; });
      player.on('error', function (s) { msg.textContent = s; });
      player.on('playing', function () { msg.textContent = ''; });
      player.on('info', function (m) {
        if (!isPb) $('#player-info').textContent = m.kind + ' · ' + m.width + '×' + m.height;
      });
      player.on('unsupported', function (m) {
        msg.textContent = '';
        if (dev.mode === 'p2p') {
          $('#player-info').textContent = m.kind + ' is not supported by this monitor. Set the recorder\'s ' + (p.sub ? 'sub' : 'main') + ' stream to H.264.';
          msg.textContent = 'This monitor cannot decode ' + m.kind + ' here.';
          return;
        }
        $('#player-info').textContent = m.kind + ' video is not supported by this monitor\'s browser engine — showing snapshots. Set the recorder\'s ' + (p.sub ? 'sub' : 'main') + ' stream to H.264 for live video.';
        if (!isPb) self.snapFallback();
        else msg.textContent = 'This recording is ' + m.kind + ', which this monitor cannot play here.';
      });
      session(dev).then(function (t) {
        player.start(bridge.base, isPb ? { token: t, ch: p.ch, mode: 'playback', start: p.start, end: p.end } : { token: t, ch: p.ch, sub: p.sub ? 1 : 0 });
      }, function (e) { msg.textContent = e.message; });
    },
    snapFallback: function () {
      var self = this, dev = this.dev, ch = this.p.ch;
      var snap = $('#player-snap');
      snap.style.display = 'block';
      var tile = {};
      this.snapTile = tile;
      (function loop() {
        if (tile.dead) return;
        session(dev).then(function (t) {
          var n = new Image();
          n.onload = function () { if (!tile.dead) { snap.src = n.src; self.snapTimer = setTimeout(loop, 700); } };
          n.onerror = function () { if (!tile.dead) self.snapTimer = setTimeout(loop, 3000); };
          n.src = bridge.base + '/api/snapshot?token=' + t + '&ch=' + ch + '&_=' + Date.now();
        });
      })();
    },
    stop: function () {
      if (this.player) { this.player.stop(); this.player = null; }
      if (this.snapTile) { this.snapTile.dead = true; this.snapTile = null; }
      clearTimeout(this.snapTimer);
      $('#player-snap').style.display = 'none';
    },
    switchChannel: function (d) {
      var chans = this.dev.channels || [];
      if (!chans.length) return;
      var idx = 0;
      for (var i = 0; i < chans.length; i++) if (chans[i].id === this.p.ch) idx = i;
      this.p.ch = chans[(idx + d + chans.length) % chans.length].id;
      this.play();
      pokeOverlay();
    },
    setPtz: function (on) {
      this.ptz = on;
      $('#screen-player').classList.toggle('ptz-on', on);
      $('#btn-ptz').classList.toggle('selected', on);
      pokeOverlay();
    },
    ptzCmd: function (action, code) {
      var p = this.p;
      devApi(this.dev, '/api/ptz?ch=' + p.ch + '&action=' + action + '&code=' + code + '&speed=4').catch(function (e) {
        if (action === 'start') toast('PTZ: ' + e.message);
      });
    },
    key: function (e, code) {
      var self = screens.player;
      pokeOverlay();
      if (self.ptz) {
        var map = { 37: 'Left', 38: 'Up', 39: 'Right', 40: 'Down', 403: 'ZoomTele', 404: 'ZoomWide' };
        if (map[code]) {
          if (!self.ptzHeld) { self.ptzHeld = map[code]; self.ptzCmd('start', map[code]); }
          return true;
        }
        if (code === KEY.ENTER || code === KEY.BACK || code === KEY.ESC) { self.setPtz(false); return true; }
        return false;
      }
      if (code === KEY.CH_UP) { self.switchChannel(1); return true; }
      if (code === KEY.CH_DOWN) { self.switchChannel(-1); return true; }
      if (code >= 49 && code <= 57 && self.p.mode !== 'playback') {
        var c = (self.dev.channels || [])[code - 49];
        if (c) { self.p.ch = c.id; self.play(); }
        return true;
      }
      return false;
    },
    leave: function () {
      this.stop();
      this.setPtz(false);
    }
  });

  document.addEventListener('keyup', function (e) {
    var s = screens.player;
    if (s.ptzHeld) {
      var code = s.ptzHeld;
      s.ptzHeld = null;
      s.ptzCmd('stop', code);
    }
  });

  $('#btn-ch-prev').addEventListener('click', function () { screens.player.switchChannel(-1); });
  $('#btn-ch-next').addEventListener('click', function () { screens.player.switchChannel(1); });
  $('#btn-stream').addEventListener('click', function () {
    var p = screens.player.p;
    p.sub = !p.sub;
    screens.player.play();
  });
  $('#btn-audio').addEventListener('click', function () {
    var pl = screens.player.player; if (!pl) return;
    pl.setAudioMuted(!pl.audioMuted);
    this.textContent = pl.audioMuted ? '🔇 Audio' : '🔊 Audio';
  });
  $('#btn-ptz').addEventListener('click', function () { screens.player.setPtz(!screens.player.ptz); });
  $('#btn-ch-playback').addEventListener('click', function () {
    show('playback', { id: screens.player.dev.id, ch: screens.player.p.ch });
  });
  $('#btn-live').addEventListener('click', function () {
    // Switch a playback recording back to live view on the same channel.
    show('player', { id: screens.player.dev.id, ch: screens.player.p.ch });
  });
  $('#btn-snapshot').addEventListener('click', function () {
    var v = $('#video'), p = screens.player.p, dev = screens.player.dev;
    if (!v || !v.videoWidth) { toast('No picture to capture yet'); return; }
    var cv = document.createElement('canvas');
    cv.width = v.videoWidth; cv.height = v.videoHeight;
    cv.getContext('2d').drawImage(v, 0, 0);
    var name = (dev && (dev.name || dev.host) || 'camera').replace(/\s+/g, '_') + '_CH' + (p && p.ch) + '_' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) + '.png';
    cv.toBlob(function (blob) {
      if (!blob) { toast('Snapshot failed'); return; }
      var url = URL.createObjectURL(blob), a = document.createElement('a');
      a.href = url; a.download = name; document.body.appendChild(a); a.click();
      setTimeout(function () { document.body.removeChild(a); URL.revokeObjectURL(url); }, 1000);
      toast('Snapshot saved');
    }, 'image/png');
  });
  $('#screen-player').addEventListener('mousemove', pokeOverlay);

  // ---------------- Playback ----------------
  register('playback', {
    enter: function (p, returning) {
      var dev = findDevice(p.id);
      if (!dev) { back(); return; }
      this.dev = dev; this.p = p;
      if (!p.date) p.date = ymd(new Date());
      $('#pb-device').textContent = dev.name || dev.host;
      this.renderControls();
      var hours = '';
      for (var h = 0; h < 24; h++) hours += '<button class="btn ghost" data-focus data-hour="' + h + '">' + pad(h) + ':00</button>';
      $('#pb-hours').innerHTML = hours;
      var self = this;
      $$('[data-hour]').forEach(function (b) {
        b.addEventListener('click', function () {
          var h = +b.getAttribute('data-hour');
          self.playRange(p.date + ' ' + pad(h) + ':00:00', p.date + ' ' + (h === 23 ? '23:59:59' : pad(h + 1) + ':00:00'));
        });
      });
      if (!returning) { $('#pb-results').innerHTML = '<div class="muted">Pick a channel and date, then press Search.</div>'; this.search(); }
      Nav.first(returning && p.lastFocus ? p.lastFocus : '#pb-search');
    },
    renderControls: function () {
      $('#pb-channel').textContent = 'CH ' + this.p.ch + ' · ' + chanName(this.dev, this.p.ch);
      $('#pb-date').textContent = this.p.date;
    },
    shiftDay: function (d) {
      var parts = this.p.date.split('-');
      var dt = new Date(+parts[0], +parts[1] - 1, +parts[2] + d);
      if (dt > new Date()) return;
      this.p.date = ymd(dt);
      this.renderControls();
    },
    shiftCh: function (d) {
      var chans = this.dev.channels || [];
      var idx = 0;
      for (var i = 0; i < chans.length; i++) if (chans[i].id === this.p.ch) idx = i;
      if (chans.length) this.p.ch = chans[(idx + d + chans.length) % chans.length].id;
      this.renderControls();
    },
    search: function () {
      var self = this, p = this.p;
      var box = $('#pb-results');
      box.innerHTML = '<div class="muted">Searching…</div>';
      var ready = bridge ? Promise.resolve() : connectBridge();
      ready.then(function () {
        return devApi(self.dev, '/api/records?ch=' + p.ch + '&start=' + encodeURIComponent(p.date + ' 00:00:00') + '&end=' + encodeURIComponent(p.date + ' 23:59:59'));
      }).then(function (j) {
        if (!j.files.length) { box.innerHTML = '<div class="muted">No recordings found for this day. You can still try an hour below.</div>'; return; }
        box.innerHTML = j.files.slice(0, 16).map(function (f, i) {
          return '<button class="btn pb-item" data-focus data-file="' + i + '"><div class="t">' + esc(f.start.slice(11, 16)) + ' – ' + esc(f.end.slice(11, 16)) + '</div>' +
            '<div class="e">' + esc((f.events || []).join(', ') || 'Recording') + '</div></button>';
        }).join('') + (j.files.length > 16 ? '<div class="muted">+' + (j.files.length - 16) + ' more · use the hour buttons</div>' : '');
        var cur = Nav.current();
        if (!cur || cur.id === 'pb-search' || !document.body.contains(cur)) Nav.first('[data-file]');
        $$('[data-file]', box).forEach(function (b) {
          b.addEventListener('click', function () {
            var f = j.files[+b.getAttribute('data-file')];
            self.playRange(f.start, f.end);
          });
        });
      }).catch(function (e) {
        box.innerHTML = '<div class="muted">Search failed: ' + esc(e.message) + '. You can still play by hour below.</div>';
      });
    },
    playRange: function (start, end) {
      var c = Nav.current();
      if (c && c.id) this.p.lastFocus = '#' + c.id;
      show('player', { id: this.dev.id, ch: this.p.ch, mode: 'playback', start: start, end: end });
    }
  });
  $('#pb-ch-prev').addEventListener('click', function () { screens.playback.shiftCh(-1); });
  $('#pb-ch-next').addEventListener('click', function () { screens.playback.shiftCh(1); });
  $('#pb-day-prev').addEventListener('click', function () { screens.playback.shiftDay(-1); });
  $('#pb-day-next').addEventListener('click', function () { screens.playback.shiftDay(1); });
  $('#pb-search').addEventListener('click', function () { screens.playback.search(); });

  // ---------------- Settings ----------------
  var sform = $('#settings-form');
  register('settings', {
    enter: function () {
      sform.gridMode.value = settings.gridMode;
      sform.snapInterval.value = String(settings.snapInterval);
      sform.fullStream.value = settings.fullStream;
      sform.bridgeUrl.value = settings.bridgeUrl || '';
      $('#settings-status').textContent = '';
      Nav.first('select[name=gridMode]');
    }
  });
  $('#btn-settings-save').addEventListener('click', function () {
    var prevBridge = settings.bridgeUrl;
    settings.gridMode = sform.gridMode.value;
    settings.snapInterval = parseInt(sform.snapInterval.value, 10) || 2;
    settings.fullStream = sform.fullStream.value;
    settings.bridgeUrl = sform.bridgeUrl.value.trim();
    saveSettings();
    var st = $('#settings-status');
    if (settings.bridgeUrl !== prevBridge || !bridge) {
      st.textContent = 'Checking bridge…'; st.className = 'status';
      connectBridge().then(function (b) {
        st.textContent = 'Bridge OK (' + b.base + ')'; st.className = 'status ok';
        setTimeout(back, 800);
      }, function (e) { st.textContent = 'Bridge not reachable: ' + e.message; st.className = 'status err'; });
    } else { toast('Settings saved'); back(); }
  });


  // ---------------- Alerts plumbing ----------------
  var watchStatus = null;
  var unseen = 0;
  var lastSynced = '';
  var syncTimer = null;
  var events = null;          // EventSource
  var alertsOnly = store.get('alertsOnly', false);

  function syncWatchSoon() { clearTimeout(syncTimer); syncTimer = setTimeout(syncWatch, 800); }
  // The bridge keeps watching the recorders saved here, even when no screen is open.
  function syncWatch() {
    if (!bridge) return;
    var list = devices.map(function (d) {
      return { id: d.id, name: d.name || d.host || d.serial, channels: d.channels || [], mode: d.mode === 'p2p' ? 'p2p' : 'ip',
        serial: d.serial, cloud: d.cloud || 'auto', cloudServer: d.cloudServer || '', host: d.host, httpPort: d.httpPort, rtspPort: d.rtspPort, user: d.user, pass: d.pass };
    });
    var body = JSON.stringify({ recorders: list });
    if (body === lastSynced) return;
    api('/api/watch/recorders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body }).then(function (j) {
      lastSynced = body; watchStatus = j.status; renderArmed();
    }).catch(function () { /* alerts unavailable on this bridge */ });
  }

  function refreshWatch() {
    if (!bridge) return Promise.resolve(null);
    return api('/api/watch').then(function (j) { watchStatus = j.status; renderArmed(); return j.status; }, function () { renderArmed(); return null; });
  }

  function renderArmed() {
    var pill = $('#armed-pill');
    if (!pill) return;
    if (!watchStatus) { pill.textContent = 'Alerts off'; pill.className = 'armed-pill'; return; }
    var r = watchStatus.rules;
    var on = watchStatus.armed;
    pill.textContent = r.armed === 'off' || !r.enabled ? 'Alerts off' : on ? 'Armed' : 'Armed ' + r.from;
    pill.className = 'armed-pill' + (on ? ' on' : '');
  }

  function onBridgeReady() {
    lastSynced = '';
    // Tell the bridge this device's time zone, so "10 PM to 7 AM" means local time.
    api('/api/watch/rules', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tzOffsetMin: -new Date().getTimezoneOffset() }) })
      .catch(function () {}).then(function () { syncWatch(); refreshWatch(); });
    openEventStream();
  }
  setInterval(function () { if (bridge) refreshWatch(); }, 60000);

  function openEventStream() {
    if (events || !bridge || !window.EventSource) return;
    events = new EventSource(bridge.base + '/api/events/stream');
    events.addEventListener('event', function (e) {
      var ev; try { ev = JSON.parse(e.data); } catch (x) { return; }
      var top = stack[stack.length - 1];
      if (top && top.name === 'alerts') screens.alerts.add(ev);
      if (ev.alert) {
        if (!top || top.name !== 'alerts') { unseen++; renderBadge(); }
        banner(ev);
      }
    });
    events.addEventListener('update', function (e) {
      var ev; try { ev = JSON.parse(e.data); } catch (x) { return; }
      var top = stack[stack.length - 1];
      if (top && top.name === 'alerts') screens.alerts.update(ev);
    });
    events.addEventListener('status', function () { refreshWatch(); });
  }

  function renderBadge() {
    var b = $('#alert-badge');
    b.textContent = unseen > 99 ? '99+' : unseen ? String(unseen) : '';
    b.classList.toggle('show', unseen > 0);
  }

  function evTime(iso) {
    var d = new Date(iso);
    var h = d.getHours(), m = d.getMinutes();
    return (h % 12 || 12) + ':' + pad(m) + ' ' + (h >= 12 ? 'PM' : 'AM');
  }
  function evDay(iso) {
    var d = new Date(iso), t = new Date(), y = new Date(); y.setDate(t.getDate() - 1);
    if (ymd(d) === ymd(t)) return 'Today';
    if (ymd(d) === ymd(y)) return 'Yesterday';
    return d.toDateString().slice(0, 10);
  }

  var bannerTimer = null, bannerEv = null;
  function beep() {
    try {
      var Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      var ctx = beep.ctx || (beep.ctx = new Ctx());
      [0, 0.22].forEach(function (t) {
        var o = ctx.createOscillator(), g = ctx.createGain();
        o.frequency.value = 880; o.connect(g); g.connect(ctx.destination);
        g.gain.setValueAtTime(0.0001, ctx.currentTime + t);
        g.gain.exponentialRampToValueAtTime(0.25, ctx.currentTime + t + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + t + 0.18);
        o.start(ctx.currentTime + t); o.stop(ctx.currentTime + t + 0.2);
      });
    } catch (e) { /* no sound */ }
  }
  function banner(ev) {
    bannerEv = ev;
    $('#ab-title').textContent = (ev.test ? 'Test: ' : '') + ev.label;
    $('#ab-sub').textContent = ev.camera + (ev.recorder ? ' · ' + ev.recorder : '') + ' · ' + evTime(ev.at);
    $('#alert-banner').classList.add('show');
    beep();
    clearTimeout(bannerTimer);
    bannerTimer = setTimeout(function () { $('#alert-banner').classList.remove('show'); }, 15000);
  }
  $('#ab-close').addEventListener('click', function () { $('#alert-banner').classList.remove('show'); });
  $('#ab-view').addEventListener('click', function () {
    $('#alert-banner').classList.remove('show');
    goTab('alerts');
  });

  // ---------------- Alerts screen ----------------
  function evRow(ev) {
    var thumb = ev.snapshot
      ? '<img alt="" src="' + bridge.base + '/api/events/snapshot?id=' + esc(ev.id) + '">'
      : '<span class="ev-icon' + (ev.alert ? ' hot' : '') + '"></span>';
    var tags = [];
    if (ev.test) tags.push('<i class="tag">Test</i>');
    if (ev.source === 'ai') tags.push('<i class="tag ai">myTcam AI</i>');
    if (ev.alert) tags.push('<i class="tag hot">Alert</i>');
    if (ev.cooledDown) tags.push('<i class="tag">Repeat</i>');
    if (ev.clip) tags.push('<i class="tag ok">▶ Clip</i>');
    else if (ev.alert && Date.now() - new Date(ev.at).getTime() < 60000 && !(ev.errors || []).some(function (x) { return /^clip/.test(x); })) tags.push('<i class="tag">Saving clip…</i>');
    (ev.sent || []).forEach(function (x) { if (x === 'telegram' || x === 'whatsapp') tags.push('<i class="tag ok">Sent: ' + (x === 'telegram' ? 'Telegram' : 'WhatsApp') + '</i>'); });
    if (ev.errors && ev.errors.length) tags.push('<i class="tag err" title="' + esc(ev.errors.join('; ')) + '">Not sent</i>');
    return '<button class="ev' + (ev.alert ? ' alert' : '') + '" data-focus data-ev="' + esc(ev.id) + '">' +
      '<span class="ev-thumb">' + thumb + '</span>' +
      '<span class="ev-main"><span class="ev-title">' + esc(ev.label) + '</span>' +
      '<span class="ev-sub">' + esc(ev.camera) + (ev.recorder ? ' · ' + esc(ev.recorder) : '') + '</span>' +
      '<span class="ev-tags">' + tags.join('') + '</span></span>' +
      '<span class="ev-time">' + evTime(ev.at) + '</span></button>';
  }

  register('alerts', {
    enter: function () {
      var self = this;
      unseen = 0; renderBadge();
      $('#btn-filter-alerts').classList.toggle('selected', alertsOnly);
      var list = $('#event-list');
      this.byId = {};
      var ready = bridge ? Promise.resolve() : connectBridge();
      list.innerHTML = '<div class="muted">Loading…</div>';
      ready.then(function () {
        refreshWatch().then(function () { self.renderStatus(); });
        return api('/api/events?limit=200' + (alertsOnly ? '&alerts=1' : ''));
      }).then(function (j) {
        self.events = j.events;
        self.render();
      }).catch(function (e) {
        list.innerHTML = '<div class="empty-state"><b>Alerts are not available</b><span>' + esc(e.message) + '</span></div>';
        Nav.first();
      });
    },
    renderStatus: function () {
      var box = $('#watch-status');
      if (!watchStatus) { box.innerHTML = ''; return; }
      var r = watchStatus.rules;
      var when = r.armed === 'off' ? 'Alerts are off. Events are still listed.' : r.armed === 'always' ? 'Armed all the time.' : 'Armed from ' + esc(r.from) + ' to ' + esc(r.to) + (watchStatus.armed ? ' (armed now).' : ' (not armed now).');
      var recs = watchStatus.recorders.map(function (x) {
        var cls = x.state === 'listening' ? 'ok' : x.state === 'connecting' || x.state === 'reconnecting' ? '' : 'err';
        var word = { listening: 'Listening', connecting: 'Connecting…', reconnecting: 'Reconnecting…', limited: 'No alarms over InstaOn', error: 'Not connected', stopped: 'Stopped' }[x.state] || x.state;
        return '<span class="rec-state ' + cls + '" title="' + esc(x.detail) + '">' + esc(x.name) + ': ' + word + '</span>';
      }).join('');
      var ai = watchStatus.ai || {};
      if (r.aiEnabled) {
        var aw = { running: 'Looking', idle: 'Waiting', loading: 'Starting…', error: 'Not working' }[ai.state] || ai.state;
        recs += '<span class="rec-state ' + (ai.state === 'running' ? 'ok' : ai.state === 'error' ? 'err' : '') + '" title="' + esc(ai.detail || '') + '">myTcam AI: ' + esc(aw || '') + '</span>';
      }
      box.innerHTML = '<span>' + when + '</span>' + recs;
    },
    render: function () {
      var list = $('#event-list'), self = this;
      var evs = (this.events || []).filter(function (e) { return !alertsOnly || e.alert; });
      if (!evs.length) {
        list.innerHTML = '<div class="empty-state"><b>No events yet</b><span>Events appear here when a camera detects something. Press <b>Send test alert</b> to try the whole path now.</span></div>';
        Nav.first('#btn-alerts-test');
        return;
      }
      var html = '', day = '';
      evs.forEach(function (ev) {
        var d = evDay(ev.at);
        if (d !== day) { day = d; html += '<div class="ev-day">' + esc(d) + '</div>'; }
        html += evRow(ev);
        self.byId[ev.id] = ev;
      });
      list.innerHTML = html;
      $$('[data-ev]', list).forEach(function (b) { self.bindRow(b); });
      Nav.first('[data-ev]');
    },
    bindRow: function (b) {
      var self = this;
      b.addEventListener('click', function () {
        var ev = self.byId[b.getAttribute('data-ev')];
        if (!ev) return;
        if (ev.clip || ev.snapshot) show('clip', { ev: ev });
        else if (findDevice(ev.recorderId)) show('player', { id: ev.recorderId, ch: ev.channel });
        else toast('No clip for this event');
      });
    },
    add: function (ev) {
      if (!this.events) return;
      this.events.unshift(ev);
      if (alertsOnly && !ev.alert) return;
      var cur = Nav.current();
      this.render();
      if (cur && cur.id && document.getElementById(cur.id)) Nav.focus(document.getElementById(cur.id));
    },
    update: function (ev) {
      if (!this.events) return;
      for (var i = 0; i < this.events.length; i++) if (this.events[i].id === ev.id) this.events[i] = ev;
      this.byId[ev.id] = ev;
      var row = $('[data-ev="' + ev.id + '"]');
      if (!row) return;
      var tmp = document.createElement('div');
      tmp.innerHTML = evRow(ev);
      var nr = tmp.firstChild;
      var wasFocused = row.classList.contains('focused');
      row.parentNode.replaceChild(nr, row);
      this.bindRow(nr);
      if (wasFocused) Nav.focus(nr);
    }
  });
  $('#btn-filter-alerts').addEventListener('click', function () {
    alertsOnly = !alertsOnly; store.set('alertsOnly', alertsOnly);
    screens.alerts.enter();
  });
  function sendTest() {
    var d = devices[0];
    return api('/api/watch/test', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recorderId: d ? d.id : '', channel: d && d.channels && d.channels[0] ? d.channels[0].id : 1 }) })
      .then(function () { toast('Test alert started: a clip is being saved and sent'); }, function (e) { toast('Test failed: ' + e.message); });
  }
  $('#btn-alerts-test').addEventListener('click', sendTest);
  $('#btn-alerts-clear').addEventListener('click', function () {
    var btn = this;
    if (!btn.dataset.confirm) { btn.dataset.confirm = '1'; btn.textContent = 'Press again to clear'; setTimeout(function () { delete btn.dataset.confirm; btn.textContent = 'Clear'; }, 3000); return; }
    delete btn.dataset.confirm; btn.textContent = 'Clear';
    api('/api/events/clear', { method: 'POST' }).then(function () { screens.alerts.enter(); });
  });

  // ---------------- Clip player ----------------
  register('clip', {
    enter: function (p) {
      var ev = p.ev, v = $('#clip-video');
      this.ev = ev;
      $('#clip-title').textContent = ev.label + ' · ' + ev.camera;
      $('#clip-info').textContent = (ev.recorder ? ev.recorder + ' · ' : '') + evDay(ev.at) + ' ' + evTime(ev.at);
      var photo = !ev.clip;
      $('#screen-clip').classList.toggle('photo', photo);
      if (photo) $('#clip-image').src = bridge.base + '/api/events/snapshot?id=' + encodeURIComponent(ev.id);
      else {
        v.src = bridge.base + '/api/events/clip?id=' + encodeURIComponent(ev.id);
        v.play().catch(function () {});
      }
      $('#btn-clip-live').style.display = findDevice(ev.recorderId) ? '' : 'none';
      Nav.first(photo ? (findDevice(ev.recorderId) ? '#btn-clip-live' : '[data-back]') : '#btn-clip-replay');
    },
    leave: function () { var v = $('#clip-video'); v.pause(); v.removeAttribute('src'); v.load(); }
  });
  $('#btn-clip-replay').addEventListener('click', function () { var v = $('#clip-video'); v.currentTime = 0; v.play().catch(function () {}); });
  $('#btn-clip-live').addEventListener('click', function () { var ev = screens.clip.ev; show('player', { id: ev.recorderId, ch: ev.channel }, true); });

  // ---------------- Rules screen ----------------
  var rform = $('#rules-form');
  var camSel = [];
  function rulesStatus(msg, cls) { var s = $('#rules-status'); s.textContent = msg; s.className = 'status ' + (cls || ''); }
  function renderChips() {
    var html = '';
    devices.forEach(function (d) {
      (d.channels || []).forEach(function (c) {
        var key = d.id + ':' + c.id;
        html += '<button type="button" class="chip' + (camSel.indexOf(key) >= 0 ? ' selected' : '') + '" data-focus data-cam="' + esc(key) + '">' +
          esc(c.name || 'CAM ' + c.id) + (devices.length > 1 ? ' <small>' + esc(d.name || '') + '</small>' : '') + '</button>';
      });
    });
    $('#cam-chips').innerHTML = html || '<span class="muted">Add a recorder first.</span>';
    $('#cam-hint').textContent = camSel.length ? camSel.length + ' selected' : 'all cameras (tap to pick some)';
    $$('[data-cam]').forEach(function (b) {
      b.addEventListener('click', function () {
        var k = b.getAttribute('data-cam'), i = camSel.indexOf(k);
        if (i >= 0) camSel.splice(i, 1); else camSel.push(k);
        b.classList.toggle('selected', i < 0);
        $('#cam-hint').textContent = camSel.length ? camSel.length + ' selected' : 'all cameras (tap to pick some)';
      });
    });
  }
  function syncArmedRow() { rform.setAttribute('data-armed', rform.armed.value); rform.setAttribute('data-ai', rform.aiEnabled.value); }
  rform.armed.addEventListener('change', syncArmedRow);
  rform.aiEnabled.addEventListener('change', syncArmedRow);
  function aiStateText(st) {
    var ai = st && st.ai || {};
    if (!st || !st.rules.aiEnabled) return '';
    if (ai.state === 'running') return 'working' + (ai.stats && ai.stats.ms ? ', ' + (ai.stats.ms / 1000).toFixed(1) + ' s a picture' : '');
    if (ai.state === 'loading') return 'starting…';
    if (ai.state === 'idle') return ai.detail || 'waiting';
    if (ai.state === 'error') return 'not working: ' + ai.detail;
    return '';
  }
  register('rules', {
    enter: function () {
      rulesStatus('');
      var ready = bridge ? Promise.resolve() : connectBridge();
      ready.then(refreshWatch).then(function (st) {
        if (!st) { rulesStatus('Alerts are not available on this device.', 'err'); return; }
        var r = st.rules, n = st.notify;
        rform.armed.value = r.armed; rform.from.value = r.from; rform.to.value = r.to;
        rform.types.value = r.types;
        rform.aiEnabled.value = r.aiEnabled ? '1' : '0'; rform.aiObjects.value = r.aiObjects || 'all';
        rform.aiEvery.value = String(r.aiEvery || 4); if (!rform.aiEvery.value) rform.aiEvery.value = '4';
        rform.aiMinScore.value = String(r.aiMinScore || 0.55); if (!rform.aiMinScore.value) rform.aiMinScore.value = '0.55';
        $('#ai-state').textContent = aiStateText(st);
        rform.cooldownSec.value = String(r.cooldownSec); rform.clipSeconds.value = String(r.clipSeconds);
        if (!rform.cooldownSec.value) rform.cooldownSec.value = '120';
        if (!rform.clipSeconds.value) rform.clipSeconds.value = '10';
        rform.tgEnabled.value = n.telegram.enabled ? '1' : '0'; rform.tgToken.value = n.telegram.token; rform.tgChat.value = n.telegram.chatId;
        rform.waEnabled.value = n.whatsapp.enabled ? '1' : '0'; rform.waToken.value = n.whatsapp.token; rform.waPhoneId.value = n.whatsapp.phoneId;
        rform.waTo.value = n.whatsapp.to; rform.waTemplate.value = n.whatsapp.template; rform.waLang.value = n.whatsapp.lang || 'en';
        camSel = (r.cameras || []).slice();
        syncArmedRow();
        renderChips();
      }, function (e) { rulesStatus(e.message, 'err'); });
      syncArmedRow();
      Nav.first('select[name=armed]');
    }
  });
  function saveRules() {
    var t = /^(\d{1,2}):(\d{2})$/;
    var from = rform.from.value.trim(), to = rform.to.value.trim();
    if (rform.armed.value === 'schedule' && (!t.test(from) || !t.test(to))) { rulesStatus('Write the hours like 22:00 and 07:00', 'err'); return Promise.reject(new Error('bad time')); }
    var rules = { enabled: true, armed: rform.armed.value, from: from, to: to, types: rform.types.value,
      cooldownSec: +rform.cooldownSec.value, clipSeconds: +rform.clipSeconds.value, cameras: camSel,
      aiEnabled: rform.aiEnabled.value === '1', aiObjects: rform.aiObjects.value, aiEvery: +rform.aiEvery.value, aiMinScore: +rform.aiMinScore.value, tzOffsetMin: -new Date().getTimezoneOffset() };
    var notify = {
      telegram: { enabled: rform.tgEnabled.value === '1', token: rform.tgToken.value.trim(), chatId: rform.tgChat.value.trim() },
      whatsapp: { enabled: rform.waEnabled.value === '1', token: rform.waToken.value.trim(), phoneId: rform.waPhoneId.value.trim(), to: rform.waTo.value, template: rform.waTemplate.value.trim(), lang: rform.waLang.value.trim() || 'en' }
    };
    rulesStatus('Saving…');
    var h = { 'Content-Type': 'application/json' };
    return api('/api/watch/rules', { method: 'POST', headers: h, body: JSON.stringify(rules) }).then(function () {
      return api('/api/watch/notify', { method: 'POST', headers: h, body: JSON.stringify(notify) });
    }).then(function (j) {
      rform.tgToken.value = j.notify.telegram.token; rform.waToken.value = j.notify.whatsapp.token;
      rulesStatus('Saved', 'ok');
      return refreshWatch().then(function (st) { $('#ai-state').textContent = aiStateText(st); setTimeout(function () { refreshWatch().then(function (s2) { $('#ai-state').textContent = aiStateText(s2); }); }, 4000); return st; });
    }, function (e) { rulesStatus('Could not save: ' + e.message, 'err'); throw e; });
  }
  $('#btn-rules-save').addEventListener('click', function () { saveRules().catch(function () {}); });
  $('#btn-rules-save2').addEventListener('click', function () { saveRules().catch(function () {}); });
  $('#btn-rules-test').addEventListener('click', function () {
    saveRules().then(sendTest).then(function () { rulesStatus('Test alert started. Check Telegram / WhatsApp and the Alerts tab in a few seconds.', 'ok'); }).catch(function () {});
  });

  // ---------------- start ----------------
  connectBridge().catch(function () { /* shown on home */ });
  show('home');
  if (!devices.length) setTimeout(function () { Nav.first('#card-add'); }, 50);
})();
