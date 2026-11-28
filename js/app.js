// myTcam — Main Application
// webOS DVR viewer for CP Plus / Dahua systems

(function () {
  'use strict';

  // State
  var state = {
    currentView: 'setup',
    gridLayout: '2x2',
    channelCount: 4,
    selectedCell: 0,
    singleChannel: null,
    toolbarVisible: false,
    ptzVisible: false,
    ptzActive: null
  };

  // Key codes
  var KEY = {
    LEFT: 37, UP: 38, RIGHT: 39, DOWN: 40,
    ENTER: 13, BACK: 461,
    RED: 403, GREEN: 404, YELLOW: 405, BLUE: 406,
    PLAY: 415, PAUSE: 19, FF: 417, REW: 412, STOP: 413
  };

  // Settings persistence
  function loadSettings() {
    try {
      var s = localStorage.getItem('myTcam_settings');
      return s ? JSON.parse(s) : null;
    } catch (e) { return null; }
  }

  function saveSettings(cfg) {
    try {
      localStorage.setItem('myTcam_settings', JSON.stringify(cfg));
    } catch (e) { }
  }

  // Views
  function showView(name) {
    var views = document.querySelectorAll('.view');
    for (var i = 0; i < views.length; i++) {
      views[i].classList.remove('active');
    }
    var target = document.getElementById('view-' + name);
    if (target) target.classList.add('active');
    state.currentView = name;
    updateKeyHints();
  }

  // Toast
  var toastTimer;
  function showToast(msg) {
    var el = document.getElementById('toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'toast';
      el.className = 'toast';
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.classList.add('visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('visible'); }, 3000);
  }

  // Key hints
  function updateKeyHints() {
    var existing = document.querySelector('.key-hints');
    if (existing) existing.remove();

    var hints = [];
    if (state.currentView === 'live') {
      hints = [
        { key: 'OK', label: 'Fullscreen' },
        { key: 'RED', cls: 'red', label: 'Toolbar' },
        { key: 'GREEN', cls: 'green', label: 'Grid' },
        { key: 'YELLOW', cls: 'yellow', label: 'Snapshot' },
        { key: 'BACK', label: 'Disconnect' }
      ];
    } else if (state.currentView === 'single') {
      hints = [
        { key: 'RED', cls: 'red', label: 'PTZ' },
        { key: 'GREEN', cls: 'green', label: 'Snapshot' },
        { key: 'BLUE', cls: 'blue', label: 'Stream quality' },
        { key: 'BACK', label: 'Grid view' }
      ];
    }

    if (hints.length === 0) return;

    var bar = document.createElement('div');
    bar.className = 'key-hints';
    hints.forEach(function (h) {
      var span = document.createElement('span');
      span.className = 'key-hint';
      var keyEl = document.createElement('span');
      keyEl.className = 'key' + (h.cls ? ' ' + h.cls : '');
      keyEl.textContent = h.key;
      span.appendChild(keyEl);
      span.appendChild(document.createTextNode(' ' + h.label));
      bar.appendChild(span);
    });
    document.body.appendChild(bar);
  }

  // Setup
  function initSetup() {
    var saved = loadSettings();
    if (saved) {
      document.getElementById('dvr-host').value = saved.host || '';
      document.getElementById('dvr-port').value = saved.port || '80';
      document.getElementById('dvr-user').value = saved.user || 'admin';
      document.getElementById('dvr-pass').value = saved.pass || '';
      document.getElementById('stream-mode').value = saved.streamMode || 'snapshot';
      document.getElementById('proxy-url').value = saved.proxyUrl || '';
      document.getElementById('channel-count').value = saved.channelCount || '4';
      toggleProxyField();
    }

    document.getElementById('stream-mode').addEventListener('change', toggleProxyField);
    document.getElementById('btn-test').addEventListener('click', testConnection);
    document.getElementById('btn-connect').addEventListener('click', connect);

    var firstInput = document.getElementById('dvr-host');
    if (firstInput) firstInput.focus();
  }

  function toggleProxyField() {
    var mode = document.getElementById('stream-mode').value;
    var group = document.getElementById('proxy-group');
    group.style.display = mode === 'hls' ? 'block' : 'none';
  }

  function getFormConfig() {
    return {
      host: document.getElementById('dvr-host').value.trim(),
      port: document.getElementById('dvr-port').value.trim() || '80',
      user: document.getElementById('dvr-user').value.trim() || 'admin',
      pass: document.getElementById('dvr-pass').value,
      streamMode: document.getElementById('stream-mode').value,
      proxyUrl: document.getElementById('proxy-url').value.trim(),
      channelCount: parseInt(document.getElementById('channel-count').value, 10) || 4
    };
  }

  function setStatus(msg, type) {
    var el = document.getElementById('setup-status');
    el.textContent = msg;
    el.className = 'setup-status' + (type ? ' ' + type : '');
  }

  function testConnection() {
    var cfg = getFormConfig();
    if (!cfg.host) { setStatus('Enter DVR IP address', 'error'); return; }

    setStatus('Testing connection...');
    DahuaAPI.init(cfg);
    DahuaAPI.testConnection().then(function (res) {
      var info = res.info;
      var msg = 'Connected! ' + (info.deviceType || info.type || 'DVR');
      if (info.serialNumber || info.sn) msg += ' — SN: ' + (info.serialNumber || info.sn).substring(0, 8) + '...';
      setStatus(msg, 'success');
    }).catch(function (err) {
      if (err.status === 401) {
        setStatus('Authentication failed — check username/password', 'error');
      } else if (err.status === 0) {
        setStatus('Cannot reach DVR — check IP address and network', 'error');
      } else {
        setStatus('Error: ' + (err.message || 'Unknown'), 'error');
      }
    });
  }

  function connect() {
    var cfg = getFormConfig();
    if (!cfg.host) { setStatus('Enter DVR IP address', 'error'); return; }

    saveSettings(cfg);
    DahuaAPI.init(cfg);
    StreamManager.init({ mode: cfg.streamMode, proxyUrl: cfg.proxyUrl });
    state.channelCount = cfg.channelCount;

    setStatus('Connecting...');
    DahuaAPI.testConnection().then(function () {
      setStatus('');
      showLiveView();
    }).catch(function (err) {
      if (err.status === 401) {
        setStatus('Authentication failed', 'error');
      } else {
        // Try to proceed anyway — snapshot mode may work
        showToast('Warning: could not verify connection');
        showLiveView();
      }
    });
  }

  // Live Grid View
  function showLiveView() {
    showView('live');
    buildGrid();
  }

  function buildGrid() {
    var grid = document.getElementById('camera-grid');
    grid.innerHTML = '';
    grid.className = 'camera-grid grid-' + state.gridLayout;

    var cols = state.gridLayout === '2x2' ? 2 : state.gridLayout === '3x3' ? 3 : 4;
    var total = cols * cols;
    var showing = Math.min(total, state.channelCount);

    for (var i = 0; i < total; i++) {
      var cell = document.createElement('div');
      cell.className = 'camera-cell';
      cell.dataset.index = i;
      cell.tabIndex = 0;

      if (i < showing) {
        var ch = i + 1;
        var label = document.createElement('div');
        label.className = 'cell-label';
        label.textContent = 'CH ' + ch;
        cell.appendChild(label);

        StreamManager.createStreamElement(ch, cell);
      } else {
        var offline = document.createElement('div');
        offline.className = 'cell-offline';
        offline.textContent = 'No channel';
        cell.appendChild(offline);
      }

      cell.addEventListener('click', (function (idx) {
        return function () { openSingleView(idx + 1); };
      })(i));

      grid.appendChild(cell);
    }

    state.selectedCell = 0;
    highlightCell(0);
    startOsdClock();
  }

  function highlightCell(index) {
    var cells = document.querySelectorAll('.camera-cell');
    for (var i = 0; i < cells.length; i++) {
      cells[i].classList.toggle('selected', i === index);
    }
    state.selectedCell = index;
    var osd = document.getElementById('osd-info');
    osd.textContent = 'CH ' + (index + 1) + ' — ' + state.gridLayout + ' grid';
  }

  function changeGrid(layout) {
    StreamManager.stopAll();
    state.gridLayout = layout;
    buildGrid();
    showToast(layout + ' grid');
  }

  function cycleGrid() {
    var next = { '2x2': '3x3', '3x3': '4x4', '4x4': '2x2' };
    changeGrid(next[state.gridLayout] || '2x2');
  }

  // Single Camera View
  function openSingleView(channel) {
    if (channel > state.channelCount) return;
    StreamManager.stopAll();
    state.singleChannel = channel;
    showView('single');

    var container = document.getElementById('single-container');
    container.innerHTML = '';
    StreamManager.upgradeToMainStream(channel, container);

    var osd = document.getElementById('single-osd-ch');
    osd.textContent = 'CH ' + channel + ' — Main stream';
  }

  function closeSingleView() {
    StreamManager.stopAll();
    state.singleChannel = null;
    state.ptzVisible = false;
    showView('live');
    buildGrid();
  }

  // PTZ
  function togglePTZ() {
    var overlay = document.getElementById('ptz-overlay');
    state.ptzVisible = !state.ptzVisible;
    overlay.classList.toggle('hidden', !state.ptzVisible);
    if (state.ptzVisible) {
      showToast('PTZ controls — use D-pad');
    }
  }

  function handlePTZ(direction) {
    if (!state.singleChannel) return;
    var ch = state.singleChannel;

    if (direction === 'stop') {
      if (state.ptzActive) {
        DahuaAPI.ptzStop(ch, state.ptzActive);
        state.ptzActive = null;
      }
      return;
    }

    if (state.ptzActive) {
      DahuaAPI.ptzStop(ch, state.ptzActive);
    }
    DahuaAPI.ptzStart(ch, direction);
    state.ptzActive = direction;

    // Auto-stop after 2 seconds
    setTimeout(function () {
      if (state.ptzActive === direction) {
        DahuaAPI.ptzStop(ch, direction);
        state.ptzActive = null;
      }
    }, 2000);
  }

  // Snapshot capture
  function captureSnapshot() {
    var ch = state.singleChannel || (state.selectedCell + 1);
    showToast('Capturing snapshot CH ' + ch + '...');
    DahuaAPI.getSnapshot(ch).then(function (res) {
      var url = URL.createObjectURL(res.data);
      var a = document.createElement('a');
      a.href = url;
      a.download = 'snapshot_ch' + ch + '_' + new Date().toISOString().replace(/[:.]/g, '-') + '.jpg';
      a.click();
      setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
      showToast('Snapshot saved');
    }).catch(function () {
      showToast('Snapshot failed');
    });
  }

  // Playback
  function showPlaybackView() {
    showView('playback');
    var select = document.getElementById('pb-channel');
    select.innerHTML = '';
    for (var i = 1; i <= state.channelCount; i++) {
      var opt = document.createElement('option');
      opt.value = i;
      opt.textContent = 'CH ' + i;
      select.appendChild(opt);
    }
    var today = new Date().toISOString().split('T')[0];
    document.getElementById('pb-date').value = today;

    document.getElementById('btn-search-rec').onclick = searchRecordings;
    document.getElementById('btn-play-rec').onclick = playSelectedRecording;
  }

  function searchRecordings() {
    var ch = parseInt(document.getElementById('pb-channel').value, 10);
    var date = document.getElementById('pb-date').value;
    var start = document.getElementById('pb-start').value;
    var end = document.getElementById('pb-end').value;
    if (!date) { showToast('Select a date'); return; }

    var startTime = date + ' ' + (start || '00:00') + ':00';
    var endTime = date + ' ' + (end || '23:59') + ':59';

    showToast('Searching recordings...');
    DahuaAPI.findRecordings(ch, startTime, endTime).then(function (items) {
      var list = document.getElementById('recording-list');
      list.innerHTML = '';
      if (items.length === 0) {
        list.textContent = 'No recordings found';
        return;
      }
      showToast(items.length + ' recordings found');
      items.forEach(function (item, idx) {
        var div = document.createElement('div');
        div.className = 'rec-item focusable';
        div.tabIndex = 0;
        div.dataset.index = idx;
        div.dataset.start = item.StartTime || '';
        div.dataset.end = item.EndTime || '';
        div.dataset.channel = ch;
        div.innerHTML = '<div class="rec-time">' + (item.StartTime || '?') + '</div>' +
          '<div class="rec-duration">' + (item.Duration || '') + 's — ' + (item.Type || '') + '</div>';
        div.addEventListener('click', function () { selectRecording(div); });
        list.appendChild(div);
      });
    }).catch(function (err) {
      showToast('Search failed: ' + (err.message || 'error'));
    });
  }

  var selectedRecording = null;
  function selectRecording(el) {
    var items = document.querySelectorAll('.rec-item');
    for (var i = 0; i < items.length; i++) items[i].classList.remove('selected');
    el.classList.add('selected');
    selectedRecording = {
      channel: parseInt(el.dataset.channel, 10),
      start: el.dataset.start,
      end: el.dataset.end
    };
  }

  function playSelectedRecording() {
    if (!selectedRecording) { showToast('Select a recording first'); return; }
    var r = selectedRecording;

    if (StreamManager.getMode() === 'hls' || StreamManager.getMode() === 'mjpeg') {
      // For HLS/MJPEG: show RTSP playback URL for user to configure in proxy
      var rtsp = DahuaAPI.rtspPlaybackUrl(r.channel, r.start, r.end);
      showToast('Playback RTSP: ' + rtsp);
    } else {
      showToast('Playback requires HLS proxy — set stream mode to HLS');
    }
  }

  // OSD clock
  var osdClockTimer;
  function startOsdClock() {
    clearInterval(osdClockTimer);
    osdClockTimer = setInterval(function () {
      var now = new Date();
      var timeStr = now.toLocaleTimeString();
      var el = document.getElementById('osd-time') || document.getElementById('single-osd-time');
      if (el) el.textContent = timeStr;
    }, 1000);
  }

  // Keyboard / Remote Control
  function handleKeyDown(e) {
    var code = e.keyCode;

    // Setup view: let inputs handle keys normally
    if (state.currentView === 'setup') {
      if (code === KEY.BACK) {
        // webOS.platformBack() if available
        if (typeof webOS !== 'undefined' && webOS.platformBack) webOS.platformBack();
      }
      return;
    }

    e.preventDefault();

    if (state.currentView === 'live') {
      handleLiveKeys(code);
    } else if (state.currentView === 'single') {
      handleSingleKeys(code);
    } else if (state.currentView === 'playback') {
      handlePlaybackKeys(code);
    }
  }

  function handleLiveKeys(code) {
    var cols = state.gridLayout === '2x2' ? 2 : state.gridLayout === '3x3' ? 3 : 4;
    var total = cols * cols;

    if (state.toolbarVisible) {
      // Toolbar navigation
      if (code === KEY.RED || code === KEY.BACK) {
        toggleToolbar();
        return;
      }
      return; // Let toolbar buttons handle their own focus
    }

    switch (code) {
      case KEY.LEFT:
        highlightCell(Math.max(0, state.selectedCell - 1));
        break;
      case KEY.RIGHT:
        highlightCell(Math.min(total - 1, state.selectedCell + 1));
        break;
      case KEY.UP:
        highlightCell(Math.max(0, state.selectedCell - cols));
        break;
      case KEY.DOWN:
        highlightCell(Math.min(total - 1, state.selectedCell + cols));
        break;
      case KEY.ENTER:
        openSingleView(state.selectedCell + 1);
        break;
      case KEY.RED:
        toggleToolbar();
        break;
      case KEY.GREEN:
        cycleGrid();
        break;
      case KEY.YELLOW:
        captureSnapshot();
        break;
      case KEY.BLUE:
        showPlaybackView();
        break;
      case KEY.BACK:
        StreamManager.stopAll();
        showView('setup');
        break;
    }
  }

  function handleSingleKeys(code) {
    if (state.ptzVisible) {
      switch (code) {
        case KEY.UP: handlePTZ('Up'); return;
        case KEY.DOWN: handlePTZ('Down'); return;
        case KEY.LEFT: handlePTZ('Left'); return;
        case KEY.RIGHT: handlePTZ('Right'); return;
        case KEY.ENTER: handlePTZ('stop'); return;
      }
    }

    switch (code) {
      case KEY.LEFT:
        if (state.singleChannel > 1) openSingleView(state.singleChannel - 1);
        break;
      case KEY.RIGHT:
        if (state.singleChannel < state.channelCount) openSingleView(state.singleChannel + 1);
        break;
      case KEY.RED:
        togglePTZ();
        break;
      case KEY.GREEN:
        captureSnapshot();
        break;
      case KEY.YELLOW:
        // Zoom in (PTZ)
        handlePTZ('ZoomTele');
        break;
      case KEY.BLUE:
        // Zoom out
        handlePTZ('ZoomWide');
        break;
      case KEY.BACK:
        closeSingleView();
        break;
    }
  }

  function handlePlaybackKeys(code) {
    switch (code) {
      case KEY.BACK:
        StreamManager.stopAll();
        showLiveView();
        break;
    }
  }

  function toggleToolbar() {
    state.toolbarVisible = !state.toolbarVisible;
    var toolbar = document.getElementById('live-toolbar');
    toolbar.classList.toggle('hidden', !state.toolbarVisible);
    if (state.toolbarVisible) {
      toolbar.querySelector('.tool-btn').focus();
    }
  }

  // Toolbar actions
  function initToolbar() {
    document.querySelectorAll('.tool-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var action = this.dataset.action;
        switch (action) {
          case 'grid-2x2': changeGrid('2x2'); break;
          case 'grid-3x3': changeGrid('3x3'); break;
          case 'grid-4x4': changeGrid('4x4'); break;
          case 'snapshot': captureSnapshot(); break;
          case 'playback': showPlaybackView(); break;
          case 'settings':
            StreamManager.stopAll();
            showView('setup');
            break;
        }
        toggleToolbar();
      });
    });
  }

  // PTZ button handlers
  function initPTZ() {
    document.querySelectorAll('[data-ptz]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        handlePTZ(this.dataset.ptz);
      });
    });
  }

  // Init
  function init() {
    document.addEventListener('keydown', handleKeyDown);
    initSetup();
    initToolbar();
    initPTZ();
    startOsdClock();

    // Auto-connect if settings exist
    var saved = loadSettings();
    if (saved && saved.host) {
      setStatus('Press Connect to continue, or update settings');
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
