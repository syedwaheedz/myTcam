/* myTcam webOS app: recorders, live grid, full-screen live with PTZ, playback. */
(function () {
  'use strict';

  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };
  var KEY = Nav.KEY;
  var VERSION = '1.3.2';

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
  function saveDevices() { store.set('devices', devices); }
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
    if (stack.length <= 1) { Luna.exitApp(); return; }
    if (screens[cur.name].leave) screens[cur.name].leave();
    stack.pop();
    activate(true);
  }
  function activate(returning) {
    var top = stack[stack.length - 1];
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
  $('#btn-settings').addEventListener('click', function () { show('settings'); });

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
  var gridState = { tiles: [], timers: [], players: [], workers: [], paused: false };

  function stopThumbnailWorkers() {
    gridState.workers.forEach(function (w) {
      w.dead = true;
      if (w.player) { try { w.player.stop(); } catch (e) { /* ignore */ } }
      if (w.video && w.video.parentNode) w.video.parentNode.removeChild(w.video);
    });
    gridState.workers = [];
  }

  function stopGrid() {
    gridState.timers.forEach(clearTimeout);
    gridState.timers = [];
    gridState.players.forEach(function (p) { p.stop(); });
    gridState.players = [];
    stopThumbnailWorkers();
    gridState.tiles.forEach(function (t) { t.dead = true; });
    gridState.tiles = [];
  }

  // P2P thumbnail grid: a TV can only hardware-decode a couple of H.265 streams at once, so
  // instead of playing every tile live, a small pool of decoders cycles through the channels,
  // grabbing one frame from each into its tile. All cameras stay visible as refreshing
  // thumbnails; tapping a tile opens the full live stream (a single decode).
  function startThumbnailGrid(dev, chans, grid) {
    var POOL = 2, CAPTURE_MS = 450, CYCLE_GAP = 120;
    var live = chans.filter(function (c) { return dev.noCam.indexOf(c.id) < 0; }).map(function (c) { return c.id; });
    if (!live.length) return;
    var qi = 0;
    function nextCh() { var ch = live[qi % live.length]; qi++; return ch; }
    function drawThumb(tile, video) {
      var canvas = $('canvas.thumb', tile); if (!canvas || !video.videoWidth) return;
      var cw = canvas.width = tile.clientWidth, chh = canvas.height = tile.clientHeight;
      var ctx = canvas.getContext('2d');
      var vr = video.videoWidth / video.videoHeight, tr = cw / chh, dw, dh;
      if (vr > tr) { dw = cw; dh = cw / vr; } else { dh = chh; dw = chh * vr; }
      ctx.fillStyle = '#05070b'; ctx.fillRect(0, 0, cw, chh);
      ctx.drawImage(video, (cw - dw) / 2, (chh - dh) / 2, dw, dh);
      var st = $('.state', tile); if (st) st.style.display = 'none';
      tile.classList.add('live-on');
    }
    for (var w = 0; w < Math.min(POOL, live.length); w++) makeWorker();
    function makeWorker() {
      var video = document.createElement('video');
      video.muted = true; video.playsInline = true; video.setAttribute('playsinline', ''); video.style.display = 'none';
      grid.appendChild(video);
      var worker = { video: video, player: null, dead: false };
      gridState.workers.push(worker);
      function run() {
        if (worker.dead) return;
        var ch = nextCh();
        var tile = grid.querySelector('.tile[data-ch="' + ch + '"]');
        var pl = new StreamPlayer(video, { mode: 'live', giveUpNoVideo: 9000 });
        pl.audioMuted = true; // grid thumbnails are always silent; audio is a per-camera choice in full screen
        worker.player = pl;
        var done = false, t1 = null, t2 = null;
        function finish(ok) {
          if (done) return; done = true;
          clearTimeout(t1); clearTimeout(t2);
          try { pl.stop(); } catch (e) { /* ignore */ }
          if (!ok && tile && dev.noCam.indexOf(ch) < 0) {
            dev.noCam.push(ch); tile.classList.add('nocam');
            var st = $('.state', tile); if (st) { st.style.display = ''; st.className = 'state nocam'; st.textContent = 'No camera'; }
            var cv = $('canvas.thumb', tile); if (cv) cv.remove();
          }
          if (!worker.dead) t2 = setTimeout(run, CYCLE_GAP);
          gridState.timers.push(t2);
        }
        pl.on('playing', function () { t1 = setTimeout(function () { if (tile) drawThumb(tile, video); finish(true); }, CAPTURE_MS); gridState.timers.push(t1); });
        pl.on('novideo', function () { finish(false); });
        t1 = setTimeout(function () { finish(!!video.videoWidth); }, 11000); gridState.timers.push(t1);
        session(dev).then(function (tok) { if (!worker.dead) pl.start(bridge.base, { token: tok, ch: ch, sub: 1 }); }, function () { finish(false); });
      }
      run();
    }
  }

  function snapshotLoop(tile, dev, ch, img, stateEl) {
    var stopped = false;
    tile.dead = false;
    function next(delay) {
      gridState.timers.push(setTimeout(load, delay));
    }
    function load() {
      if (tile.dead || stopped) return;
      session(dev).then(function (t) {
        var n = new Image();
        n.onload = function () {
          if (tile.dead) return;
          img.src = n.src; stateEl.style.display = 'none';
          next(settings.snapInterval * 1000);
        };
        n.onerror = function () {
          if (tile.dead) return;
          stateEl.style.display = ''; stateEl.textContent = 'No picture';
          next(Math.max(5000, settings.snapInterval * 1000));
        };
        n.src = bridge.base + '/api/snapshot?token=' + t + '&ch=' + ch + '&_=' + Date.now();
      }, function (e) {
        stateEl.textContent = e.message;
        next(8000);
      });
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
      var layout = settings.layout || 4;
      var chans = dev.channels || [];
      var pages = Math.max(1, Math.ceil(chans.length / layout));
      if (p.page >= pages) p.page = 0;
      var shape = LAYOUTS[layout] || [2, 2];
      var grid = $('#grid');
      grid.style.gridTemplateColumns = 'repeat(' + shape[0] + ', 1fr)';
      grid.style.gridTemplateRows = 'repeat(' + shape[1] + ', 1fr)';
      $('#grid-title').textContent = dev.name || dev.host;
      $('#grid-pager').textContent = pages > 1 ? 'Page ' + (p.page + 1) + ' / ' + pages : '';
      $$('[data-layout]').forEach(function (b) { b.classList.toggle('selected', +b.getAttribute('data-layout') === layout); });
      var slice = chans.slice(p.page * layout, p.page * layout + layout);
      var isP2P = dev.mode === 'p2p';
      // Channels the recorder has no camera on: once learned, don't auto-load them again. A tap re-probes.
      dev.noCam = dev.noCam || [];
      var self = this;
      // IP cameras: show live on small layouts, else periodic snapshots. P2P: thumbnail cycling.
      var ipLive = !isP2P && settings.gridMode === 'live' && layout <= 4;
      var html = '';
      for (var i = 0; i < layout; i++) {
        var c = slice[i];
        if (!c) { html += '<div class="tile empty"></div>'; continue; }
        var dead = dev.noCam.indexOf(c.id) >= 0;
        var inner = dead ? '' : (isP2P ? '<canvas class="thumb"></canvas>' : (ipLive ? '<video muted autoplay playsinline></video>' : '<img alt="">'));
        html += '<div class="tile' + (dead ? ' nocam' : '') + '" data-focus data-ch="' + c.id + '">' + inner +
          '<div class="state' + (dead ? ' nocam' : '') + '">' + (dead ? 'No camera' : 'Loading…') + '</div>' +
          '<div class="label"><span>' + esc(c.name) + '</span><span class="muted">CH ' + c.id + '</span></div></div>';
      }
      grid.innerHTML = html;
      $$('.tile[data-ch]', grid).forEach(function (tile) {
        var ch = +tile.getAttribute('data-ch');
        var tileObj = {};
        gridState.tiles.push(tileObj);
        var dead = dev.noCam.indexOf(ch) >= 0;
        tile.addEventListener('click', function () {
          if (dead) { dev.noCam = dev.noCam.filter(function (x) { return x !== ch; }); self.render(true); return; } // re-probe
          show('player', { id: dev.id, ch: ch });
        });
        if (dead || isP2P) return; // P2P tiles are driven by the thumbnail cycler below
        if (ipLive) {
          var stateEl = $('.state', tile);
          var pl = new StreamPlayer($('video', tile), { mode: 'live' });
          pl.audioMuted = true; // grid is silent; audio is per-camera in full screen
          pl.on('status', function (s) { stateEl.style.display = ''; stateEl.textContent = s; });
          pl.on('error', function (s) { stateEl.style.display = ''; stateEl.textContent = s; });
          pl.on('playing', function () { stateEl.style.display = 'none'; tile.classList.add('live-on'); });
          pl.on('unsupported', function (m) { stateEl.style.display = ''; stateEl.textContent = 'This monitor cannot decode ' + m.kind + ' here. Switch Settings → Grid view to Snapshots.'; });
          session(dev).then(function (t) { pl.start(bridge.base, { token: t, ch: ch, sub: 1 }); });
          gridState.players.push(pl);
        } else {
          snapshotLoop(tileObj, dev, ch, $('img', tile), $('.state', tile));
        }
      });
      this.thumbCtx = { dev: dev, slice: slice, grid: grid, isP2P: isP2P };
      var playBtn = $('#btn-grid-play');
      if (playBtn) playBtn.textContent = gridState.paused ? '▶' : '⏸';
      if (isP2P && !gridState.paused) startThumbnailGrid(dev, slice, grid);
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
    gridState.paused = !gridState.paused;
    this.textContent = gridState.paused ? '▶' : '⏸';
    this.title = gridState.paused ? 'Resume live' : 'Pause live';
    var ctx = screens.grid.thumbCtx;
    if (gridState.paused) stopThumbnailWorkers();      // freeze thumbnails on the last frame
    else if (ctx && ctx.isP2P) startThumbnailGrid(ctx.dev, ctx.slice, ctx.grid); // resume cycling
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

  // ---------------- start ----------------
  connectBridge().catch(function () { /* shown on home */ });
  show('home');
  if (!devices.length) setTimeout(function () { Nav.first('#card-add'); }, 50);
})();
