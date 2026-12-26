/**
 * Tinta - Satellite Floating Studio Panel Controller (studio.html?pane=...)
 * Syncs live with main Tinta panel via Adobe CEP CSXSEvents:
 *  - 'com.artofufuk.tinta.cmd'   (satellite -> main: patch state / trigger preset / export .acv)
 *  - 'com.artofufuk.tinta.state' (main -> satellites: live telemetry, TIL, diagnostics, counts)
 */
(function () {
  'use strict';

  var csInterface = new CSInterface();
  var params = new URLSearchParams(window.location.search);
  var paneName = params.get('pane') || 'wheels';
  var lastResetSeq = 0;

  // Activate requested pane
  var panes = document.querySelectorAll('.studio-pane');
  for (var i = 0; i < panes.length; i++) {
    panes[i].classList.toggle('active', panes[i].getAttribute('data-pane') === paneName);
  }

  function syncTheme() {
    if (!csInterface.isCEP) return;
    var env = csInterface.getHostEnvironment();
    if (!env || !env.appSkinInfo || !env.appSkinInfo.panelBackgroundColor) return;
    var c = env.appSkinInfo.panelBackgroundColor.color;
    var lum = c.red * 0.299 + c.green * 0.587 + c.blue * 0.114;
    var theme = lum < 68 ? 'darkest' : lum < 128 ? 'medium-dark' : lum < 210 ? 'medium-light' : 'lightest';
    document.documentElement.setAttribute('data-ai-theme', theme);
  }
  syncTheme();
  csInterface.addEventListener(CSInterface.THEME_COLOR_CHANGED_EVENT, syncTheme);

  // Wire native Illustrator collapsible disclosure sections (▾)
  var secHeads = document.querySelectorAll('.drawer-sec-head[role="button"]');
  for (var sh = 0; sh < secHeads.length; sh++) {
    (function (head) {
      head.addEventListener('click', function (e) {
        if (e.target.closest('button')) return;
        head.parentElement.classList.toggle('is-collapsed');
      });
    })(secHeads[sh]);
  }

  function sendCmd(type, payload) {
    var ev = new CSEvent('com.artofufuk.tinta.cmd', 'APPLICATION');
    ev.data = JSON.stringify({ type: type, payload: payload });
    csInterface.dispatchEvent(ev);
  }

  // ---------------------------------------------------------------------------
  // 1. 3-Way Interactive Color Wheels (Lift / Gamma / Gain)
  // ---------------------------------------------------------------------------
  var wheelState = { liftX: 0, liftY: 0, gammaX: 0, gammaY: 0, gainX: 0, gainY: 0 };

  function updatePuck(name, nx, ny) {
    var puck = document.getElementById('puck-' + name);
    if (!puck) return;
    puck.style.left = (50 + nx * 42) + '%';
    puck.style.top = (50 + ny * 42) + '%';
  }

  var wheelPads = document.querySelectorAll('.wheel-pad');
  for (var w = 0; w < wheelPads.length; w++) {
    (function (pad) {
      var name = pad.getAttribute('data-wheel');
      var dragging = false;

      function applyFromEvent(e) {
        var r = pad.getBoundingClientRect();
        var cx = r.left + r.width / 2;
        var cy = r.top + r.height / 2;
        var nx = (e.clientX - cx) / (r.width / 2);
        var ny = (e.clientY - cy) / (r.height / 2);
        var dist = Math.hypot(nx, ny);
        if (dist > 1) { nx /= dist; ny /= dist; }
        wheelState[name + 'X'] = Math.round(nx * 100) / 100;
        wheelState[name + 'Y'] = Math.round(ny * 100) / 100;
        updatePuck(name, wheelState[name + 'X'], wheelState[name + 'Y']);
        sendCmd('patch', { wheels: wheelState });
      }

      pad.addEventListener('mousedown', function (e) { dragging = true; applyFromEvent(e); });
      window.addEventListener('mousemove', function (e) { if (dragging) applyFromEvent(e); });
      window.addEventListener('mouseup', function () { dragging = false; });
      pad.addEventListener('dblclick', function () {
        wheelState[name + 'X'] = 0;
        wheelState[name + 'Y'] = 0;
        updatePuck(name, 0, 0);
        sendCmd('patch', { wheels: wheelState });
      });
    })(wheelPads[w]);
  }

  var btnResetWheels = document.getElementById('btn-reset-wheels');
  if (btnResetWheels) {
    btnResetWheels.addEventListener('click', function () {
      wheelState = { liftX: 0, liftY: 0, gammaX: 0, gammaY: 0, gainX: 0, gainY: 0 };
      updatePuck('lift', 0, 0); updatePuck('gamma', 0, 0); updatePuck('gain', 0, 0);
      sendCmd('patch', { wheels: wheelState });
    });
  }

  // Levels & B&W
  var levelsState = { blackIn: 0, gamma: 1.0, whiteIn: 0, shadows: 0, highlights: 0 };
  function bindRange(id, valId, fmt, onVal) {
    var el = document.getElementById(id);
    var vEl = document.getElementById(valId);
    if (!el) return;
    el.addEventListener('input', function () {
      var n = parseInt(el.value, 10) || 0;
      if (vEl) vEl.textContent = fmt(n);
      onVal(n);
    });
  }

  bindRange('sld-black', 'val-black', String, function (n) { levelsState.blackIn = n; sendCmd('patch', { levels: levelsState }); });
  bindRange('sld-gamma', 'val-gamma', function (n) { return (n / 100).toFixed(1); }, function (n) { levelsState.gamma = n / 100; sendCmd('patch', { levels: levelsState }); });
  bindRange('sld-white', 'val-white', String, function (n) { levelsState.whiteIn = n; sendCmd('patch', { levels: levelsState }); });
  bindRange('sld-shadows', 'val-shadows', function (n) { return n > 0 ? '+' + n : String(n); }, function (n) { levelsState.shadows = n; sendCmd('patch', { levels: levelsState }); });
  bindRange('sld-highlights', 'val-highlights', function (n) { return n > 0 ? '+' + n : String(n); }, function (n) { levelsState.highlights = n; sendCmd('patch', { levels: levelsState }); });
  bindRange('sld-hue', 'val-hue', function (n) { return (n > 0 ? '+' + n : String(n)) + '°'; }, function (n) { sendCmd('patch', { hueShift: n }); });

  var chkBw = document.getElementById('chk-bw');
  if (chkBw) chkBw.addEventListener('change', function () { sendCmd('patch', { bw: { enabled: chkBw.checked } }); });

  var btnResetLevels = document.getElementById('btn-reset-levels');
  if (btnResetLevels) {
    btnResetLevels.addEventListener('click', function () {
      levelsState = { blackIn: 0, gamma: 1.0, whiteIn: 0, shadows: 0, highlights: 0 };
      ['sld-black', 'sld-white', 'sld-shadows', 'sld-highlights'].forEach(function (id) { document.getElementById(id).value = 0; });
      ['val-black', 'val-white', 'val-shadows', 'val-highlights'].forEach(function (id) { document.getElementById(id).textContent = '0'; });
      document.getElementById('sld-gamma').value = 100; document.getElementById('val-gamma').textContent = '1.0';
      var sHue = document.getElementById('sld-hue'); if (sHue) { sHue.value = 0; document.getElementById('val-hue').textContent = '0°'; }
      if (chkBw) chkBw.checked = false;
      sendCmd('patch', { levels: levelsState, bw: { enabled: false }, hueShift: 0 });
    });
  }

  // ---------------------------------------------------------------------------
  // 2. Grain Loupe Preview + Analog Film Grain / Halation / Photo Fine-Tune
  // ---------------------------------------------------------------------------
  var grainState = { amount: 0, size: 1, mono: true, vignette: 0, halation: 0 };
  var tuneState = { luminosityOnly: false, temp: 0, tint: 0, vibrance: 0, saturation: 0 };

  function renderGrainLoupe() {
    var c = document.getElementById('grain-loupe');
    if (!c) return;
    var ctx = c.getContext('2d');
    var img = ctx.createImageData(64, 64);
    var d = img.data;
    var amt = (grainState.amount / 100) * 60;
    var sz = grainState.size || 1;
    var hal = (grainState.halation / 100) * 50;

    for (var y = 0; y < 64; y++) {
      for (var x = 0; x < 64; x++) {
        var idx = (y * 64 + x) * 4;
        var base = 40 + (x / 63) * 180;
        var gx = (x / sz) | 0, gy = (y / sz) | 0;
        var seed = (gx * 374761393 + gy * 668265263) ^ 0x5bf03635;
        seed = Math.imul(seed ^ (seed >>> 13), 1274126177);
        var n1 = ((seed ^ (seed >>> 16)) >>> 0) / 2147483648 - 1;
        var r = base + n1 * amt, g = base + n1 * amt, b = base + n1 * amt;
        if (!grainState.mono) {
          var s2 = Math.imul(seed ^ 0x27d4eb2d, 1597334677);
          var n2 = ((s2 ^ (s2 >>> 15)) >>> 0) / 2147483648 - 1;
          var s3 = Math.imul(s2 ^ 0x165667b1, 2246822519);
          var n3 = ((s3 ^ (s3 >>> 16)) >>> 0) / 2147483648 - 1;
          g = base + n2 * amt; b = base + n3 * amt;
        }
        if (hal > 0 && base > 170) {
          var hs = (base - 170) / 50;
          r += hs * hal; g += hs * hal * 0.25; b -= hs * hal * 0.3;
        }
        d[idx] = Math.max(0, Math.min(255, r));
        d[idx + 1] = Math.max(0, Math.min(255, g));
        d[idx + 2] = Math.max(0, Math.min(255, b));
        d[idx + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
  }
  renderGrainLoupe();

  bindRange('sld-grain-amt', 'val-grain-amt', String, function (n) { grainState.amount = n; renderGrainLoupe(); sendCmd('patch', { grain: grainState }); });
  bindRange('sld-grain-size', 'val-grain-size', function (n) { return n + 'px'; }, function (n) { grainState.size = n; renderGrainLoupe(); sendCmd('patch', { grain: grainState }); });
  bindRange('sld-halation', 'val-halation', String, function (n) { grainState.halation = n; renderGrainLoupe(); sendCmd('patch', { grain: grainState }); });
  bindRange('sld-vignette', 'val-vignette', function (n) { return n > 0 ? '+' + n : String(n); }, function (n) { grainState.vignette = n; sendCmd('patch', { grain: grainState }); });

  var chkGrainMono = document.getElementById('chk-grain-mono');
  if (chkGrainMono) chkGrainMono.addEventListener('change', function () { grainState.mono = chkGrainMono.checked; renderGrainLoupe(); sendCmd('patch', { grain: grainState }); });

  var btnResetGrain = document.getElementById('btn-reset-grain');
  if (btnResetGrain) {
    btnResetGrain.addEventListener('click', function () {
      grainState = { amount: 0, size: 1, mono: true, vignette: 0, halation: 0 };
      ['sld-grain-amt', 'sld-halation', 'sld-vignette'].forEach(function (id) { document.getElementById(id).value = 0; });
      ['val-grain-amt', 'val-halation', 'val-vignette'].forEach(function (id) { document.getElementById(id).textContent = '0'; });
      document.getElementById('sld-grain-size').value = 1; document.getElementById('val-grain-size').textContent = '1px';
      if (chkGrainMono) chkGrainMono.checked = true;
      renderGrainLoupe();
      sendCmd('patch', { grain: grainState });
    });
  }

  var chkLum = document.getElementById('chk-lum-only');
  if (chkLum) chkLum.addEventListener('change', function () { tuneState.luminosityOnly = chkLum.checked; sendCmd('patch', { fineTune: tuneState }); });
  bindRange('sld-temp', 'val-temp', function (n) { return n > 0 ? '+' + n : String(n); }, function (n) { tuneState.temp = n; sendCmd('patch', { fineTune: tuneState }); });
  bindRange('sld-tint', 'val-tint', function (n) { return n > 0 ? '+' + n : String(n); }, function (n) { tuneState.tint = n; sendCmd('patch', { fineTune: tuneState }); });
  bindRange('sld-vibrance', 'val-vibrance', function (n) { return n > 0 ? '+' + n : String(n); }, function (n) { tuneState.vibrance = n; sendCmd('patch', { fineTune: tuneState }); });
  bindRange('sld-saturation', 'val-saturation', function (n) { return n > 0 ? '+' + n : String(n); }, function (n) { tuneState.saturation = n; sendCmd('patch', { fineTune: tuneState }); });

  var btnResetTune = document.getElementById('btn-reset-tune');
  if (btnResetTune) {
    btnResetTune.addEventListener('click', function () {
      tuneState = { luminosityOnly: false, temp: 0, tint: 0, vibrance: 0, saturation: 0 };
      ['sld-temp', 'sld-tint', 'sld-vibrance', 'sld-saturation'].forEach(function (id) { document.getElementById(id).value = 0; });
      ['val-temp', 'val-tint', 'val-vibrance', 'val-saturation'].forEach(function (id) { document.getElementById(id).textContent = '0'; });
      if (chkLum) chkLum.checked = false;
      sendCmd('patch', { fineTune: tuneState });
    });
  }

  // ---------------------------------------------------------------------------
  // 3. Prepress & Pantone
  // ---------------------------------------------------------------------------
  var prepressState = { profile: 'fogra39', autoClampTil: true, softProofCmyk: false, spotMode: 'tint', protectPureK: true, protectWhite: true };
  function bindPrepress(id, key, isCheck) {
    var el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('change', function () {
      prepressState[key] = isCheck ? el.checked : el.value;
      sendCmd('patch', { prepress: prepressState });
    });
  }
  bindPrepress('print-profile', 'profile', false);
  bindPrepress('chk-auto-til', 'autoClampTil', true);
  bindPrepress('chk-soft-proof', 'softProofCmyk', true);
  bindPrepress('spot-mode', 'spotMode', false);
  bindPrepress('chk-protect-k', 'protectPureK', true);
  bindPrepress('chk-protect-w', 'protectWhite', true);

  // ---------------------------------------------------------------------------
  // 5. Visual Film Looks & Export
  // ---------------------------------------------------------------------------
  var LOOK_SWATCHES = {
    linear: 'linear-gradient(90deg, #222, #888, #eee)',
    portra400: 'linear-gradient(90deg, #3a3632, #d4a373, #f7e9d7)',
    cinestill: 'linear-gradient(90deg, #163b47, #2b7a78, #f2a65a)',
    risograph: 'linear-gradient(90deg, #1d3557, #e63970, #f4d35e)',
    sCurve: 'linear-gradient(90deg, #0c0c0c, #777, #ffffff)',
    matteFilm: 'linear-gradient(90deg, #343438, #8c8c90, #dedede)',
    warmPrint: 'linear-gradient(90deg, #3b281c, #c97a40, #f8e4c8)',
    coolShadows: 'linear-gradient(90deg, #162436, #4b79a1, #dce7f2)'
  };

  var looksGrid = document.getElementById('looks-grid');
  if (looksGrid && window.TintaMath) {
    Object.keys(LOOK_SWATCHES).forEach(function (key) {
      var p = TintaMath.PRESETS[key];
      if (!p) return;
      var card = document.createElement('button');
      card.type = 'button';
      card.className = 'look-card';
      card.innerHTML = '<div class="look-strip" style="background:' + LOOK_SWATCHES[key] + '"></div><span>' + p.name + '</span>';
      card.addEventListener('click', function () {
        var all = looksGrid.querySelectorAll('.look-card');
        for (var k = 0; k < all.length; k++) all[k].classList.remove('active');
        card.classList.add('active');
        sendCmd('preset', key);
      });
      looksGrid.appendChild(card);
    });
  }

  var btnAcv = document.getElementById('btn-save-acv');
  if (btnAcv) btnAcv.addEventListener('click', function () { sendCmd('exportAcv', true); });
  var btnLang = document.getElementById('btn-lang');
  if (btnLang) btnLang.addEventListener('click', function () { sendCmd('toggleLang', true); });
  ['chk-preview', 'chk-histogram', 'chk-overlay'].forEach(function (id) {
    var el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('change', function () {
      var map = { 'chk-preview': 'livePreview', 'chk-histogram': 'showHistogram', 'chk-overlay': 'showAllChannels' };
      var patch = {};
      patch[map[id]] = el.checked;
      sendCmd('patch', patch);
    });
  });

  // ---------------------------------------------------------------------------
  // Listen to live state telemetry broadcasts from main Tinta panel
  // ---------------------------------------------------------------------------
  csInterface.addEventListener('com.artofufuk.tinta.state', function (ev) {
    try {
      var st = typeof ev.data === 'string' ? JSON.parse(ev.data) : ev.data;
      if (!st) return;

      // Update Prepress TIL meter & Spot count
      var tilReadout = document.getElementById('til-readout');
      var tilFill = document.getElementById('til-bar-fill');
      var tilLim = document.getElementById('til-bar-limit');
      if (tilReadout && tilFill && tilLim && st.tilLimit) {
        tilFill.style.width = Math.min(100, (st.maxInk / 400) * 100) + '%';
        tilLim.style.left = Math.min(100, (st.tilLimit / 400) * 100) + '%';
        tilReadout.textContent = Math.round(st.maxInk) + '% / ' + st.tilLimit + '%';
        var over = st.tilLimit < 400 && st.maxInk > st.tilLimit + 0.5;
        tilFill.classList.toggle('over', over);
        tilReadout.classList.toggle('over', over);
      }
      var spotEl = document.getElementById('count-spot');
      if (spotEl && st.spotCount !== undefined) spotEl.textContent = st.spotCount;

      // Update Preflight Warnings list
      var wList = document.getElementById('warnings-list');
      var pfBadge = document.getElementById('preflight-badge');
      if (wList && Array.isArray(st.diagnostics)) {
        var errs = 0, wrns = 0;
        wList.innerHTML = '';
        if (st.diagnostics.length === 0) {
          wList.innerHTML = '<div class="warn-empty">All preflight checks passed</div>';
        } else {
          st.diagnostics.forEach(function (d) {
            if (d.sev === 'error') errs++; else if (d.sev === 'warn') wrns++;
            var row = document.createElement('div');
            row.className = 'warn-item sev-' + d.sev;
            row.innerHTML = '<span class="warn-code">' + d.code + '</span><div class="warn-body"><div class="warn-title">' + d.title + '</div><div class="warn-detail">' + d.detail + '</div></div>';
            wList.appendChild(row);
          });
        }
        if (pfBadge) pfBadge.textContent = (errs + wrns === 0) ? 'OK' : (errs ? errs + 'E ' : '') + (wrns ? wrns + 'W' : '');
      }

      if (btnLang && st.lang) btnLang.textContent = st.lang.toUpperCase();

      // Sync UI reset across all satellite windows when user clicks Reset All / Cancel / OK in main panel
      if (st.resetSeq && st.resetSeq !== lastResetSeq) {
        lastResetSeq = st.resetSeq;
        if (btnResetWheels) {
          wheelState = { liftX: 0, liftY: 0, gammaX: 0, gammaY: 0, gainX: 0, gainY: 0 };
          updatePuck('lift', 0, 0); updatePuck('gamma', 0, 0); updatePuck('gain', 0, 0);
        }
        if (btnResetLevels) {
          levelsState = { blackIn: 0, gamma: 1.0, whiteIn: 0, shadows: 0, highlights: 0 };
          ['sld-black', 'sld-white', 'sld-shadows', 'sld-highlights', 'sld-hue'].forEach(function (id) { var x = document.getElementById(id); if (x) x.value = 0; });
          ['val-black', 'val-white', 'val-shadows', 'val-highlights'].forEach(function (id) { var x = document.getElementById(id); if (x) x.textContent = '0'; });
          var vh = document.getElementById('val-hue'); if (vh) vh.textContent = '0°';
          var sg = document.getElementById('sld-gamma'); if (sg) sg.value = 100;
          var vg = document.getElementById('val-gamma'); if (vg) vg.textContent = '1.0';
          if (chkBw) chkBw.checked = false;
        }
        if (btnResetGrain) {
          grainState = { amount: 0, size: 1, mono: true, vignette: 0, halation: 0 };
          ['sld-grain-amt', 'sld-halation', 'sld-vignette'].forEach(function (id) { var x = document.getElementById(id); if (x) x.value = 0; });
          ['val-grain-amt', 'val-halation', 'val-vignette'].forEach(function (id) { var x = document.getElementById(id); if (x) x.textContent = '0'; });
          var sgs = document.getElementById('sld-grain-size'); if (sgs) sgs.value = 1;
          var vgs = document.getElementById('val-grain-size'); if (vgs) vgs.textContent = '1px';
          if (chkGrainMono) chkGrainMono.checked = true;
          renderGrainLoupe();
        }
        if (btnResetTune) {
          tuneState = { luminosityOnly: false, temp: 0, tint: 0, vibrance: 0, saturation: 0 };
          ['sld-temp', 'sld-tint', 'sld-vibrance', 'sld-saturation'].forEach(function (id) { var x = document.getElementById(id); if (x) x.value = 0; });
          ['val-temp', 'val-tint', 'val-vibrance', 'val-saturation'].forEach(function (id) { var x = document.getElementById(id); if (x) x.textContent = '0'; });
          if (chkLum) chkLum.checked = false;
        }
        if (btnResetSel) {
          Object.keys(selRanges).forEach(function (k) { selRanges[k] = { c: 0, m: 0, y: 0, k: 0 }; });
          syncSelSliders();
        }
        if (btnResetGm) {
          gmState.enabled = false; gmState.reverse = false; gmState.mix = 100;
          if (chkGmOn) chkGmOn.checked = false;
          if (chkGmRev) chkGmRev.checked = false;
          var sm = document.getElementById('sld-gm-mix'); if (sm) sm.value = 100;
          var vm = document.getElementById('val-gm-mix'); if (vm) vm.textContent = '100%';
          updateGmBar();
        }
        var sp = document.getElementById('chk-soft-proof');
        if (sp) sp.checked = false;
      }
    } catch (e) {}
  });

  // ---------------------------------------------------------------------------
  // 6. Selective Color (9-Range) + True Gradient Map + Harvest Swatches
  // ---------------------------------------------------------------------------
  var selRanges = {};
  ['reds', 'yellows', 'greens', 'cyans', 'blues', 'magentas', 'whites', 'neutrals', 'blacks'].forEach(function (k) {
    selRanges[k] = { c: 0, m: 0, y: 0, k: 0 };
  });
  var curSelRange = 'reds';

  function hasAnySelective() {
    var keys = Object.keys(selRanges);
    for (var i = 0; i < keys.length; i++) {
      var r = selRanges[keys[i]];
      if (r.c || r.m || r.y || r.k) return true;
    }
    return false;
  }

  function syncSelSliders() {
    var r = selRanges[curSelRange];
    ['c', 'm', 'y', 'k'].forEach(function (ch) {
      var s = document.getElementById('sld-sel-' + ch);
      var v = document.getElementById('val-sel-' + ch);
      if (s) s.value = r[ch];
      if (v) v.textContent = (r[ch] > 0 ? '+' + r[ch] : String(r[ch])) + '%';
    });
  }

  var selRangeEl = document.getElementById('sel-range');
  if (selRangeEl) {
    selRangeEl.addEventListener('change', function () {
      curSelRange = selRangeEl.value;
      syncSelSliders();
    });
  }

  ['c', 'm', 'y', 'k'].forEach(function (ch) {
    bindRange('sld-sel-' + ch, 'val-sel-' + ch, function (n) { return (n > 0 ? '+' + n : String(n)) + '%'; }, function (n) {
      selRanges[curSelRange][ch] = n;
      sendCmd('patch', { selectiveColor: { active: hasAnySelective(), ranges: selRanges } });
    });
  });

  var btnResetSel = document.getElementById('btn-reset-sel');
  if (btnResetSel) {
    btnResetSel.addEventListener('click', function () {
      Object.keys(selRanges).forEach(function (k) { selRanges[k] = { c: 0, m: 0, y: 0, k: 0 }; });
      syncSelSliders();
      sendCmd('patch', { selectiveColor: { active: false, ranges: selRanges } });
    });
  }

  function hexToRgbArr(hex) {
    var h = hex.replace('#', '');
    return [parseInt(h.slice(0, 2), 16) || 0, parseInt(h.slice(2, 4), 16) || 0, parseInt(h.slice(4, 6), 16) || 0];
  }

  var gmState = { enabled: false, reverse: false, mix: 100, c0: [22, 34, 56], c1: [200, 90, 106], c2: [245, 230, 200] };
  function updateGmBar() {
    var bar = document.getElementById('gm-bar');
    var h0 = document.getElementById('gm-c0'), h1 = document.getElementById('gm-c1'), h2 = document.getElementById('gm-c2');
    if (!bar || !h0 || !h1 || !h2) return;
    gmState.c0 = hexToRgbArr(h0.value);
    gmState.c1 = hexToRgbArr(h1.value);
    gmState.c2 = hexToRgbArr(h2.value);
    bar.style.background = gmState.reverse
      ? 'linear-gradient(90deg, ' + h2.value + ' 0%, ' + h1.value + ' 50%, ' + h0.value + ' 100%)'
      : 'linear-gradient(90deg, ' + h0.value + ' 0%, ' + h1.value + ' 50%, ' + h2.value + ' 100%)';
  }

  var chkGmOn = document.getElementById('chk-gm-on');
  var chkGmRev = document.getElementById('chk-gm-rev');
  if (chkGmOn) chkGmOn.addEventListener('change', function () { gmState.enabled = chkGmOn.checked; updateGmBar(); sendCmd('patch', { gradientMap: gmState }); });
  if (chkGmRev) chkGmRev.addEventListener('change', function () { gmState.reverse = chkGmRev.checked; updateGmBar(); if (gmState.enabled) sendCmd('patch', { gradientMap: gmState }); });
  ['gm-c0', 'gm-c1', 'gm-c2'].forEach(function (id) {
    var inp = document.getElementById(id);
    if (inp) inp.addEventListener('input', function () { updateGmBar(); if (gmState.enabled) sendCmd('patch', { gradientMap: gmState }); });
  });
  bindRange('sld-gm-mix', 'val-gm-mix', function (n) { return n + '%'; }, function (n) { gmState.mix = n; if (gmState.enabled) sendCmd('patch', { gradientMap: gmState }); });

  var GM_PRESETS = [
    { name: 'Riso Pink/Blue', c: ['#182b5c', '#e6427a', '#f7ebd4'] },
    { name: 'Cobalt Duotone', c: ['#0f1c3f', '#2f6db5', '#e8f1fa'] },
    { name: 'Sepia Archival', c: ['#24170e', '#8c6239', '#f2e6d0'] },
    { name: 'Gold / Obsidian', c: ['#141416', '#b88b3a', '#f7ecd0'] },
    { name: 'Emerald / Cream', c: ['#0d2b22', '#2f8a68', '#f4f1e1'] },
    { name: 'Thermal Print', c: ['#1a0e3d', '#d93848', '#fae25a'] }
  ];

  var gmPresetsEl = document.getElementById('gm-presets');
  if (gmPresetsEl) {
    GM_PRESETS.forEach(function (gp) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'look-card';
      btn.innerHTML = '<div class="look-strip" style="background:linear-gradient(90deg,' + gp.c[0] + ',' + gp.c[1] + ',' + gp.c[2] + ')"></div><span>' + gp.name + '</span>';
      btn.addEventListener('click', function () {
        document.getElementById('gm-c0').value = gp.c[0];
        document.getElementById('gm-c1').value = gp.c[1];
        document.getElementById('gm-c2').value = gp.c[2];
        if (chkGmOn) chkGmOn.checked = true;
        gmState.enabled = true;
        updateGmBar();
        sendCmd('patch', { gradientMap: gmState });
      });
      gmPresetsEl.appendChild(btn);
    });
  }

  var btnResetGm = document.getElementById('btn-reset-gm');
  if (btnResetGm) {
    btnResetGm.addEventListener('click', function () {
      gmState.enabled = false; gmState.reverse = false; gmState.mix = 100;
      if (chkGmOn) chkGmOn.checked = false;
      if (chkGmRev) chkGmRev.checked = false;
      document.getElementById('sld-gm-mix').value = 100;
      document.getElementById('val-gm-mix').textContent = '100%';
      updateGmBar();
      sendCmd('patch', { gradientMap: gmState });
    });
  }

  var btnHarvest = document.getElementById('btn-harvest-swatches');
  if (btnHarvest) btnHarvest.addEventListener('click', function () { sendCmd('harvestSwatches', true); });

  // Ask main panel for initial state snapshot
  sendCmd('requestState', true);
})();
