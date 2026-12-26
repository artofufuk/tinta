/**
 * Tinta - Interactive HiDPI HTML5 Canvas Tone Curve Editor
 * Styled 1:1 after native Adobe Illustrator Tone Curve dialogs:
 *  - Pure white square plot area on the Illustrator panel background
 *  - Crisp 4x4 light-gray grid + identity diagonal + optional subtle histogram
 *  - Multi-channel curve overlay (C, M, Y, K / R, G, B + Composite)
 *  - Small Illustrator-style blue square anchor handles
 *  - Interactive corner clipping double-triangle handles outside the white graph
 */
(function (root) {
  'use strict';

  var CHANNEL_COLORS = {
    master: '#343434',
    c: '#59d2ee',
    m: '#e47cbe',
    y: '#f5de56',
    k: '#4a4a4a',
    r: '#e64c4c',
    g: '#3db858',
    b: '#3b7cf5'
  };

  var CHANNEL_RAMPS = {
    CMYK: {
      master: ['#ffffff', '#222222'],
      c: ['#ffffff', '#00aeef'],
      m: ['#ffffff', '#ec008c'],
      y: ['#ffffff', '#f5d800'],
      k: ['#ffffff', '#1a1a1a']
    },
    RGB: {
      master: ['#1a1a1a', '#ffffff'],
      r: ['#1a1a1a', '#ff4040'],
      g: ['#1a1a1a', '#2ecc57'],
      b: ['#1a1a1a', '#357eff']
    }
  };

  function CurveCanvas(canvas, options) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.pad = 17; // Room for 4px gradient axis bars + corner double-triangles
    this.axisThickness = 4;
    this.gridDivisions = 4;
    this.showAllChannels = true;
    this.showHistogram = true;
    this.snap5 = false;
    this.colorMode = 'CMYK';
    this.activeChannel = 'master';
    this.interpolation = 'smooth';
    this.curves = TintaMath.createDefaultCurves('CMYK');
    this.histogram = null;
    this.selectedIndex = -1;
    this.hoverIndex = -1;
    this.draggingIndex = -1;
    this.dragMode = 'point'; // 'point' | 'bx' | 'by' | 'wx' | 'wy'

    this.onChange = (options && options.onChange) || function () {};
    this.onSelectPoint = (options && options.onSelectPoint) || function () {};
    this.onDragState = (options && options.onDragState) || function () {};

    this._bindEvents();
    this.resize();
    var self = this;
    if (typeof ResizeObserver !== 'undefined') {
      this._ro = new ResizeObserver(function () {
        self.resize();
      });
      this._ro.observe(this.canvas.parentElement);
    }
    requestAnimationFrame(function () {
      self.resize();
    });
  }

  CurveCanvas.CHANNEL_COLORS = CHANNEL_COLORS;

  CurveCanvas.prototype.resize = function () {
    var rect = this.canvas.parentElement.getBoundingClientRect();
    var size = Math.max(160, Math.floor(Math.min(rect.width, rect.height || rect.width)));
    var dpr = window.devicePixelRatio || 1;
    this.size = size;
    this.canvas.style.width = size + 'px';
    this.canvas.style.height = size + 'px';
    this.canvas.width = Math.round(size * dpr);
    this.canvas.height = Math.round(size * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.render();
  };

  CurveCanvas.prototype.getPlotRect = function () {
    var p = this.pad;
    var w = this.size - p * 2;
    return { x: p, y: p, w: w, h: w };
  };

  CurveCanvas.prototype.normToPx = function (nx, ny) {
    var r = this.getPlotRect();
    return {
      x: r.x + nx * r.w,
      y: r.y + (1 - ny) * r.h
    };
  };

  CurveCanvas.prototype.pxToNorm = function (px, py) {
    var r = this.getPlotRect();
    return {
      x: (px - r.x) / r.w,
      y: 1 - (py - r.y) / r.h
    };
  };

  CurveCanvas.prototype.getActivePoints = function () {
    return this.curves[this.activeChannel] || TintaMath.defaultPoints();
  };

  CurveCanvas.prototype.setState = function (patch) {
    if (patch.colorMode !== undefined) this.colorMode = patch.colorMode;
    if (patch.activeChannel !== undefined) this.activeChannel = patch.activeChannel;
    if (patch.interpolation !== undefined) this.interpolation = patch.interpolation;
    if (patch.curves !== undefined) this.curves = patch.curves;
    if (patch.histogram !== undefined) this.histogram = patch.histogram;
    if (patch.snap5 !== undefined) this.snap5 = patch.snap5;
    if (patch.showAllChannels !== undefined) this.showAllChannels = patch.showAllChannels;
    if (patch.showHistogram !== undefined) this.showHistogram = patch.showHistogram;
    if (patch.gridDivisions !== undefined) this.gridDivisions = patch.gridDivisions;

    var pts = this.getActivePoints();
    if (this.selectedIndex >= pts.length) this.selectedIndex = pts.length - 1;

    this.render();
    this._emitSelected();
  };

  CurveCanvas.prototype._emitSelected = function () {
    var pts = this.getActivePoints();
    var idx = this.selectedIndex >= 0 ? this.selectedIndex : 0;
    var pt = pts[idx] || pts[0];
    var isEndpoint = idx === 0 || idx === pts.length - 1;
    this.onSelectPoint(pt, idx, isEndpoint);
  };

  CurveCanvas.prototype.updateSelectedPoint = function (nx, ny) {
    var pts = this.getActivePoints();
    var idx = this.selectedIndex >= 0 ? this.selectedIndex : 0;
    if (idx < 0 || idx >= pts.length) return;

    var minX = idx === 0 ? 0 : pts[idx - 1].x + 0.01;
    var maxX = idx === pts.length - 1 ? 1 : pts[idx + 1].x - 0.01;
    pts[idx].x = TintaMath.clamp(nx, minX, maxX);
    pts[idx].y = TintaMath.clamp(ny, 0, 1);

    this.render();
    this._emitSelected();
    this.onChange(this.curves);
  };

  CurveCanvas.prototype.deleteSelectedPoint = function () {
    var pts = this.getActivePoints();
    if (this.selectedIndex <= 0 || this.selectedIndex >= pts.length - 1) return false;
    pts.splice(this.selectedIndex, 1);
    this.selectedIndex = Math.max(0, this.selectedIndex - 1);
    this.render();
    this._emitSelected();
    this.onChange(this.curves);
    return true;
  };

  CurveCanvas.prototype._hitCornerTriangle = function (px, py) {
    var r = this.getPlotRect();
    var pts = this.getActivePoints();
    if (pts.length < 2) return null;
    var first = pts[0];
    var last = pts[pts.length - 1];

    // Bottom-left bottom triangle (black X clip)
    var bx = r.x + first.x * r.w;
    if (Math.abs(px - bx) <= 10 && py >= r.y + r.h && py <= r.y + r.h + 18) return 'bx';
    // Bottom-left left triangle (black Y lift)
    var by = r.y + (1 - first.y) * r.h;
    if (Math.abs(py - by) <= 10 && px >= r.x - 18 && px <= r.x) return 'by';
    // Top-right top triangle (white X clip)
    var wx = r.x + last.x * r.w;
    if (Math.abs(px - wx) <= 10 && py >= r.y - 16 && py <= r.y) return 'wx';
    // Top-right right triangle (white Y limit)
    var wy = r.y + (1 - last.y) * r.h;
    if (Math.abs(py - wy) <= 10 && px >= r.x + r.w && px <= r.x + r.w + 16) return 'wy';

    return null;
  };

  CurveCanvas.prototype._findHitPoint = function (px, py) {
    var pts = this.getActivePoints();
    var hitRadius = 9;
    var bestIdx = -1;
    var bestDist = Infinity;

    for (var i = 0; i < pts.length; i++) {
      var p = this.normToPx(pts[i].x, pts[i].y);
      var d = Math.hypot(px - p.x, py - p.y);
      if (d <= hitRadius && d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    return bestIdx;
  };

  CurveCanvas.prototype._getPointerPos = function (e) {
    var rect = this.canvas.getBoundingClientRect();
    return {
      x: e.clientX - rect.left,
      y: e.clientY - rect.top
    };
  };

  CurveCanvas.prototype._snapVal = function (v, forceSnap) {
    if (!this.snap5 && !forceSnap) return v;
    return Math.round(v * 20) / 20;
  };

  CurveCanvas.prototype._bindEvents = function () {
    var self = this;

    this.canvas.addEventListener('mousedown', function (e) {
      if (e.button !== 0) return;
      e.preventDefault();
      self.canvas.focus();
      var pos = self._getPointerPos(e);
      var pts = self.getActivePoints();

      // 1. Check corner triangle handles first
      var triHit = self._hitCornerTriangle(pos.x, pos.y);
      if (triHit) {
        self.dragMode = triHit;
        self.draggingIndex = (triHit === 'bx' || triHit === 'by') ? 0 : pts.length - 1;
        self.selectedIndex = self.draggingIndex;
        self.onDragState(true, pts[self.draggingIndex]);
        self.render();
        self._emitSelected();
        return;
      }

      // 2. Check existing control points
      var hit = self._findHitPoint(pos.x, pos.y);
      if (hit !== -1) {
        self.dragMode = 'point';
        self.selectedIndex = hit;
        self.draggingIndex = hit;
        self.onDragState(true, pts[hit]);
        self.render();
        self._emitSelected();
        return;
      }

      // 3. Only add new points when clicking inside the white graph rect
      var r = self.getPlotRect();
      if (pos.x < r.x || pos.x > r.x + r.w || pos.y < r.y || pos.y > r.y + r.h) return;

      var norm = self.pxToNorm(pos.x, pos.y);
      var nx = TintaMath.clamp(self._snapVal(norm.x, e.shiftKey), 0.01, 0.99);
      var ny = TintaMath.clamp(self._snapVal(norm.y, e.shiftKey), 0, 1);

      for (var i = 0; i < pts.length; i++) {
        if (Math.abs(pts[i].x - nx) < 0.015) {
          self.dragMode = 'point';
          self.selectedIndex = i;
          self.draggingIndex = i;
          self.onDragState(true, pts[i]);
          self.render();
          self._emitSelected();
          return;
        }
      }

      pts.push({ x: nx, y: ny });
      pts.sort(function (a, b) {
        return a.x - b.x;
      });

      var newIdx = 0;
      for (var j = 0; j < pts.length; j++) {
        if (pts[j].x === nx && pts[j].y === ny) {
          newIdx = j;
          break;
        }
      }
      self.dragMode = 'point';
      self.selectedIndex = newIdx;
      self.draggingIndex = newIdx;
      self.onDragState(true, pts[newIdx]);
      self.onChange(self.curves);
      self.render();
      self._emitSelected();
    });

    window.addEventListener('mousemove', function (e) {
      var pos = self._getPointerPos(e);
      if (self.draggingIndex === -1) {
        // Only update hover cursor when mouse is over canvas
        if (pos.x < 0 || pos.x > self.size || pos.y < 0 || pos.y > self.size) return;
        var tri = self._hitCornerTriangle(pos.x, pos.y);
        if (tri) {
          self.canvas.style.cursor = (tri === 'bx' || tri === 'wx') ? 'ew-resize' : 'ns-resize';
          return;
        }
        var hit = self._findHitPoint(pos.x, pos.y);
        if (hit !== self.hoverIndex) {
          self.hoverIndex = hit;
          self.render();
        }
        self.canvas.style.cursor = hit !== -1 ? 'grab' : 'crosshair';
        return;
      }

      self.canvas.style.cursor = 'grabbing';
      var pts = self.getActivePoints();
      var idx = self.draggingIndex;
      var norm = self.pxToNorm(pos.x, pos.y);
      var isEndpoint = idx === 0 || idx === pts.length - 1;

      if (self.dragMode === 'bx') {
        var maxBx = pts.length > 1 ? pts[1].x - 0.02 : 0.98;
        pts[0].x = TintaMath.clamp(self._snapVal(norm.x, e.shiftKey), 0, maxBx);
      } else if (self.dragMode === 'by') {
        pts[0].y = TintaMath.clamp(self._snapVal(norm.y, e.shiftKey), 0, 1);
      } else if (self.dragMode === 'wx') {
        var minWx = pts.length > 1 ? pts[pts.length - 2].x + 0.02 : 0.02;
        pts[pts.length - 1].x = TintaMath.clamp(self._snapVal(norm.x, e.shiftKey), minWx, 1);
      } else if (self.dragMode === 'wy') {
        pts[pts.length - 1].y = TintaMath.clamp(self._snapVal(norm.y, e.shiftKey), 0, 1);
      } else {
        if (!isEndpoint && (norm.x < -0.18 || norm.x > 1.18 || norm.y < -0.18 || norm.y > 1.18)) {
          pts.splice(idx, 1);
          self.draggingIndex = -1;
          self.selectedIndex = Math.max(0, idx - 1);
          self.onDragState(false, null);
          self.render();
          self._emitSelected();
          self.onChange(self.curves);
          return;
        }

        var minX = idx === 0 ? 0 : pts[idx - 1].x + 0.01;
        var maxX = idx === pts.length - 1 ? 1 : pts[idx + 1].x - 0.01;
        pts[idx].x = TintaMath.clamp(self._snapVal(norm.x, e.shiftKey), minX, maxX);
        pts[idx].y = TintaMath.clamp(self._snapVal(norm.y, e.shiftKey), 0, 1);
      }

      self.onDragState(true, pts[idx]);
      self.render();
      self._emitSelected();
      self.onChange(self.curves);
    });

    window.addEventListener('mouseup', function () {
      if (self.draggingIndex !== -1) {
        self.draggingIndex = -1;
        self.dragMode = 'point';
        self.canvas.style.cursor = 'crosshair';
        self.onDragState(false, null);
        self.render();
      }
    });

    this.canvas.addEventListener('dblclick', function (e) {
      var pos = self._getPointerPos(e);
      var hit = self._findHitPoint(pos.x, pos.y);
      if (hit > 0 && hit < self.getActivePoints().length - 1) {
        self.selectedIndex = hit;
        self.deleteSelectedPoint();
      }
    });

    this.canvas.addEventListener('keydown', function (e) {
      if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        self.deleteSelectedPoint();
        return;
      }
      var step = e.shiftKey || self.snap5 ? 0.05 : 0.01;
      var pts = self.getActivePoints();
      var idx = self.selectedIndex >= 0 ? self.selectedIndex : 0;
      var pt = pts[idx];
      if (!pt) return;

      if (e.key === 'ArrowUp') {
        e.preventDefault();
        self.updateSelectedPoint(pt.x, pt.y + step);
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        self.updateSelectedPoint(pt.x, pt.y - step);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        self.updateSelectedPoint(pt.x + step, pt.y);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        self.updateSelectedPoint(pt.x - step, pt.y);
      }
    });

    window.addEventListener('resize', function () {
      self.resize();
    });
  };

  CurveCanvas.prototype._getTriColor = function () {
    var cs = getComputedStyle(document.documentElement);
    return cs.getPropertyValue('--ai-tri').trim() || '#c8c8c8';
  };

  CurveCanvas.prototype.render = function () {
    var ctx = this.ctx;
    var r = this.getPlotRect();

    ctx.clearRect(0, 0, this.size, this.size);

    // 1. Pure white graph surface (exact match to Illustrator Tone Curve reference)
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(r.x, r.y, r.w, r.h);

    // 2. Subtle histogram backdrop inside white graph
    if (this.showHistogram) {
      this._drawHistogram(ctx, r);
    }

    // 3. Crisp 4x4 light-gray grid lines
    ctx.strokeStyle = '#dcdcdc';
    ctx.lineWidth = 1;
    ctx.beginPath();
    var divs = this.gridDivisions;
    for (var i = 1; i < divs; i++) {
      var gx = Math.round(r.x + (r.w * i) / divs) + 0.5;
      var gy = Math.round(r.y + (r.h * i) / divs) + 0.5;
      ctx.moveTo(gx, r.y);
      ctx.lineTo(gx, r.y + r.h);
      ctx.moveTo(r.x, gy);
      ctx.lineTo(r.x + r.w, gy);
    }
    ctx.stroke();

    // 4. Identity diagonal line
    ctx.save();
    ctx.strokeStyle = '#c2c2c2';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(r.x, r.y + r.h);
    ctx.lineTo(r.x + r.w, r.y);
    ctx.stroke();
    ctx.restore();

    // 5. Inactive channel overlay curves (clipped cleanly inside the white plot)
    ctx.save();
    ctx.beginPath();
    ctx.rect(r.x, r.y, r.w, r.h);
    ctx.clip();

    var channelKeys = this.colorMode === 'RGB' ? ['r', 'g', 'b', 'master'] : ['c', 'm', 'y', 'k', 'master'];
    if (this.showAllChannels) {
      for (var c = 0; c < channelKeys.length; c++) {
        var key = channelKeys[c];
        if (key === this.activeChannel) continue;
        var pts = this.curves[key];
        if (!pts || TintaMath.isIdentityCurve(pts)) continue;
        this._drawCurvePath(ctx, r, pts, CHANNEL_COLORS[key] || '#444444', 1.25, 0.72);
      }
    }

    // 6. Active curve
    var activePts = this.getActivePoints();
    var activeColor = CHANNEL_COLORS[this.activeChannel] || '#343434';
    this._drawCurvePath(ctx, r, activePts, activeColor, 1.45, 1.0);
    ctx.restore();

    // 7. Interior control points (Illustrator's iconic small blue square anchors!)
    for (var p = 1; p < activePts.length - 1; p++) {
      var pt = this.normToPx(activePts[p].x, activePts[p].y);
      var isSelected = p === this.selectedIndex;
      var isHovered = p === this.hoverIndex;
      var sq = isSelected || isHovered ? 6 : 5;
      var half = sq / 2;

      ctx.fillStyle = '#1b85ba';
      ctx.fillRect(Math.round(pt.x - half), Math.round(pt.y - half), sq, sq);
      if (isSelected) {
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1;
        ctx.strokeRect(Math.round(pt.x - half) - 0.5, Math.round(pt.y - half) - 0.5, sq + 1, sq + 1);
      }
    }

    // 8. X & Y Channel Gradient Axis Bars (4px strips showing dark↔light / 0%↔100% ink)
    this._drawAxisRamps(ctx, r);

    // 9. Corner clipping double-triangles outside the white square (exact reference look)
    this._drawCornerTriangles(ctx, r, activePts);
  };

  CurveCanvas.prototype._drawAxisRamps = function (ctx, r) {
    var modeRamps = CHANNEL_RAMPS[this.colorMode] || CHANNEL_RAMPS.CMYK;
    var pair = modeRamps[this.activeChannel] || modeRamps.master;
    var t = this.axisThickness;

    // Bottom X-axis ramp (left = 0, right = 1)
    var gx = ctx.createLinearGradient(r.x, 0, r.x + r.w, 0);
    gx.addColorStop(0, pair[0]);
    gx.addColorStop(1, pair[1]);
    ctx.fillStyle = gx;
    ctx.fillRect(r.x, r.y + r.h + 1, r.w, t);

    // Left Y-axis ramp (bottom = 0, top = 1)
    var gy = ctx.createLinearGradient(0, r.y + r.h, 0, r.y);
    gy.addColorStop(0, pair[0]);
    gy.addColorStop(1, pair[1]);
    ctx.fillStyle = gy;
    ctx.fillRect(r.x - 1 - t, r.y, t, r.h);

    // Hairline border around white plot
    ctx.strokeStyle = 'rgba(0,0,0,0.22)';
    ctx.lineWidth = 1;
    ctx.strokeRect(r.x - 0.5, r.y - 0.5, r.w + 1, r.h + 1);
  };

  CurveCanvas.prototype._drawHistogram = function (ctx, r) {
    if (!this.histogram) return;
    var bins = this.histogram[this.activeChannel] || this.histogram.master;
    if (!bins || bins.length === 0) return;

    var maxVal = 0;
    for (var i = 0; i < bins.length; i++) {
      if (bins[i] > maxVal) maxVal = bins[i];
    }
    if (maxVal === 0) return;

    var col = CHANNEL_COLORS[this.activeChannel] || '#888888';
    ctx.save();
    ctx.globalAlpha = 0.09;
    ctx.fillStyle = col;
    ctx.beginPath();
    ctx.moveTo(r.x, r.y + r.h);

    var step = r.w / (bins.length - 1);
    for (var j = 0; j < bins.length; j++) {
      var normH = Math.log(1 + bins[j] * 4) / Math.log(1 + maxVal * 4);
      ctx.lineTo(r.x + j * step, r.y + r.h - normH * (r.h * 0.65));
    }

    ctx.lineTo(r.x + r.w, r.y + r.h);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  };

  CurveCanvas.prototype._drawCurvePath = function (ctx, r, points, color, width, alpha) {
    var evalFn = TintaMath.createEvaluator(points, this.interpolation);
    var samples = 200;

    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.lineJoin = this.snap5 ? 'miter' : 'round';
    ctx.lineCap = 'round';
    ctx.beginPath();

    for (var i = 0; i <= samples; i++) {
      var nx = i / samples;
      var ny = evalFn(nx);
      if (this.snap5) {
        ny = TintaMath.quantize5(ny);
      }
      var px = r.x + nx * r.w;
      var py = r.y + (1 - ny) * r.h;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.stroke();
    ctx.restore();
  };

  CurveCanvas.prototype._drawCornerTriangles = function (ctx, r, pts) {
    if (!pts || pts.length < 2) return;
    var first = pts[0];
    var last = pts[pts.length - 1];
    var triLen = 10;
    var triHalf = 4;
    var gap = this.axisThickness + 2;

    ctx.save();
    ctx.fillStyle = this._getTriColor();

    // Bottom-left bottom triangle (points UP toward black input x)
    var bx = r.x + first.x * r.w;
    ctx.beginPath();
    ctx.moveTo(bx, r.y + r.h + gap);
    ctx.lineTo(bx - triHalf, r.y + r.h + gap + triLen);
    ctx.lineTo(bx + triHalf, r.y + r.h + gap + triLen);
    ctx.closePath();
    ctx.fill();

    // Bottom-left left triangle (points RIGHT toward black output y)
    var by = r.y + (1 - first.y) * r.h;
    ctx.beginPath();
    ctx.moveTo(r.x - gap, by);
    ctx.lineTo(r.x - gap - triLen, by - triHalf);
    ctx.lineTo(r.x - gap - triLen, by + triHalf);
    ctx.closePath();
    ctx.fill();

    // Top-right top triangle (points DOWN toward white input x)
    var wx = r.x + last.x * r.w;
    ctx.beginPath();
    ctx.moveTo(wx, r.y - 2);
    ctx.lineTo(wx - triHalf, r.y - 2 - triLen);
    ctx.lineTo(wx + triHalf, r.y - 2 - triLen);
    ctx.closePath();
    ctx.fill();

    // Top-right right triangle (points LEFT toward white output y)
    var wy = r.y + (1 - last.y) * r.h;
    ctx.beginPath();
    ctx.moveTo(r.x + r.w + 2, wy);
    ctx.lineTo(r.x + r.w + 2 + triLen, wy - triHalf);
    ctx.lineTo(r.x + r.w + 2 + triLen, wy + triHalf);
    ctx.closePath();
    ctx.fill();

    ctx.restore();
  };

  root.CurveCanvas = CurveCanvas;
})(typeof window !== 'undefined' ? window : this);
