/**
 * The Screenshot button on the desktop (non-kiosk) dashboards.
 *
 * One click on the camera renders the page as it stands — current view, period
 * and zoom — to a PNG, downloads it, and also puts it on the clipboard so it can
 * be pasted straight into Teams or an email. The confirmation is one or two
 * words; the file name already says what was captured.
 *
 * Shared by both templates, which place a `.shot-btn` in their header; this file
 * styles it and wires it up. Kiosk screens never show it: the CSS below hides it
 * under data-mode="kiosk", and the capture library is fetched only on the first
 * click, so a TV never downloads it at all.
 *
 * Anything marked `data-no-capture` (the button itself, the zoom control, the
 * toast) is left out of the image. The stale-data banner deliberately is NOT:
 * if the figures are old, the screenshot should say so.
 *
 * Loaded as a classic script, like views.js.
 */
(function (global) {
  'use strict';

  // Pinned, and loaded on demand from the same CDN as Chart.js. html2canvas-pro,
  // not the original html2canvas: the browser reports the Sales Graph's
  // color-mix() borders as color(srgb …), which html2canvas 1.4.1 cannot parse
  // and fails the whole capture on. -pro is a maintained drop-in that can, and
  // sets the same `html2canvas` global.
  var LIB = 'https://cdn.jsdelivr.net/npm/html2canvas-pro@1.5.8/dist/html2canvas-pro.min.js';

  var CSS =
    '.shot-btn{font:inherit;font-size:calc(1.6vh * var(--scale,1));font-weight:600;' +
    'display:inline-flex;align-items:center;justify-content:center;padding:0.6vh 0.8vw;cursor:pointer;' +
    'border-radius:999px;border:1px solid rgba(0,0,0,0.2);background:transparent;color:inherit;white-space:nowrap}' +
    '.shot-btn:hover{background:rgba(0,0,0,0.06)}' +
    '.shot-btn:disabled{opacity:0.55;cursor:progress}' +
    '.shot-btn svg{width:1.4em;height:1.4em;flex:none}' +
    ':root[data-mode="kiosk"] .shot-btn{display:none}' +
    '.shot-toast{position:fixed;left:50%;bottom:3vh;transform:translateX(-50%);z-index:1001;' +
    'background:rgba(17,17,17,0.92);color:#fff;border-radius:999px;padding:1vh 1.6vw;' +
    'font-size:1.7vh;font-weight:600;opacity:0;transition:opacity 0.2s ease;pointer-events:none;max-width:90vw}' +
    '.shot-toast.show{opacity:1}' +
    '@media (prefers-reduced-motion: reduce){.shot-toast{transition:none}}';

  var loading = null;
  function loadLib() {
    if (global.html2canvas) return Promise.resolve(global.html2canvas);
    if (!loading) {
      loading = new Promise(function (resolve, reject) {
        var s = document.createElement('script');
        s.src = LIB;
        s.onload = function () { resolve(global.html2canvas); };
        s.onerror = function () { loading = null; reject(new Error('could not load the screenshot library')); };
        document.head.appendChild(s);
      });
    }
    return loading;
  }

  function pad(n) { return (n < 10 ? '0' : '') + n; }

  /** e.g. "Rep Activity - Last week - 2026-11-22 1430.png". The pressed view or
   * period button names what is on screen, so two captures of one page differ. */
  function fileName(doc, now) {
    var parts = [doc.title || 'Dashboard'];
    var pressed = doc.querySelector('#viewbar button[aria-pressed="true"]');
    if (pressed) parts.push(pressed.textContent.trim());
    parts.push(now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate())
      + ' ' + pad(now.getHours()) + pad(now.getMinutes()));
    return parts.join(' - ').replace(/[\\/:*?"<>|]+/g, '').replace(/\s+/g, ' ') + '.png';
  }

  /** The visible page as a canvas, at least 2x so it stays sharp when pasted. */
  function capture() {
    return loadLib().then(function (h2c) {
      return h2c(document.body, {
        backgroundColor: getComputedStyle(document.body).backgroundColor,
        scale: Math.max(2, global.devicePixelRatio || 1),
        width: global.innerWidth,
        height: global.innerHeight,
        windowWidth: global.innerWidth,
        windowHeight: global.innerHeight,
        logging: false,
        ignoreElements: function (el) { return el.hasAttribute && el.hasAttribute('data-no-capture'); },
      });
    });
  }

  var toastTimer = null;
  function toast(msg) {
    var t = document.querySelector('.shot-toast');
    if (!t) {
      t = document.createElement('div');
      t.className = 'shot-toast';
      t.setAttribute('role', 'status');
      t.setAttribute('data-no-capture', '');
      document.body.appendChild(t);
    }
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('show'); }, 3500);
  }

  function download(blob, name) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 10000);
  }

  /** Clipboard is a bonus: it needs a secure context and a browser with
   * ClipboardItem, so a failure here never stops the download. */
  function copy(blob) {
    if (!(global.ClipboardItem && navigator.clipboard && navigator.clipboard.write)) {
      return Promise.resolve(false);
    }
    return navigator.clipboard.write([new global.ClipboardItem({ 'image/png': blob })])
      .then(function () { return true; }, function () { return false; });
  }

  function take(btn) {
    if (btn) btn.disabled = true;
    var name = fileName(document, new Date());
    return capture()
      .then(function (canvas) {
        return new Promise(function (resolve, reject) {
          canvas.toBlob(function (b) { if (b) resolve(b); else reject(new Error('empty image')); }, 'image/png');
        });
      })
      .then(function (blob) {
        download(blob, name);
        return copy(blob).then(function (copied) {
          toast(copied ? 'Saved and copied' : 'Saved');
        });
      })
      .catch(function (e) {
        console.error('screenshot failed', e);
        toast('Screenshot failed');
      })
      .then(function () { if (btn) btn.disabled = false; });
  }

  function init() {
    var style = document.createElement('style');
    style.textContent = CSS;
    document.head.appendChild(style);
    var btns = document.querySelectorAll('.shot-btn');
    for (var i = 0; i < btns.length; i++) {
      (function (b) { b.addEventListener('click', function () { take(b); }); })(btns[i]);
    }
  }

  global.DashboardScreenshot = { fileName: fileName, capture: capture, take: take };
  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
  }
})(typeof self !== 'undefined' ? self : this);
