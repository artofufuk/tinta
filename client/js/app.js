/**
 * Tinta - Main Tone Curves Controller + Multi-Panel Studio Hub
 * Launches 5 independent floating Adobe Illustrator panels (Ductus architecture)
 * and keeps all panels synchronized in real time via Adobe CEP CSXSEvents.
 */
(function () {
  'use strict';

  var TIL_PROFILES = {
    none:       { til: 400, maxK: 100 },
    japanColor: { til: 350, maxK: 100 },
    fogra39:    { til: 300, maxK: 100 },
    swop2:      { til: 300, maxK: 100 },
    fogra29:    { til: 260, maxK: 95 },
    newsprint:  { til: 240, maxK: 90 }
  };

  var I18N = {
    en: {
      saveCurve: 'Save Curve', load: 'Load', fill: 'Fill', stroke: 'Stroke',
      gradientsShort: 'Grad', text: 'Text', photo: 'Photo', smooth: 'Smooth',
      linear: 'Linear', snap5Cmyk: '5% Step', snap5Rgb: '16-Step',
      resetChannel: 'Reset', resetAll: 'Reset All', ok: 'OK', cancel: 'Cancel',
      autoShort: 'Auto', input: 'In', output: 'Out', ready: 'Ready',
      noDoc: 'No document', noSel: 'Select objects or photos',
      applied: '{n} targets updated', restored: 'Original restored',
      committed: 'Changes applied', saved: 'Saved', loaded: 'Loaded'
    },
    tr: {
      saveCurve: 'Eğri Kaydet', load: 'Yükle', fill: 'Dolgu', stroke: 'Kontur',
      gradientsShort: 'Degrade', text: 'Metin', photo: 'Foto', smooth: 'Yumuşak',
      linear: 'Kırık', snap5Cmyk: '%5 Adım', snap5Rgb: '16 Basamak',
      resetChannel: 'Sıfırla', resetAll: 'Tümünü Sıfırla', ok: 'Tamam', cancel: 'İptal',
      autoShort: 'Oto', input: 'Giriş', output: 'Çıkış', ready: 'Hazır',
      noDoc: 'Belge açık değil', noSel: 'Nesne veya fotoğraf seçin',
      applied: '{n} hedef güncellendi', restored: 'Orijinale dönüldü',
      committed: 'Değişiklikler uygulandı', saved: 'Kaydedildi', loaded: 'Yüklendi'
    }
  };

  var CHANNEL_TABS = {
    CMYK: [
      { id: 'master', label: 'CMYK', swatch: null },
      { id: 'c', label: 'C', swatch: '#00aeef' },
      { id: 'm', label: 'M', swatch: '#ec008c' },
      { id: 'y', label: 'Y', swatch: '#f5d800' },
      { id: 'k', label: 'K', swatch: '#222222' }
    ],
    RGB: [
      { id: 'master', label: 'RGB', swatch: null },
      { id: 'r', label: 'R', swatch: '#ff4040' },
      { id: 'g', label: 'G', swatch: '#2ecc57' },
      { id: 'b', label: 'B', swatch: '#357eff' }
    ]
  };

  function hueToRgbUnit(hDeg) {
    var h = (((hDeg % 360) + 360) % 360) / 60;
    var x = 1 - Math.abs((h % 2) - 1);
    if (h < 1) return [1, x, 0];
    if (h < 2) return [x, 1, 0];
    if (h < 3) return [0, 1, x];
    if (h < 4) return [0, x, 1];
    if (h < 5) return [x, 0, 1];
    return [1, 0, x];
  }

  function wheelPolarToVec(x, y) {
    var rad = Math.min(1, Math.hypot(x || 0, y || 0));
    if (rad < 0.01) return [0, 0, 0];
    var deg = (Math.atan2(-(y || 0), x || 0) * 180 / Math.PI + 360) % 360;
    var rgb = hueToRgbUnit(deg);
    var avg = (rgb[0] + rgb[1] + rgb[2]) / 3;
    return [(rgb[0] - avg) * rad, (rgb[1] - avg) * rad, (rgb[2] - avg) * rad];
  }

  var csInterface = new CSInterface();
  var isCEP = csInterface.isCEP;

  var state = {
    lang: 'en',
    colorMode: 'CMYK',
    userLockedMode: false,
    activeChannel: 'master',
    interpolation: 'smooth',
    snap5: false,
    showAllChannels: true,
    showHistogram: true,
    livePreview: true,
    comparing: false,
    targets: { fill: true, stroke: true, gradient: true, text: true, photo: true },
    wheels: { liftX: 0, liftY: 0, gammaX: 0, gammaY: 0, gainX: 0, gainY: 0 },
    levels: { blackIn: 0, gamma: 1.0, whiteIn: 0, shadows: 0, highlights: 0 },
    hueShift: 0,
    bw: { enabled: false, r: 0.30, g: 0.59, b: 0.11 },
    splitTone: { enabled: false, shadowHue: 210, shadowSat: 30, highlightHue: 42, highlightSat: 25, balance: 0 },
    grain: { amount: 0, size: 1, mono: true, vignette: 0, halation: 0 },
    selectiveColor: { active: false, ranges: null },
    gradientMap: { enabled: false, reverse: false, mix: 100, c0: [22, 34, 56], c1: [200, 90, 106], c2: [245, 230, 200] },
    prepress: { profile: 'fogra39', autoClampTil: true, softProofCmyk: false, spotMode: 'tint', protectPureK: true, protectWhite: true },
    fineTune: { luminosityOnly: false, temp: 0, tint: 0, vibrance: 0, saturation: 0 },
    curvesByMode: {
      CMYK: TintaMath.createDefaultCurves('CMYK'),
      RGB: TintaMath.createDefaultCurves('RGB')
    },
    histogram: null,
    placedItems: [],
    photoMeta: {},
    preflightHost: null,
    overTilCount: 0,
    maxInk: 0,
    spotCount: 0,
    totalTargets: 0
  };

  var el = {
    btnRefresh: document.getElementById('btn-refresh'),
    btnModeCmyk: document.getElementById('btn-mode-cmyk'),
    btnModeRgb: document.getElementById('btn-mode-rgb'),
    inputX: document.getElementById('input-x'),
    inputY: document.getElementById('input-y'),
    unitX: document.getElementById('unit-x'),
    unitY: document.getElementById('unit-y'),
    btnAuto: document.getElementById('btn-auto'),
    btnCompare: document.getElementById('btn-compare'),
    btnWarnings: document.getElementById('btn-warnings'),
    warnCount: document.getElementById('warn-count'),
    dockWarnBadge: document.getElementById('dock-warn-badge'),
    channelStrip: document.getElementById('channel-strip'),
    canvas: document.getElementById('curve-canvas'),
    btnSave: document.getElementById('btn-save'),
    btnLoad: document.getElementById('btn-load'),
    btnHelp: document.getElementById('btn-help'),
    fileLoadInput: document.getElementById('file-load-input'),
    chkFill: document.getElementById('chk-fill'),
    chkStroke: document.getElementById('chk-stroke'),
    chkGradient: document.getElementById('chk-gradient'),
    chkText: document.getElementById('chk-text'),
    chkPhoto: document.getElementById('chk-photo'),
    countFill: document.getElementById('count-fill'),
    countStroke: document.getElementById('count-stroke'),
    countGradient: document.getElementById('count-gradient'),
    countText: document.getElementById('count-text'),
    countPhoto: document.getElementById('count-photo'),
    modeSmooth: document.getElementById('mode-smooth'),
    modeLinear: document.getElementById('mode-linear'),
    chkSnap: document.getElementById('chk-snap'),
    snapLabel: document.getElementById('snap-label'),
    btnResetCh: document.getElementById('btn-reset-ch'),
    btnResetAll: document.getElementById('btn-reset-all'),
    btnApply: document.getElementById('btn-apply'),
    btnCancel: document.getElementById('btn-cancel'),
    statusText: document.getElementById('status-text')
  };

  var curveCanvas = null;
  var applyTimer = null;
  var rasterTimer = null;
  var rasterInFlight = false;
  var rasterQueued = false;

  function activeCurves() { return state.curvesByMode[state.colorMode]; }
  function currentProfileSpec() { return TIL_PROFILES[state.prepress.profile] || TIL_PROFILES.none; }
  function t(key) { return (I18N[state.lang] && I18N[state.lang][key]) || I18N.en[key] || key; }
  function setStatus(msg) { if (el.statusText) el.statusText.textContent = msg; }

  // ---------------------------------------------------------------------------
  // Diagnostics & Cross-Panel State Broadcast
  // ---------------------------------------------------------------------------
  function buildDiagnostics() {
    var diags = [];
    var tr = state.lang === 'tr';
    var pf = state.preflightHost || {};
    var spec = currentProfileSpec();

    if (pf.missingLinks > 0) diags.push({ code: 'P101', sev: 'error', title: tr ? 'Kırık Fotoğraf Linki' : 'Missing Image Link', detail: pf.missingLinks + (tr ? ' dosya diskte yok' : ' file(s) missing') });
    if (pf.embeddedRasterCount > 0) diags.push({ code: 'P102', sev: 'warn', title: tr ? 'Gömülü Görsel (Embedded)' : 'Embedded Raster Image', detail: pf.embeddedRasterCount + (tr ? ' görsel: Links → Unembed' : ' image(s): Unembed in Links') });

    for (var i = 0; i < state.placedItems.length; i++) {
      var pi = state.placedItems[i], meta = state.photoMeta[pi.filePath], name = pi.name || 'Photo';
      if (meta && meta.unsupported) diags.push({ code: 'P106', sev: 'warn', title: tr ? 'Format Dönüşümü Gerekli' : 'Unsupported Format', detail: name + ' (PNG/JPG/WEBP)' });
      else if (meta && meta.ppi > 0) {
        if (meta.ppi < 150) diags.push({ code: 'P103', sev: 'error', title: tr ? 'Kritik Düşük Baskı DPI' : 'Critical Low Print DPI', detail: name + ' · ' + meta.ppi + ' PPI (' + meta.natW + '×' + meta.natH + ')' });
        else if (meta.ppi < 300) diags.push({ code: 'P103', sev: 'warn', title: tr ? 'Düşük Baskı Çözünürlüğü' : 'Low Print Resolution', detail: name + ' · ' + meta.ppi + ' PPI (300 rec.)' });
        else diags.push({ code: 'P103', sev: 'info', title: tr ? 'Fotoğraf Baskıya Uygun' : 'Print-Ready Photo', detail: name + ' · ' + meta.ppi + ' PPI' });
      }
      if (pi.stretched) diags.push({ code: 'P104', sev: 'warn', title: tr ? 'Orantısız Esnetme' : 'Non-Uniform Stretch', detail: name + (tr ? ' X/Y ölçeği bozuk' : ' unequal X/Y scale') });
    }

    if (state.colorMode === 'CMYK' && spec.til < 400 && state.maxInk > spec.til + 0.5) {
      diags.push({ code: 'C201', sev: state.prepress.autoClampTil ? 'warn' : 'error', title: tr ? 'Mürekkep Limiti Aşımı' : 'Total Ink Exceeded', detail: Math.round(state.maxInk) + '% > ' + spec.til + '%' });
    }
    if (pf.richBlackSmallText > 0) diags.push({ code: 'C202', sev: 'warn', title: tr ? 'Küçük Metinde Zengin Siyah' : 'Rich Black Small Text (≤12pt)', detail: pf.richBlackSmallText + (tr ? ' metinde register riski' : ' text(s) risk misregistration') });
    if (pf.hairlineCount > 0) diags.push({ code: 'C203', sev: 'warn', title: tr ? 'Çok İnce Kontur (<0.25pt)' : 'Hairline Stroke (<0.25pt)', detail: pf.hairlineCount + (tr ? ' yol baskıda kaybolabilir' : ' path(s) may break in print') });
    if (pf.symbolCount > 0) diags.push({ code: 'P107', sev: 'warn', title: tr ? 'Sembol Nesnesi (Symbol)' : 'Symbol Instance Selected', detail: pf.symbolCount + (tr ? ' sembol: renk için Break Link yapın' : ' symbol(s): Break Link to grade') });
    if (pf.spotNames && pf.spotNames.length > 0) diags.push({ code: 'C204', sev: 'info', title: tr ? 'Pantone / Spot Plaka' : 'Pantone / Spot Plates', detail: pf.spotNames.slice(0, 3).join(', ') });
    if (pf.hasRegistration) diags.push({ code: 'C205', sev: 'info', title: tr ? '[Registration] Korumada' : '[Registration] Protected', detail: tr ? 'Kros işaretleri muaf' : 'Crop marks excluded' });

    return diags;
  }

  function broadcastStateToSatellites() {
    var diags = buildDiagnostics();
    var errs = 0, wrns = 0;
    for (var i = 0; i < diags.length; i++) {
      if (diags[i].sev === 'error') errs++; else if (diags[i].sev === 'warn') wrns++;
    }
    var issues = errs + wrns;
    el.btnWarnings.hidden = issues === 0;
    el.btnWarnings.classList.toggle('has-error', errs > 0);
    el.warnCount.textContent = String(issues);
    el.dockWarnBadge.hidden = issues === 0;
    el.dockWarnBadge.classList.toggle('has-error', errs > 0);
    el.dockWarnBadge.textContent = String(issues);

    if (!isCEP) return;
    var ev = new CSEvent('com.artofufuk.tinta.state', 'APPLICATION');
    ev.data = JSON.stringify({
      lang: state.lang,
      colorMode: state.colorMode,
      maxInk: state.maxInk,
      tilLimit: currentProfileSpec().til,
      spotCount: state.spotCount,
      diagnostics: diags,
      resetSeq: state.resetSeq || 0
    });
    csInterface.dispatchEvent(ev);
  }

  // ---------------------------------------------------------------------------
  // Host Bridge (Vectors + Photos)
  // ---------------------------------------------------------------------------
  function hostScan(callback) {
    if (!isCEP) { if (callback) callback({ ok: true, colorMode: state.colorMode, counts: {}, totalTargets: 0, maxInk: 0, histogram: null, placedItems: [] }); return; }
    csInterface.evalScript('TintaHost.scanSelection()', function (raw) {
      try { callback(JSON.parse(raw)); } catch (e) { callback({ ok: false, error: 'PARSE_ERROR' }); }
    });
  }

  function packLUT(lut) {
    var out = new Array(lut.length);
    for (var i = 0; i < lut.length; i++) out[i] = Math.round(lut[i] * 1000);
    return out;
  }

  function buildVectorPayload() {
    var curves = activeCurves();
    var rawLuts = TintaMath.buildChannelLUTs(state.colorMode, curves, state.interpolation, state.snap5, state.levels);
    var packed = {};
    var keys = Object.keys(rawLuts);
    for (var i = 0; i < keys.length; i++) packed[keys[i]] = packLUT(rawLuts[keys[i]]);
    var masterLut = TintaMath.applyToneModifiersToLUT(
      TintaMath.buildLUT(curves.master, state.interpolation, state.snap5),
      state.levels,
      state.colorMode === 'CMYK'
    );
    var spec = currentProfileSpec();
    var wL = wheelPolarToVec(state.wheels.liftX, state.wheels.liftY);
    var wG = wheelPolarToVec(state.wheels.gammaX, state.wheels.gammaY);
    var wH = wheelPolarToVec(state.wheels.gainX, state.wheels.gainY);
    var hasWheels = (Math.abs(wL[0]) + Math.abs(wL[1]) + Math.abs(wG[0]) + Math.abs(wG[1]) + Math.abs(wH[0]) + Math.abs(wH[1])) > 0.005;

    return {
      mode: state.colorMode,
      targets: state.targets,
      luts: packed,
      masterLut: packLUT(masterLut),
      prepress: {
        til: spec.til, maxK: spec.maxK, autoClampTil: state.prepress.autoClampTil,
        softProofCmyk: state.prepress.softProofCmyk,
        fineTune: state.fineTune,
        spotMode: state.prepress.spotMode, protectPureK: state.prepress.protectPureK, protectWhite: state.prepress.protectWhite,
        bwEnabled: state.bw.enabled,
        hueShift: state.hueShift || 0,
        selectiveColor: state.selectiveColor,
        gradientMap: state.gradientMap,
        wheels: hasWheels ? { lR: wL[0], lG: wL[1], lB: wL[2], gR: wG[0], gG: wG[1], gB: wG[2], hR: wH[0], hG: wH[1], hB: wH[2] } : null,
        splitTone: { enabled: state.splitTone.enabled, shadowSat: state.splitTone.shadowSat, highlightSat: state.splitTone.highlightSat, shRgb: hueToRgbUnit(state.splitTone.shadowHue), hiRgb: hueToRgbUnit(state.splitTone.highlightHue) }
      }
    };
  }

  function buildRasterParams() {
    var spec = currentProfileSpec();
    return {
      colorMode: state.colorMode, curves: activeCurves(), interpolation: state.interpolation, step5: state.snap5,
      levels: state.levels, hueShift: state.hueShift || 0, wheels: state.wheels, bw: state.bw, splitTone: state.splitTone, grain: state.grain,
      selectiveColor: state.selectiveColor, gradientMap: state.gradientMap,
      softProofCmyk: state.prepress.softProofCmyk, luminosityOnly: state.fineTune.luminosityOnly,
      temp: state.fineTune.temp, tint: state.fineTune.tint, vibrance: state.fineTune.vibrance, saturation: state.fineTune.saturation,
      til: spec.til, autoClampTil: state.prepress.autoClampTil
    };
  }

  function isUntouched() {
    var curves = activeCurves(), keys = Object.keys(curves);
    for (var i = 0; i < keys.length; i++) if (!TintaMath.isIdentityCurve(curves[keys[i]])) return false;
    var ft = state.fineTune, lv = state.levels, gr = state.grain, wh = state.wheels;
    return (
      ft.temp === 0 && ft.tint === 0 && ft.vibrance === 0 && ft.saturation === 0 &&
      lv.blackIn === 0 && Math.abs(lv.gamma - 1) < 0.01 && lv.whiteIn === 0 && lv.shadows === 0 && lv.highlights === 0 &&
      state.hueShift === 0 &&
      wh.liftX === 0 && wh.liftY === 0 && wh.gammaX === 0 && wh.gammaY === 0 && wh.gainX === 0 && wh.gainY === 0 &&
      !state.bw.enabled && !state.splitTone.enabled &&
      !state.selectiveColor.active && !state.gradientMap.enabled &&
      gr.amount === 0 && gr.vignette === 0 && gr.halation === 0 && !state.prepress.softProofCmyk
    );
  }

  function hostApplyVectors(force) {
    if (!force && !state.livePreview) return;
    if (state.comparing || !isCEP) return;
    var payload = buildVectorPayload();
    var jsonStr = JSON.stringify(payload).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    csInterface.evalScript("TintaHost.applyLUT('" + jsonStr + "')", function (raw) {
      try {
        var res = JSON.parse(raw);
        if (res && res.ok) {
          if (res.stale) {
            hostScan(handleScanResult);
            return;
          }
          if (typeof res.maxInk === 'number') state.maxInk = res.maxInk;
          state.overTilCount = res.overTilCount || 0;
          broadcastStateToSatellites();
          if (res.applied > 0) setStatus(t('applied').replace('{n}', res.applied));
        }
      } catch (e) {}
    });
  }

  function hostApplyPhotosPreview() {
    if (!state.livePreview || state.comparing || !isCEP) return;
    if (!state.targets.photo || state.placedItems.length === 0 || !window.TintaRaster) return;
    if (rasterInFlight) { rasterQueued = true; return; }

    rasterInFlight = true;
    var params = buildRasterParams(), relinks = [];
    for (var i = 0; i < state.placedItems.length; i++) {
      var outPath = TintaRaster.renderPreview(state.placedItems[i].filePath, params);
      if (outPath) relinks.push({ id: state.placedItems[i].id, filePath: outPath });
    }
    if (relinks.length === 0) { rasterInFlight = false; return; }

    var jsonStr = JSON.stringify(relinks).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    csInterface.evalScript("TintaHost.applyPlacedRelinks('" + jsonStr + "')", function () {
      rasterInFlight = false;
      setStatus('Photo graded (' + relinks.length + ')');
      if (rasterQueued) { rasterQueued = false; hostApplyPhotosPreview(); }
    });
  }

  function scheduleApply() {
    if (!state.livePreview) return;
    clearTimeout(applyTimer);
    applyTimer = setTimeout(function () { hostApplyVectors(false); }, 50);
    if (state.targets.photo && state.placedItems.length > 0) {
      clearTimeout(rasterTimer);
      rasterTimer = setTimeout(function () { hostApplyPhotosPreview(); }, 95);
    }
  }

  function hostRestore(callback) {
    if (!isCEP) { if (callback) callback({ ok: true }); return; }
    csInterface.evalScript('TintaHost.restoreOriginal()', function (raw) {
      for (var i = 0; i < state.placedItems.length; i++) if (window.TintaRaster) TintaRaster.cleanupTemps(state.placedItems[i].filePath);
      if (callback) { try { callback(JSON.parse(raw)); } catch (e) { callback({ ok: false }); } }
    });
  }

  function hostCommit(callback) {
    if (!isCEP) { if (callback) callback({ ok: true, colorMode: state.colorMode, counts: {}, totalTargets: 0 }); return; }
    hostApplyVectors(true);
    var finalRelinks = [];
    if (state.targets.photo && state.placedItems.length > 0 && window.TintaRaster && !isUntouched()) {
      var params = buildRasterParams();
      for (var i = 0; i < state.placedItems.length; i++) {
        var fullPath = TintaRaster.renderFullResCommit(state.placedItems[i].filePath, params);
        if (fullPath) finalRelinks.push({ id: state.placedItems[i].id, filePath: fullPath });
      }
    }
    function finalizeCommit() {
      csInterface.evalScript('TintaHost.commit()', function (raw) {
        if (callback) { try { callback(JSON.parse(raw)); } catch (e) { callback({ ok: false }); } }
      });
    }
    if (finalRelinks.length > 0) {
      var jsonStr = JSON.stringify(finalRelinks).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
      csInterface.evalScript("TintaHost.applyPlacedRelinks('" + jsonStr + "')", finalizeCommit);
    } else finalizeCommit();
  }

  // ---------------------------------------------------------------------------
  // UI & Theme Sync
  // ---------------------------------------------------------------------------
  function syncIllustratorTheme() {
    if (!isCEP) return;
    var env = csInterface.getHostEnvironment();
    if (!env || !env.appSkinInfo || !env.appSkinInfo.panelBackgroundColor) return;
    var c = env.appSkinInfo.panelBackgroundColor.color;
    var lum = c.red * 0.299 + c.green * 0.587 + c.blue * 0.114;
    var theme = lum < 68 ? 'darkest' : lum < 128 ? 'medium-dark' : lum < 210 ? 'medium-light' : 'lightest';
    document.documentElement.setAttribute('data-ai-theme', theme);
    if (curveCanvas) curveCanvas.render();
  }

  function renderChannelTabs() {
    var tabs = CHANNEL_TABS[state.colorMode], curves = activeCurves();
    el.channelStrip.innerHTML = '';
    for (var i = 0; i < tabs.length; i++) {
      (function (tab) {
        var btn = document.createElement('button');
        btn.type = 'button'; btn.className = 'ch-tab'; btn.setAttribute('data-channel', tab.id);
        if (tab.id === state.activeChannel) btn.classList.add('active');
        if (curves[tab.id] && !TintaMath.isIdentityCurve(curves[tab.id])) btn.classList.add('modified');
        if (tab.swatch) { var sw = document.createElement('span'); sw.className = 'ch-swatch'; sw.style.background = tab.swatch; btn.appendChild(sw); }
        var lbl = document.createElement('span'); lbl.textContent = tab.label; btn.appendChild(lbl);
        btn.addEventListener('click', function () { state.activeChannel = tab.id; renderChannelTabs(); curveCanvas.setState({ activeChannel: state.activeChannel }); });
        el.channelStrip.appendChild(btn);
      })(tabs[i]);
    }
  }

  function updateModifiedDots() {
    var curves = activeCurves(), btns = el.channelStrip.querySelectorAll('.ch-tab');
    for (var i = 0; i < btns.length; i++) {
      var ch = btns[i].getAttribute('data-channel');
      btns[i].classList.toggle('modified', !!(curves[ch] && !TintaMath.isIdentityCurve(curves[ch])));
    }
  }

  function updateModeUI() {
    var isRGB = state.colorMode === 'RGB';
    el.btnModeCmyk.classList.toggle('active', !isRGB);
    el.btnModeRgb.classList.toggle('active', isRGB);
    el.inputX.max = isRGB ? 255 : 100; el.inputY.max = isRGB ? 255 : 100;
    el.unitX.textContent = isRGB ? '' : '%'; el.unitY.textContent = isRGB ? '' : '%';
    el.snapLabel.textContent = isRGB ? t('snap5Rgb') : t('snap5Cmyk');
    renderChannelTabs();
  }

  function switchColorMode(nextMode, userTriggered) {
    if (nextMode !== 'CMYK' && nextMode !== 'RGB') return;
    if (userTriggered) state.userLockedMode = true;
    state.colorMode = nextMode; state.activeChannel = 'master';
    updateModeUI();
    curveCanvas.setState({ colorMode: state.colorMode, activeChannel: state.activeChannel, curves: activeCurves() });
    broadcastStateToSatellites();
    if (userTriggered) scheduleApply();
  }

  function applyI18n() {
    var nodes = document.querySelectorAll('[data-i18n]');
    for (var i = 0; i < nodes.length; i++) {
      var key = nodes[i].getAttribute('data-i18n');
      if (key === 'snap5') continue;
      nodes[i].textContent = t(key);
    }
    updateModeUI();
    broadcastStateToSatellites();
  }

  function resetAllState() {
    state.curvesByMode[state.colorMode] = TintaMath.createDefaultCurves(state.colorMode);
    state.wheels = { liftX: 0, liftY: 0, gammaX: 0, gammaY: 0, gainX: 0, gainY: 0 };
    state.levels = { blackIn: 0, gamma: 1.0, whiteIn: 0, shadows: 0, highlights: 0 };
    state.hueShift = 0;
    state.bw.enabled = false; state.splitTone.enabled = false;
    state.grain = { amount: 0, size: 1, mono: true, vignette: 0, halation: 0 };
    state.selectiveColor = { active: false, ranges: null };
    state.gradientMap.enabled = false;
    state.fineTune = { luminosityOnly: false, temp: 0, tint: 0, vibrance: 0, saturation: 0 };
    state.prepress.softProofCmyk = false;
    state.resetSeq = (state.resetSeq || 0) + 1;
    updateModifiedDots();
    curveCanvas.setState({ curves: activeCurves() });
    broadcastStateToSatellites();
  }

  function handleScanResult(res) {
    if (!res || !res.ok) { setStatus(res && res.error === 'NO_DOCUMENT' ? t('noDoc') : t('noSel')); return; }
    state.histogram = res.histogram || null;
    state.placedItems = res.placedItems || [];
    state.preflightHost = res.preflight || null;
    state.maxInk = res.maxInk || 0;
    state.overTilCount = 0;
    state.photoMeta = {};
    state.totalTargets = res.totalTargets || 0;

    if (!state.userLockedMode && res.colorMode && res.colorMode !== state.colorMode) {
      state.colorMode = res.colorMode; state.activeChannel = 'master';
    }
    updateModeUI();

    var c = res.counts || {};
    state.spotCount = c.spot || 0;
    el.countFill.textContent = c.fill || 0;
    el.countStroke.textContent = c.stroke || 0;
    el.countGradient.textContent = c.gradient || 0;
    el.countText.textContent = c.text || 0;
    el.countPhoto.textContent = c.placed || 0;

    curveCanvas.setState({ colorMode: state.colorMode, activeChannel: state.activeChannel, curves: activeCurves(), histogram: state.histogram });
    broadcastStateToSatellites();

    if (state.placedItems.length > 0 && window.TintaRaster) {
      Promise.all(state.placedItems.map(function (pi) {
        return TintaRaster.load(pi.filePath).then(function (entry) {
          if (!entry) { state.photoMeta[pi.filePath] = { unsupported: true }; return null; }
          var wIn = Math.abs(pi.width) / 72, hIn = Math.abs(pi.height) / 72;
          var ppi = Math.round(Math.min(wIn > 0.01 ? entry.natW / wIn : 0, hIn > 0.01 ? entry.natH / hIn : 0));
          state.photoMeta[pi.filePath] = { natW: entry.natW, natH: entry.natH, ppi: ppi, unsupported: false };
          return entry;
        });
      })).then(function (entries) {
        for (var i = 0; i < entries.length; i++) {
          if (entries[i] && entries[i].histogram) { state.histogram = entries[i].histogram; curveCanvas.setState({ histogram: state.histogram }); break; }
        }
        broadcastStateToSatellites();
      });
    }
    setStatus(state.totalTargets === 0 ? t('noSel') : state.totalTargets + ' targets');
  }

  // Save / Load
  function triggerDownload(blob, filename) {
    var url = URL.createObjectURL(blob), a = document.createElement('a');
    a.href = url; a.download = filename; document.body.appendChild(a); a.click();
    setTimeout(function () { document.body.removeChild(a); URL.revokeObjectURL(url); }, 100);
  }
  function saveJSONCurve() {
    var text = TintaCodec.encodeJSON({ colorMode: state.colorMode, interpolation: state.interpolation, curves: activeCurves() });
    triggerDownload(new Blob([text], { type: 'application/json' }), 'tinta-curve-' + state.colorMode.toLowerCase() + '.tinta.json');
    setStatus(t('saved'));
  }
  function saveACVCurve() {
    var bytes = TintaCodec.encodeACV(state.colorMode, activeCurves());
    triggerDownload(new Blob([bytes], { type: 'application/octet-stream' }), 'tinta-curve-' + state.colorMode.toLowerCase() + '.acv');
    setStatus(t('saved') + ' (.acv)');
  }
  function loadCurveFile(file) {
    if (!file) return;
    var name = file.name.toLowerCase(), reader = new FileReader();
    reader.onload = function (e) {
      try {
        var parsed = name.endsWith('.acv') ? TintaCodec.decodeACV(e.target.result, state.colorMode) : TintaCodec.decodeJSON(e.target.result);
        state.colorMode = parsed.colorMode; state.interpolation = parsed.interpolation || 'smooth';
        state.curvesByMode[state.colorMode] = parsed.curves; state.activeChannel = 'master';
        el.modeSmooth.checked = state.interpolation === 'smooth'; el.modeLinear.checked = state.interpolation === 'linear';
        updateModeUI();
        curveCanvas.setState({ colorMode: state.colorMode, activeChannel: state.activeChannel, interpolation: state.interpolation, curves: activeCurves() });
        scheduleApply(); setStatus(t('loaded'));
      } catch (err) { setStatus('Load error'); }
    };
    if (name.endsWith('.acv')) reader.readAsArrayBuffer(file); else reader.readAsText(file);
  }

  // ---------------------------------------------------------------------------
  // Satellite Panel Command Listener (com.artofufuk.tinta.cmd)
  // ---------------------------------------------------------------------------
  function handleSatelliteCommand(ev) {
    try {
      var msg = typeof ev.data === 'string' ? JSON.parse(ev.data) : ev.data;
      if (!msg || !msg.type) return;

      if (msg.type === 'requestState') {
        broadcastStateToSatellites();
        return;
      }
      if (msg.type === 'exportAcv') { saveACVCurve(); return; }
      if (msg.type === 'harvestSwatches') {
        if (isCEP) {
          csInterface.evalScript('TintaHost.savePaletteToSwatches()', function (raw) {
            try {
              var r = JSON.parse(raw);
              if (r && r.ok) setStatus('Saved ' + r.added + ' swatches');
            } catch (e) {}
          });
        }
        return;
      }
      if (msg.type === 'toggleLang') { state.lang = state.lang === 'en' ? 'tr' : 'en'; applyI18n(); return; }
      if (msg.type === 'preset' && TintaMath.PRESETS[msg.payload]) {
        state.curvesByMode[state.colorMode] = TintaMath.PRESETS[msg.payload].curves(state.colorMode);
        updateModifiedDots();
        curveCanvas.setState({ curves: activeCurves() });
        scheduleApply();
        return;
      }
      if (msg.type === 'patch' && msg.payload) {
        var p = msg.payload;
        if (p.wheels) state.wheels = Object.assign({}, state.wheels, p.wheels);
        if (p.levels) state.levels = Object.assign({}, state.levels, p.levels);
        if (p.hueShift !== undefined) state.hueShift = p.hueShift;
        if (p.bw) state.bw = Object.assign({}, state.bw, p.bw);
        if (p.grain) state.grain = Object.assign({}, state.grain, p.grain);
        if (p.selectiveColor) state.selectiveColor = p.selectiveColor;
        if (p.gradientMap) state.gradientMap = Object.assign({}, state.gradientMap, p.gradientMap);
        if (p.fineTune) state.fineTune = Object.assign({}, state.fineTune, p.fineTune);
        if (p.prepress) { state.prepress = Object.assign({}, state.prepress, p.prepress); broadcastStateToSatellites(); }
        if (p.livePreview !== undefined) { state.livePreview = p.livePreview; if (!state.livePreview) hostRestore(); }
        if (p.showHistogram !== undefined) { state.showHistogram = p.showHistogram; curveCanvas.setState({ showHistogram: state.showHistogram }); }
        if (p.showAllChannels !== undefined) { state.showAllChannels = p.showAllChannels; curveCanvas.setState({ showAllChannels: state.showAllChannels }); }
        scheduleApply();
      }
    } catch (e) {}
  }

  // ---------------------------------------------------------------------------
  // Init
  // ---------------------------------------------------------------------------
  function init() {
    curveCanvas = new CurveCanvas(el.canvas, {
      onChange: function () { updateModifiedDots(); scheduleApply(); },
      onSelectPoint: function (pt) {
        if (!pt) return;
        var scale = state.colorMode === 'RGB' ? 255 : 100;
        el.inputX.value = Math.round(pt.x * scale);
        el.inputY.value = Math.round(pt.y * scale);
      },
      onDragState: function (isDragging, pt) {
        if (isDragging && pt) {
          var scale = state.colorMode === 'RGB' ? 255 : 100;
          el.inputX.value = Math.round(pt.x * scale);
          el.inputY.value = Math.round(pt.y * scale);
        }
      }
    });

    applyI18n();
    syncIllustratorTheme();
    if (isCEP) {
      csInterface.addEventListener(CSInterface.THEME_COLOR_CHANGED_EVENT, syncIllustratorTheme);
      csInterface.addEventListener('com.artofufuk.tinta.cmd', handleSatelliteCommand);
    }

    // Bottom Studio Launcher Icons -> Open Separate Floating Illustrator Panels!
    var dockBtns = document.querySelectorAll('.dock-btn[data-ext]');
    for (var i = 0; i < dockBtns.length; i++) {
      (function (btn) {
        btn.addEventListener('click', function () {
          csInterface.requestOpenExtension(btn.getAttribute('data-ext'));
        });
      })(dockBtns[i]);
    }
    el.btnWarnings.addEventListener('click', function () { csInterface.requestOpenExtension('com.artofufuk.tinta.preflight'); });
    el.btnHelp.addEventListener('click', function () { csInterface.requestOpenExtension('com.artofufuk.tinta.looks'); });

    el.btnRefresh.addEventListener('click', function () {
      if (isCEP) csInterface.evalScript('TintaHost.toggleEdges()', function () { el.btnRefresh.classList.toggle('active'); });
      window.addEventListener('beforeunload', function () {
      if (window.TintaRaster) TintaRaster.disposeAll();
    });

    hostScan(handleScanResult);
    });
    el.btnModeCmyk.addEventListener('click', function () { switchColorMode('CMYK', true); });
    el.btnModeRgb.addEventListener('click', function () { switchColorMode('RGB', true); });

    function onNumericChange() {
      var scale = state.colorMode === 'RGB' ? 255 : 100;
      curveCanvas.updateSelectedPoint((parseFloat(el.inputX.value) || 0) / scale, (parseFloat(el.inputY.value) || 0) / scale);
    }
    el.inputX.addEventListener('change', onNumericChange);
    el.inputY.addEventListener('change', onNumericChange);

    el.btnAuto.addEventListener('click', function () {
      if (!state.histogram) return;
      activeCurves()[state.activeChannel] = TintaMath.computeAutoCurve(state.histogram[state.activeChannel] || state.histogram.master, 0.01);
      updateModifiedDots(); curveCanvas.setState({ curves: activeCurves() }); scheduleApply();
    });

    function startCompare() { if (!state.comparing) { state.comparing = true; el.btnCompare.classList.add('active'); hostRestore(); } }
    function endCompare() { if (state.comparing) { state.comparing = false; el.btnCompare.classList.remove('active'); hostApplyVectors(false); hostApplyPhotosPreview(); } }
    el.btnCompare.addEventListener('mousedown', startCompare);
    window.addEventListener('mouseup', endCompare);
    window.addEventListener('keydown', function (e) { if (e.code === 'Space' && document.activeElement.tagName !== 'INPUT') { e.preventDefault(); startCompare(); } });
    window.addEventListener('keyup', function (e) { if (e.code === 'Space') endCompare(); });

    var lastSig = '';
    if (isCEP) {
      setInterval(function () {
        if (!isUntouched()) return;
        csInterface.evalScript('TintaHost.getSelectionSignature()', function (sig) {
          if (sig && sig !== 'ERR' && sig !== lastSig) { lastSig = sig; hostScan(handleScanResult); }
        });
      }, 750);
    }

    function bindTarget(chk, key) { chk.addEventListener('change', function () { state.targets[key] = chk.checked; scheduleApply(); }); }
    bindTarget(el.chkFill, 'fill'); bindTarget(el.chkStroke, 'stroke'); bindTarget(el.chkGradient, 'gradient'); bindTarget(el.chkText, 'text'); bindTarget(el.chkPhoto, 'photo');

    el.modeSmooth.addEventListener('change', function () { if (el.modeSmooth.checked) { state.interpolation = 'smooth'; curveCanvas.setState({ interpolation: 'smooth' }); scheduleApply(); } });
    el.modeLinear.addEventListener('change', function () { if (el.modeLinear.checked) { state.interpolation = 'linear'; curveCanvas.setState({ interpolation: 'linear' }); scheduleApply(); } });
    el.chkSnap.addEventListener('change', function () { state.snap5 = el.chkSnap.checked; curveCanvas.setState({ snap5: state.snap5 }); scheduleApply(); });

    el.btnResetCh.addEventListener('click', function () { activeCurves()[state.activeChannel] = TintaMath.defaultPoints(); updateModifiedDots(); curveCanvas.setState({ curves: activeCurves() }); scheduleApply(); });
    el.btnResetAll.addEventListener('click', function () { resetAllState(); hostRestore(function () { setStatus(t('restored')); }); });
    el.btnCancel.addEventListener('click', function () { resetAllState(); hostRestore(function () { setStatus(t('restored')); }); });
    el.btnApply.addEventListener('click', function () { hostCommit(function (res) { resetAllState(); handleScanResult(res); setStatus(t('committed')); }); });

    el.btnSave.addEventListener('click', saveJSONCurve);
    el.btnLoad.addEventListener('click', function () { el.fileLoadInput.value = ''; el.fileLoadInput.click(); });
    el.fileLoadInput.addEventListener('change', function () { loadCurveFile(el.fileLoadInput.files[0]); });

    window.addEventListener('beforeunload', function () {
      if (window.TintaRaster) TintaRaster.disposeAll();
    });

    hostScan(handleScanResult);
  }

  document.addEventListener('DOMContentLoaded', init);
})();
