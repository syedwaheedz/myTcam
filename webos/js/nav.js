/* Remote-control spatial navigation for the 5-way keys + Magic Remote pointer. */
(function (global) {
  'use strict';

  var KEY = {
    LEFT: 37, UP: 38, RIGHT: 39, DOWN: 40, ENTER: 13, BACK: 461, ESC: 27, BACKSPACE: 8,
    RED: 403, GREEN: 404, YELLOW: 405, BLUE: 406, CH_UP: 33, CH_DOWN: 34,
    PLAY: 415, PAUSE: 19, STOP: 413
  };

  var current = null;
  var scopeFn = function () { return document.body; };

  function focusables() {
    var scope = scopeFn();
    // The active screen, plus always-present navigation (the side rail / bottom tabs).
    var list = Array.prototype.slice.call(scope.querySelectorAll('[data-focus]'))
      .concat(Array.prototype.slice.call(document.querySelectorAll('[data-global] [data-focus]')));
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      if (el.disabled || el.offsetParent === null) continue;
      var r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      out.push(el);
    }
    return out;
  }

  function setFocus(el) {
    if (!el) return;
    if (current && current !== el) current.classList.remove('focused');
    current = el;
    el.classList.add('focused');
    // Do NOT natively focus inputs on navigation — that pops the on-screen
    // keyboard every time focus moves. Just highlight; the keyboard opens only
    // when the user presses OK on the field (see the ENTER handler below).
    if (document.activeElement && document.activeElement !== document.body &&
        document.activeElement !== el && document.activeElement.blur) {
      document.activeElement.blur();
    }
    if (el.scrollIntoView && el.closest('.scrollable, .scroll')) el.scrollIntoView({ block: 'nearest' });
  }

  function editField(el) {
    // Open the on-screen keyboard / picker for this field.
    if (el && el.focus) { try { el.focus(); } catch (e) { /* ignore */ } }
  }

  function first(preferred) {
    var list = focusables();
    if (preferred) {
      var p = typeof preferred === 'string' ? scopeFn().querySelector(preferred) : preferred;
      if (p && list.indexOf(p) >= 0) return setFocus(p);
    }
    if (list.length) setFocus(list[0]);
  }

  function move(dir) {
    var list = focusables();
    if (!list.length) return false;
    if (!current || list.indexOf(current) < 0) { setFocus(list[0]); return true; }
    var a = current.getBoundingClientRect();
    var ax = a.left + a.width / 2, ay = a.top + a.height / 2;
    var best = null, bestScore = Infinity;
    list.forEach(function (el) {
      if (el === current) return;
      var b = el.getBoundingClientRect();
      var bx = b.left + b.width / 2, by = b.top + b.height / 2;
      var primary, secondary;
      if (dir === 'left') { primary = ax - bx; secondary = Math.abs(ay - by); }
      if (dir === 'right') { primary = bx - ax; secondary = Math.abs(ay - by); }
      if (dir === 'up') { primary = ay - by; secondary = Math.abs(ax - bx); }
      if (dir === 'down') { primary = by - ay; secondary = Math.abs(ax - bx); }
      // must be clearly in that direction (more along the axis than across it, roughly)
      if (primary < 8) return;
      if (primary <= 0) return;
      // prefer elements that overlap on the cross axis
      var overlap = (dir === 'left' || dir === 'right')
        ? Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
        : Math.min(a.right, b.right) - Math.max(a.left, b.left);
      // anything directly in line (overlapping on the cross axis) beats anything diagonal
      var score = overlap > 0 ? primary + secondary * 0.5 : 100000 + primary + secondary * 3;
      if (score < bestScore) { bestScore = score; best = el; }
    });
    if (best) { setFocus(best); return true; }
    return false;
  }

  var handlers = { key: null };

  document.addEventListener('keydown', function (e) {
    var code = e.keyCode;
    var tag = current && current.tagName;
    var inText = tag === 'INPUT' && current.type !== 'checkbox';
    if (handlers.key && handlers.key(e, code) === true) { e.preventDefault(); return; }

    if (code === KEY.BACK || code === KEY.ESC || (code === KEY.BACKSPACE && !inText)) {
      e.preventDefault();
      // If a field is being edited (keyboard open), Back just closes it.
      if (document.activeElement && (document.activeElement.tagName === 'INPUT' || document.activeElement.tagName === 'SELECT')) {
        document.activeElement.blur();
        return;
      }
      if (handlers.back) handlers.back();
      return;
    }
    var dir = { 37: 'left', 38: 'up', 39: 'right', 40: 'down' }[code];
    // A focused scroll panel (e.g. the trace log) scrolls with up/down.
    if (dir && current && current.hasAttribute('data-scroll')) {
      if (dir === 'up' || dir === 'down') {
        var before = current.scrollTop;
        current.scrollTop += (dir === 'down' ? 1 : -1) * current.clientHeight * 0.8;
        if (current.scrollTop !== before) { e.preventDefault(); return; }
        // at an edge: fall through to move focus out of the panel
      }
    }
    if (dir) {
      if (inText && (dir === 'left' || dir === 'right')) {
        var pos = current.selectionStart, len = current.value.length;
        if (current.type === 'number' || pos === null) pos = dir === 'left' ? 0 : len;
        if ((dir === 'left' && pos > 0) || (dir === 'right' && pos < len)) return; // move caret
      }
      if (tag === 'SELECT' && (dir === 'left' || dir === 'right')) {
        var s = current;
        var ni = s.selectedIndex + (dir === 'left' ? -1 : 1);
        if (ni >= 0 && ni < s.options.length) { s.selectedIndex = ni; s.dispatchEvent(new Event('change')); }
        e.preventDefault();
        return;
      }
      e.preventDefault();
      move(dir);
      return;
    }
    if (code === KEY.ENTER && current) {
      if (tag === 'INPUT' || tag === 'SELECT') {
        // Open the on-screen keyboard / picker only on OK, not on navigation.
        if (document.activeElement !== current) { e.preventDefault(); editField(current); }
        return;
      }
      e.preventDefault();
      current.click();
    }
  }, true);

  // Magic Remote / mouse: hovering moves focus
  document.addEventListener('mouseover', function (e) {
    var el = e.target.closest && e.target.closest('[data-focus]');
    if (el && el !== current && scopeFn().contains(el)) setFocus(el);
  });

  global.Nav = {
    KEY: KEY,
    setScope: function (fn) { scopeFn = fn; },
    focus: setFocus,
    first: first,
    move: move,
    current: function () { return current; },
    onKey: function (fn) { handlers.key = fn; },
    onBack: function (fn) { handlers.back = fn; }
  };
})(window);
