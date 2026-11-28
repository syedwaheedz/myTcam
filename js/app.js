// myTcam: webOS viewer for CP Plus / Dahua DVRs

(function () {
  'use strict';

  var KEY = {
    LEFT: 37, UP: 38, RIGHT: 39, DOWN: 40, ENTER: 13, BACK: 461, ESC: 27,
    RED: 403, GREEN: 404, YELLOW: 405, BLUE: 406,
    PLAY: 415, PAUSE: 19, STOP: 413
  };

  // Desktop testing: F1-F4 stand in for the colour keys, Escape for Back.
  var DESKTOP_ALIASES = { 112: KEY.RED, 113: KEY.GREEN, 114: KEY.YELLOW, 115: KEY.BLUE, 27: KEY.BACK, 8: KEY.BACK };

  var GRID_COLS = { '2x2': 2, '3x3': 3, '4x4': 4 };

  var state = {
    view: 'setup',
    grid: '2x2',
    channelCount: 4,
    selected: 0,
    single: null,
    toolbar: false,
    ptz: false,
    ptzMoving: null,
    ptzSafety: null,
    recording: null
  };

  // ---------- helpers ----------

  function $(id) { return document.getElementById(id); }

  function isVisible(el) { return !!(el.offsetWidth || el.offsetHeight); }

  function focusablesIn(root) {
    return Array.prototype.filter.call(root.querySelectorAll('.focusable'), isVisible);
  }

  function moveFocus(root, delta) {
    var list = focusablesIn(root);
    if (!list.length) return;
    var i = list.indexOf(document.activeElement);
    var next = i < 0 ? 0 : Math.max(0, Math.min(list.length - 1, i + delta));
    list[next].focus();
    if (list[next].scrollIntoView) list[next].scrollIntoView({ block: 'nearest' });
  }

  function cycleSelect(sel, delta) {
    var n = sel.options.length;
    sel.selectedIndex = (sel.selectedIndex + delta + n) % n;
    sel.dispatchEvent(new Event('change'));
  }

  function platformBack() {
    if (window.webOS && webOS.platformBack) webOS.platformBack();
    else if (window.PalmSystem && PalmSystem.platformBack) PalmSystem.platformBack();
  }

  var toastTimer;
  function toast(msg) {
    var el = $('toast');
    el.textContent = msg;
    el.classList.add('visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('visible'); }, 3000);
  }

  function errorText(err) {
    if (!err) return 'Unknown error';
    if (err.status === 401) return 'Login failed: check username and password';
    if (err.status === 403) return err.message;
    if (err.status === 0) return 'Cannot reach DVR: ' + err.message;
    return err.message || 'HTTP ' + err.status;
  }

  // ---------- settings ----------

  var SETTINGS_KEY = 'myTcam_settings';

  function loadSettings() {
    try { return JSON.parse(localStorage.getItem(SETTINGS_KEY)) || null; } catch (e) { return null; }
  }

  function saveSettings(cfg) {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(cfg)); } catch (e) { }
  }

  function formConfig() {
    return {
      host: $('dvr-host').value.trim(),
      port: $('dvr-port').value.trim() || '80',
      user: $('dvr-user').value.trim(),
      pass: $('dvr-pass').value,
      streamMode: $('stream-mode').value,
      proxyUrl: $('proxy-url').value.trim(),
      channelCount: parseInt($('channel-count').value, 10) || 4,
      channelBase: parseInt($('channel-base').value, 10) === 0 ? 0 : 1
    };
  }

  // ---------- views ----------

  function showView(name) {
    Array.prototype.forEach.call(document.querySelectorAll('.view'), function (v) {
      v.classList.toggle('active', v.id === 'view-' + name);
    });
    state.view = name;
    renderKeyHints();
  }

  var HINTS = {
    live: [['OK', '', 'Fullscreen'], ['RED', 'red', 'Menu'], ['GREEN', 'green', 'Layout'],
      ['YELLOW', 'yellow', 'Snapshot'], ['BLUE', 'blue', 'Playback'], ['BACK', '', 'Settings']],
    single: [['◀ ▶', '', 'Channel'], ['RED', 'red', 'PTZ'], ['GREEN', 'green', 'Snapshot'],
      ['BACK', '', 'Grid']],
    ptz: [['D-pad', '', 'Pan / tilt (hold)'], ['YELLOW', 'yellow', 'Zoom in'], ['BLUE', 'blue', 'Zoom out'],
      ['1-9', '', 'Preset'], ['RED', 'red', 'Close PTZ']],
    playback: [['▲ ▼', '', 'Move'], ['OK', '', 'Select / play'], ['BACK', '', 'Live view']]
  };

  function renderKeyHints() {
    var bar = $('key-hints');
    var key = state.view === 'single' && state.ptz ? 'ptz' : state.view;
    var hints = HINTS[key] || [];
    bar.innerHTML = '';
    bar.classList.toggle('hidden', hints.length === 0);
    hints.forEach(function (h) {
      var span = document.createElement('span');
      span.className = 'key-hint';
      var k = document.createElement('span');
      k.className = 'key' + (h[1] ? ' ' + h[1] : '');
      k.textContent = h[0];
      span.appendChild(k);
      span.appendChild(document.createTextNode(' ' + h[2]));
      bar.appendChild(span);
    });
  }

  // ---------- setup ----------

  function setStatus(msg, type) {
    var el = $('setup-status');
    el.textContent = msg;
    el.className = 'setup-status' + (type ? ' ' + type : '');
  }

  function toggleProxyField() {
    $('proxy-group').style.display = $('stream-mode').value === 'hls' ? 'block' : 'none';
  }

  function initSetup() {
    var s = loadSettings();
    if (s) {
      $('dvr-host').value = s.host || '';
      $('dvr-port').value = s.port || '80';
      $('dvr-user').value = s.user || '';
      $('dvr-pass').value = s.pass || '';
      $('stream-mode').value = s.streamMode || 'snapshot';
      $('proxy-url').value = s.proxyUrl || '';
      $('channel-count').value = String(s.channelCount || 4);
      $('channel-base').value = String(s.channelBase === 0 ? 0 : 1);
    }
    toggleProxyField();
    $('stream-mode').addEventListener('change', toggleProxyField);
    $('btn-test').addEventListener('click', testConnection);
    $('btn-connect').addEventListener('click', connect);
    $('btn-forget').addEventListener('click', forgetDvr);
    $('pass-toggle').addEventListener('click', togglePassword);
    $('dvr-pass').addEventListener('input', updatePassCount);
    updatePassCount();
    $('dvr-host').focus();
  }

  function togglePassword() {
    var input = $('dvr-pass');
    var showing = input.type === 'text';
    input.type = showing ? 'password' : 'text';
    $('pass-toggle').textContent = showing ? 'Show' : 'Hide';
  }

  // On a TV on-screen keyboard it's easy to add a trailing space or an auto-capital; show the count and flag spaces.
  function updatePassCount() {
    var v = $('dvr-pass').value;
    var count = $('pass-count');
    if (!v) { count.textContent = ''; count.className = 'field-count'; return; }
    var spaces = v !== v.trim();
    count.textContent = '(' + v.length + ' characters' + (spaces ? ', has a leading/trailing space' : '') + ')';
    count.className = 'field-count' + (spaces ? ' warn' : '');
  }

  function forgetDvr() {
    try { localStorage.removeItem(SETTINGS_KEY); } catch (e) { }
    ['dvr-host', 'dvr-user', 'dvr-pass', 'proxy-url'].forEach(function (id) { $(id).value = ''; });
    $('dvr-pass').type = 'password';
    $('pass-toggle').textContent = 'Show';
    updatePassCount();
    setStatus('Saved DVR details removed from this TV', 'success');
  }

  function validate(cfg) {
    if (!cfg.host) return 'Enter the DVR IP address';
    if (!cfg.user) return 'Enter the DVR username';
    if (/["\\]/.test(cfg.user)) return 'Username cannot contain quotes or backslashes';
    return null;
  }

  function applyConfig(cfg) {
    DahuaAPI.init(cfg);
    StreamManager.init({ mode: cfg.streamMode, proxyUrl: cfg.proxyUrl });
    state.channelCount = cfg.channelCount;
  }

  function describeDevice(info) {
    var parts = [info.deviceType || 'DVR'];
    if (info.hardwareVersion) parts.push('hw ' + info.hardwareVersion);
    return parts.join(', ');
  }

  function testConnection() {
    var cfg = formConfig();
    var problem = validate(cfg);
    if (problem) { setStatus(problem, 'error'); return; }
    setStatus('Testing connection…');
    applyConfig(cfg);
    DahuaAPI.testConnection().then(function (info) {
      setStatus('Connected: ' + describeDevice(info), 'success');
    }).catch(function (err) {
      setStatus(errorText(err), 'error');
    });
  }

  function connect() {
    var cfg = formConfig();
    var problem = validate(cfg);
    if (problem) { setStatus(problem, 'error'); return; }
    applyConfig(cfg);
    setStatus('Connecting…');
    DahuaAPI.testConnection().then(function () {
      saveSettings(cfg);
      setStatus('');
      showLive();
    }).catch(function (err) {
      if (err.status === 401) { setStatus(errorText(err), 'error'); return; }
      setStatus('');
      toast('Could not verify the DVR. Showing cameras anyway.');
      showLive();
    });
  }

  // ---------- live grid ----------

  function showLive() {
    closeToolbar();
    showView('live');
    buildGrid();
  }

  function buildGrid() {
    StreamManager.stopAll();
    var grid = $('camera-grid');
    grid.innerHTML = '';
    grid.className = 'camera-grid grid-' + state.grid;
    var cols = GRID_COLS[state.grid];
    var total = cols * cols;
    var interval = cols >= 4 ? 4000 : cols === 3 ? 3000 : 2000;

    for (var i = 0; i < total; i++) {
      var cell = document.createElement('div');
      cell.className = 'camera-cell';
      cell.dataset.index = i;
      var ch = i + 1;
      if (ch <= state.channelCount) {
        var label = document.createElement('div');
        label.className = 'cell-label';
        label.textContent = 'CH ' + ch;
        cell.appendChild(label);
        StreamManager.play(ch, cell, { subtype: 1, snapshotIntervalMs: interval });
        cell.addEventListener('click', openSingle.bind(null, ch));
      } else {
        var empty = document.createElement('div');
        empty.className = 'cell-offline';
        empty.textContent = 'No channel';
        cell.appendChild(empty);
      }
      grid.appendChild(cell);
    }
    selectCell(Math.min(state.selected, Math.min(total, state.channelCount) - 1));
  }

  function selectCell(index) {
    Array.prototype.forEach.call(document.querySelectorAll('.camera-cell'), function (c, i) {
      c.classList.toggle('selected', i === index);
    });
    state.selected = index;
    $('osd-info').textContent = 'CH ' + (index + 1) + '  ·  ' + state.grid;
  }

  function moveSelection(dx, dy) {
    var cols = GRID_COLS[state.grid];
    var last = Math.min(cols * cols, state.channelCount) - 1;
    var row = Math.floor(state.selected / cols);
    var col = state.selected % cols;
    var next = Math.max(0, Math.min(cols - 1, col + dx)) + Math.max(0, row + dy) * cols;
    if (next <= last) selectCell(next);
  }

  function cycleGrid() {
    var order = ['2x2', '3x3', '4x4'];
    setGrid(order[(order.indexOf(state.grid) + 1) % order.length]);
  }

  function setGrid(layout) {
    state.grid = layout;
    buildGrid();
    toast('Layout ' + layout);
  }

  function openToolbar() {
    state.toolbar = true;
    $('live-toolbar').classList.remove('hidden');
    $('live-toolbar').querySelector('.tool-btn').focus();
  }

  function closeToolbar() {
    state.toolbar = false;
    $('live-toolbar').classList.add('hidden');
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  }

  function runToolbarAction(action) {
    closeToolbar();
    if (action.indexOf('grid-') === 0) setGrid(action.substring(5));
    else if (action === 'snapshot') captureSnapshot();
    else if (action === 'playback') showPlayback();
    else if (action === 'settings') showSetup();
  }

  function showSetup() {
    StreamManager.stopAll();
    stopPtz();
    showView('setup');
    $('btn-connect').focus();
  }

  // ---------- single camera ----------

  function openSingle(channel) {
    if (channel < 1 || channel > state.channelCount) return;
    StreamManager.stopAll();
    stopPtz();
    state.single = channel;
    showView('single');
    var container = $('single-container');
    container.innerHTML = '';
    StreamManager.play(channel, container, { subtype: 0, snapshotIntervalMs: 1000 });
    $('single-osd-ch').textContent = 'CH ' + channel + '  ·  main stream';
    if (state.ptz) loadPresets();
  }

  function closeSingle() {
    stopPtz();
    setPtzVisible(false);
    state.selected = state.single - 1;
    state.single = null;
    showLive();
  }

  // ---------- PTZ ----------

  function setPtzVisible(on) {
    state.ptz = on;
    $('ptz-overlay').classList.toggle('hidden', !on);
    renderKeyHints();
    if (on) loadPresets();
  }

  function loadPresets() {
    var box = $('ptz-presets');
    box.textContent = '';
    DahuaAPI.ptzGetPresets(state.single).then(function (presets) {
      presets.slice(0, 9).forEach(function (p, i) {
        var b = document.createElement('span');
        b.className = 'preset-chip';
        b.textContent = (i + 1) + ' ' + (p.Name || 'Preset ' + p.Index);
        b.dataset.preset = p.Index;
        box.appendChild(b);
      });
      if (!presets.length) box.textContent = 'No presets';
    }).catch(function () { box.textContent = 'PTZ not available'; });
  }

  function startPtz(code) {
    if (!state.single) return;
    if (state.ptzMoving === code) { armPtzSafety(); return; }
    stopPtz();
    state.ptzMoving = code;
    highlightPtz(code);
    DahuaAPI.ptzStart(state.single, code).catch(function (err) { toast('PTZ: ' + errorText(err)); stopPtz(); });
    armPtzSafety();
  }

  // Key-repeat refreshes this; if keyup is ever missed the camera still stops.
  function armPtzSafety() {
    clearTimeout(state.ptzSafety);
    state.ptzSafety = setTimeout(stopPtz, 1500);
  }

  function stopPtz() {
    clearTimeout(state.ptzSafety);
    if (state.ptzMoving && state.single) DahuaAPI.ptzStop(state.single, state.ptzMoving).catch(function () {});
    state.ptzMoving = null;
    highlightPtz(null);
  }

  function highlightPtz(code) {
    Array.prototype.forEach.call(document.querySelectorAll('[data-ptz]'), function (b) {
      b.classList.toggle('active', b.dataset.ptz === code);
    });
  }

  function gotoPreset(n) {
    var chip = $('ptz-presets').querySelectorAll('.preset-chip')[n - 1];
    var index = chip ? chip.dataset.preset : n;
    DahuaAPI.ptzGotoPreset(state.single, index).then(function () {
      toast('Preset ' + n);
    }).catch(function (err) { toast('Preset: ' + errorText(err)); });
  }

  // ---------- snapshot ----------

  function captureSnapshot() {
    var ch = state.single || state.selected + 1;
    toast('Capturing CH ' + ch + '…');
    DahuaAPI.getSnapshot(ch).then(function (blob) {
      var url = URL.createObjectURL(blob);
      var img = $('snapshot-img');
      if (img.dataset.objectUrl) URL.revokeObjectURL(img.dataset.objectUrl);
      img.dataset.objectUrl = url;
      img.src = url;
      $('snapshot-caption').textContent = 'CH ' + ch + '  ·  ' + new Date().toLocaleString();
      $('snapshot-preview').classList.remove('hidden');
      clearTimeout(captureSnapshot.timer);
      captureSnapshot.timer = setTimeout(hideSnapshot, 5000);
    }).catch(function (err) { toast('Snapshot failed: ' + errorText(err)); });
  }

  function hideSnapshot() {
    $('snapshot-preview').classList.add('hidden');
  }

  // ---------- playback ----------

  function showPlayback() {
    StreamManager.stopAll();
    showView('playback');
    var sel = $('pb-channel');
    sel.innerHTML = '';
    for (var i = 1; i <= state.channelCount; i++) {
      var opt = document.createElement('option');
      opt.value = i;
      opt.textContent = 'CH ' + i;
      sel.appendChild(opt);
    }
    sel.value = String(state.selected + 1);
    if (!$('pb-date').value) $('pb-date').value = new Date().toISOString().split('T')[0];
    $('pb-channel').focus();
  }

  function searchRecordings() {
    var ch = parseInt($('pb-channel').value, 10);
    var date = $('pb-date').value;
    if (!date) { toast('Pick a date'); return; }
    var start = date + ' ' + ($('pb-start').value || '00:00') + ':00';
    var end = date + ' ' + ($('pb-end').value || '23:59') + ':59';
    var list = $('recording-list');
    list.textContent = 'Searching…';
    state.recording = null;

    DahuaAPI.findRecordings(ch, start, end).then(function (items) {
      list.innerHTML = '';
      if (!items.length) { list.textContent = 'No recordings in this range'; return; }
      items.forEach(function (item) {
        var div = document.createElement('div');
        div.className = 'rec-item focusable';
        div.tabIndex = 0;
        var t = document.createElement('div');
        t.className = 'rec-time';
        t.textContent = (item.StartTime || '?') + ' → ' + ((item.EndTime || '').split(' ')[1] || '?');
        var d = document.createElement('div');
        d.className = 'rec-duration';
        d.textContent = [item.Duration ? item.Duration + ' s' : '', item.Flags || item.Type || ''].filter(Boolean).join('  ·  ');
        div.appendChild(t);
        div.appendChild(d);
        div.addEventListener('click', function () { playRecording(div, ch, item); });
        list.appendChild(div);
      });
      list.querySelector('.rec-item').focus();
    }).catch(function (err) {
      list.textContent = 'Search failed: ' + errorText(err);
    });
  }

  function playRecording(el, ch, item) {
    Array.prototype.forEach.call(document.querySelectorAll('.rec-item'), function (r) {
      r.classList.toggle('selected', r === el);
    });
    state.recording = { channel: ch, start: item.StartTime, end: item.EndTime };
    var player = $('playback-player');
    StreamManager.stopAll();
    player.innerHTML = '';
    var source = DahuaAPI.rtspPlaybackUrl(ch, item.StartTime, item.EndTime);
    StreamManager.preparePlayback('dvr_playback', source).then(function (name) {
      StreamManager.play(ch, player, { streamName: name });
      toast('Playing CH ' + ch + ' from ' + item.StartTime);
    }).catch(function (err) {
      player.innerHTML = '<div class="cell-offline"></div>';
      player.firstChild.textContent = errorText(err);
    });
  }

  // ---------- remote control ----------

  function onKeyDown(e) {
    var code = DESKTOP_ALIASES[e.keyCode] && !(e.keyCode === 8 && isTextField(e.target)) ? DESKTOP_ALIASES[e.keyCode] : e.keyCode;

    if (!$('snapshot-preview').classList.contains('hidden') && (code === KEY.BACK || code === KEY.ENTER)) {
      hideSnapshot();
      e.preventDefault();
      return;
    }

    var handled = state.view === 'setup' ? setupKeys(code, e.target)
      : state.view === 'live' ? liveKeys(code)
        : state.view === 'single' ? singleKeys(code)
          : state.view === 'playback' ? playbackKeys(code, e.target)
            : false;
    if (handled) e.preventDefault();
  }

  function onKeyUp(e) {
    if (state.view === 'single' && state.ptz && state.ptzMoving) {
      if ([KEY.UP, KEY.DOWN, KEY.LEFT, KEY.RIGHT, KEY.YELLOW, KEY.BLUE, 114, 115].indexOf(e.keyCode) !== -1) stopPtz();
    }
  }

  function isTextField(el) {
    return el && el.tagName === 'INPUT' && el.type !== 'button';
  }

  // Shared 5-way handling for form-style screens. Returns true if the key was consumed.
  function formKeys(code, target, root) {
    if (code === KEY.UP || code === KEY.DOWN) {
      moveFocus(root, code === KEY.UP ? -1 : 1);
      return true;
    }
    if ((code === KEY.LEFT || code === KEY.RIGHT) && target.tagName === 'SELECT') {
      cycleSelect(target, code === KEY.LEFT ? -1 : 1);
      return true;
    }
    if ((code === KEY.LEFT || code === KEY.RIGHT) && target.tagName === 'BUTTON') {
      moveFocus(root, code === KEY.LEFT ? -1 : 1);
      return true;
    }
    if (code === KEY.ENTER && target.classList && target.classList.contains('rec-item')) {
      target.click();
      return true;
    }
    return false;
  }

  function setupKeys(code, target) {
    if (code === KEY.BACK) { platformBack(); return true; }
    if (code === KEY.ENTER && isTextField(target)) { moveFocus($('view-setup'), 1); return true; }
    return formKeys(code, target, $('view-setup'));
  }

  function liveKeys(code) {
    if (state.toolbar) {
      if (code === KEY.LEFT || code === KEY.RIGHT) { moveFocus($('live-toolbar'), code === KEY.LEFT ? -1 : 1); return true; }
      if (code === KEY.ENTER) { runToolbarAction(document.activeElement.dataset.action || ''); return true; }
      if (code === KEY.RED || code === KEY.BACK || code === KEY.DOWN) { closeToolbar(); return true; }
      return true;
    }
    switch (code) {
      case KEY.LEFT: moveSelection(-1, 0); return true;
      case KEY.RIGHT: moveSelection(1, 0); return true;
      case KEY.UP: moveSelection(0, -1); return true;
      case KEY.DOWN: moveSelection(0, 1); return true;
      case KEY.ENTER: openSingle(state.selected + 1); return true;
      case KEY.RED: openToolbar(); return true;
      case KEY.GREEN: cycleGrid(); return true;
      case KEY.YELLOW: captureSnapshot(); return true;
      case KEY.BLUE: showPlayback(); return true;
      case KEY.BACK: showSetup(); return true;
    }
    return false;
  }

  function singleKeys(code) {
    if (state.ptz) {
      var dir = { 38: 'Up', 40: 'Down', 37: 'Left', 39: 'Right' }[code] ||
        (code === KEY.YELLOW ? 'ZoomTele' : code === KEY.BLUE ? 'ZoomWide' : null);
      if (dir) { startPtz(dir); return true; }
      if (code >= 49 && code <= 57) { gotoPreset(code - 48); return true; }
      if (code === KEY.ENTER) { stopPtz(); return true; }
      if (code === KEY.RED || code === KEY.BACK) { stopPtz(); setPtzVisible(false); return true; }
    }
    switch (code) {
      case KEY.LEFT: openSingle(state.single - 1); return true;
      case KEY.RIGHT: openSingle(state.single + 1); return true;
      case KEY.RED: setPtzVisible(true); return true;
      case KEY.GREEN: captureSnapshot(); return true;
      case KEY.BACK: closeSingle(); return true;
    }
    return false;
  }

  function playbackKeys(code, target) {
    if (code === KEY.BACK) {
      StreamManager.stopAll();
      StreamManager.endPlayback();
      $('playback-player').innerHTML = '';
      showLive();
      return true;
    }
    return formKeys(code, target, $('view-playback'));
  }

  // ---------- init ----------

  function startClock() {
    function tick() {
      var t = new Date().toLocaleTimeString();
      $('osd-time').textContent = t;
      $('single-osd-time').textContent = t;
    }
    tick();
    setInterval(tick, 1000);
  }

  function init() {
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('keyup', onKeyUp);
    Array.prototype.forEach.call(document.querySelectorAll('.tool-btn'), function (b) {
      b.addEventListener('click', function () { runToolbarAction(b.dataset.action); });
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-ptz]'), function (b) {
      b.addEventListener('mousedown', function () { b.dataset.ptz === 'stop' ? stopPtz() : startPtz(b.dataset.ptz); });
      b.addEventListener('mouseup', stopPtz);
      b.addEventListener('mouseleave', function () { if (state.ptzMoving === b.dataset.ptz) stopPtz(); });
    });
    $('btn-search-rec').addEventListener('click', searchRecordings);
    $('snapshot-preview').addEventListener('click', hideSnapshot);
    initSetup();
    startClock();
    renderKeyHints();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
