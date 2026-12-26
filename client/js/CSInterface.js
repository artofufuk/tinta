/**
 * Minimal Adobe CEP CSInterface + CSEvent bridge for Tinta multi-panel studio.
 */
(function (root) {
  'use strict';

  function CSEvent(type, scope, appId, extensionId) {
    this.type = type;
    this.scope = scope || 'APPLICATION';
    this.appId = appId || '';
    this.extensionId = extensionId || '';
    this.data = '';
  }

  function CSInterface() {
    this.isCEP = typeof window !== 'undefined' && typeof window.__adobe_cep__ !== 'undefined';
  }

  CSInterface.THEME_COLOR_CHANGED_EVENT = 'com.adobe.csxs.events.ThemeColorChanged';

  CSInterface.prototype.evalScript = function (script, callback) {
    if (!this.isCEP) {
      if (callback) callback('');
      return;
    }
    window.__adobe_cep__.evalScript(script, callback || function () {});
  };

  CSInterface.prototype.getHostEnvironment = function () {
    if (!this.isCEP) return null;
    try {
      return JSON.parse(window.__adobe_cep__.getHostEnvironment());
    } catch (e) {
      return null;
    }
  };

  CSInterface.prototype.addEventListener = function (type, listener, obj) {
    if (!this.isCEP) return;
    window.__adobe_cep__.addEventListener(type, listener, obj);
  };

  CSInterface.prototype.removeEventListener = function (type, listener, obj) {
    if (!this.isCEP) return;
    window.__adobe_cep__.removeEventListener(type, listener, obj);
  };

  CSInterface.prototype.dispatchEvent = function (event) {
    if (!this.isCEP) return;
    if (typeof event.data === 'object') {
      event.data = JSON.stringify(event.data);
    }
    window.__adobe_cep__.dispatchEvent(event);
  };

  CSInterface.prototype.requestOpenExtension = function (extensionId, params) {
    if (!this.isCEP) return;
    window.__adobe_cep__.requestOpenExtension(extensionId, params || '');
  };

  CSInterface.prototype.resizeContent = function (width, height) {
    if (this.isCEP && window.__adobe_cep__ && window.__adobe_cep__.resizeContent) {
      try {
        window.__adobe_cep__.resizeContent(Math.round(width), Math.round(height));
      } catch (e) {}
    }
  };

  root.CSEvent = CSEvent;
  root.CSInterface = CSInterface;
})(typeof window !== 'undefined' ? window : this);
