/**
 * bridge.js — ISOLATED world.
 * Слушает postMessage от interceptor.js, копит товары (дедуп по id),
 * пишет сессию в chrome.storage.local и гоняет счётчик в бейдж через background.js.
 */
(function () {
  'use strict';

  if (window.__MPX_BRIDGE__) return;
  window.__MPX_BRIDGE__ = true;

  var TAG = 'MPX_CAPTURE_V1';
  var SESSION_KEY = 'mpx:session:v1';
  var ARCHIVE_KEY = 'mpx:archive:v1';
  var ID_FIELD = 'id';
  var MAX_ROWS = 30000;
  var MAX_ENDPOINTS = 60;
  var MAX_ARCHIVE = 6;
  var FLUSH_MS = 700;

  var state = null;
  var pendingFlush = null;
  var lastBadge = -1;

  function blank(key) {
    return {
      version: 2,
      sessionKey: key || null,
      path: null,
      d1: null,
      d2: null,
      startedAt: Date.now(),
      updatedAt: Date.now(),
      idField: ID_FIELD,
      rows: new Map(),
      order: [],
      endpoints: [],
      lastEp: null,
      activeRequestId: null,
      apiTotal: null,
      keyStats: [],
      keyStatsTotal: 0,
      containerPath: null,
      sellers: null,
      rawRows: 0,
      replaced: 0,
      noId: 0,
      truncated: false,
      warnings: [],
      flushFailed: false
    };
  }

  function warn(msg) {
    if (!state) return;
    if (state.warnings.indexOf(msg) === -1) state.warnings.push(msg);
  }

  function log() {
    try {
      if (window.__MPX_DEBUG || (window.localStorage && window.localStorage.getItem('mpx_debug'))) {
        console.debug.apply(console, ['[MPX bridge]'].concat([].slice.call(arguments)));
      }
    } catch (e) {}
  }

  /* ------------------------------------------------------- товар и сессия */

  /** id = nmID артикула (подтверждено sample.json: url = /catalog/<id>/detail.aspx). */
  function productId(row) {
    var v = row[ID_FIELD];
    if (v === null || v === undefined || v === '' || typeof v === 'object') return null;
    return String(v);
  }

  function freshMerge(prev, next) {
    var out = {};
    Object.keys(prev).forEach(function (k) { out[k] = prev[k]; });
    Object.keys(next).forEach(function (k) {
      var v = next[k];
      if (v !== undefined && v !== null) out[k] = v;
      else if (out[k] === undefined || out[k] === null) out[k] = v;
    });
    return out;
  }

  /** 2026-10-16, 16.10.2026, 16/10/2026 → одна и та же дата: формат не должен плодить сессии. */
  function normDate(v) {
    if (v === null || v === undefined || v === '') return null;
    var s = String(v).trim();
    var dmy = s.match(/^(\d{1,2})[.\/](\d{1,2})[.\/](\d{4})$/);
    if (dmy) return dmy[3] + '-' + dmy[2].padStart(2, '0') + '-' + dmy[1].padStart(2, '0');
    var ymd = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
    return ymd ? ymd[0] : s;
  }

  /** Ключ сессии = селлер + период. Без хотя бы path — это не товарная сессия. */
  function sessionKeyOf(p) {
    if (!p) return null;
    var path = p.path || p.supplierId || p.sellerId || p.supplier || null;
    var d1 = normDate(p.d1);
    var d2 = normDate(p.d2);
    if (!path && !d1 && !d2) return null;
    return (path || '?') + '|' + (d1 || '?') + '|' + (d2 || '?');
  }

  /**
   * Смена path/d1/d2 ⇒ старая сессия уходит в архив, массив товаров обнуляется полностью.
   * reset=false (для sellers/endpoint) — сессию не трогаем, только дописываем эндпоинт.
   */
  function ensureSession(p, reset) {
    var key = sessionKeyOf(p);
    if (!reset) {
      if (!state) state = blank(key);
      return key;
    }
    key = key || 'unknown';
    if (state && state.sessionKey === key) return key;
    if (state && state.rows.size > 0) archive();
    state = blank(key);
    log('session reset →', key);
    return key;
  }

  function applyParams(p) {
    if (!state || !p) return;
    if (p.path || p.supplierId || p.sellerId) state.path = p.path || String(p.supplierId || p.sellerId);
    if (p.d1) state.d1 = normDate(p.d1);
    if (p.d2) state.d2 = normDate(p.d2);
  }

  /* ------------------------------------------------------------ pruning */

  function prune(obj, depth, maxArr) {
    if (obj === null || typeof obj !== 'object') {
      return typeof obj === 'string' && obj.length > 4000 ? obj.slice(0, 4000) + '…' : obj;
    }
    if (Array.isArray(obj)) {
      return obj.slice(0, maxArr).map(function (v) { return prune(v, depth + 1, maxArr); });
    }
    if (depth >= 4) return '[object]';
    var out = {};
    Object.keys(obj).slice(0, 120).forEach(function (k) {
      out[k] = prune(obj[k], depth + 1, maxArr);
    });
    return out;
  }

  /* ------------------------------------------------------------- merging */

  /**
   * Дедуп СТРОГО по id: артикул всегда занимает одну строку Map, повторный ответ
   * перезаписывает её свежей версией. Hash-запасного варианта нет намеренно — он и плодил
   * «N строк на один артикул» при перезапросах страницы.
   */
  function mergeRows(list) {
    var added = 0;
    for (var i = 0; i < list.length; i++) {
      var row = list[i];
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
      state.rawRows++;
      var id = productId(row);
      if (!id) {
        state.noId++;
        warn('Часть строк без артикула пропущена: это не таблица товаров.');
        continue;
      }
      if (state.rows.size >= MAX_ROWS) {
        state.truncated = true;
        warn('Слишком большая выборка: сохранено только первые ' + MAX_ROWS + ' товаров.');
        break;
      }
      var prev = state.rows.get(id);
      if (prev) {
        state.rows.set(id, freshMerge(prev, row));
        state.replaced++;
      } else {
        state.rows.set(id, row);
        state.order.push(id);
        added++;
      }
    }
    return added;
  }

  /** Группируем запросы по «логическому» эндпоинту: чанки пагинации — одна строка в списке. */
  function groupKey(e) {
    return [
      e.kind,
      e.pathname || e.url,
      (e.params && e.params.path) || '',
      normDate(e.params && e.params.d1) || '',
      normDate(e.params && e.params.d2) || ''
    ].join('|');
  }

  function touchEndpoints(entry) {
    var found = null;
    for (var i = 0; i < state.endpoints.length; i++) {
      if (groupKey(state.endpoints[i]) === groupKey(entry)) { found = state.endpoints[i]; break; }
    }
    if (found) {
      found.hits = (found.hits || 1) + 1;
      found.lastTs = entry.ts;
      if (entry.rowCount) found.rowCount = (found.rowCount || 0) + entry.rowCount;
      if (entry.total !== undefined && entry.total !== null) found.total = entry.total;
      if (entry.containerPath) found.containerPath = entry.containerPath;
      found.url = entry.url;
      if (entry.params && entry.params.pagination) found.paginations = (found.paginations || 0) + 1;
    } else {
      entry.hits = 1;
      state.endpoints.push(entry);
      found = entry;
      if (state.endpoints.length > MAX_ENDPOINTS) state.endpoints.splice(0, state.endpoints.length - MAX_ENDPOINTS);
    }
    return found;
  }

  function archive() {
    var summary = {
      sessionKey: state.sessionKey,
      path: state.path,
      d1: state.d1,
      d2: state.d2,
      rows: state.rows.size,
      capturedAt: state.updatedAt,
      keys: (state.keyStats || []).slice(0, 80).map(function (k) { return k.key; })
    };
    chrome.storage.local.get([ARCHIVE_KEY], function (res) {
      var list = (res && res[ARCHIVE_KEY]) || [];
      list = list.filter(function (s) { return s.sessionKey !== summary.sessionKey; });
      list.unshift(summary);
      chrome.storage.local.set(makeObj(ARCHIVE_KEY, list.slice(0, MAX_ARCHIVE)));
    });
  }

  /* ------------------------------------------------------------ persistence */

  function makeObj(k, v) {
    var o = {};
    o[k] = v;
    return o;
  }

  function serialize() {
    return {
      version: 2,
      sessionKey: state.sessionKey,
      path: state.path,
      d1: state.d1,
      d2: state.d2,
      startedAt: state.startedAt,
      updatedAt: Date.now(),
      href: window.location.href,
      idKey: state.idField,
      idKeyMode: 'strict',
      rowCount: state.rows.size,
      rawRows: state.rawRows,
      replaced: state.replaced,
      noId: state.noId,
      apiTotal: state.apiTotal,
      containerPath: state.containerPath,
      keyStats: state.keyStats,
      keyStatsTotal: state.keyStatsTotal,
      endpoints: state.endpoints,
      sellers: state.sellers,
      truncated: state.truncated,
      warnings: state.warnings,
      rows: Array.from(state.rows.values())
    };
  }

  function flush(now) {
    if (!state) return;
    if (pendingFlush) {
      clearTimeout(pendingFlush);
      pendingFlush = null;
    }
    var payload = makeObj(SESSION_KEY, serialize());
    try {
      chrome.storage.local.set(payload, function () {
        if (chrome.runtime.lastError) {
          log('storage failed', chrome.runtime.lastError.message);
          state.flushFailed = true;
          warn('Браузер не смог сохранить выборку: ' + chrome.runtime.lastError.message + ' Товары остались на открытой вкладке — скачайте CSV с неё.');
          try {
            var meta = payload[SESSION_KEY];
            meta.rows = [];
            meta.rowsKeptIn = 'memory';
            chrome.storage.local.set(makeObj(SESSION_KEY, meta));
          } catch (e) {}
        } else {
          state.flushFailed = false;
        }
      });
    } catch (e) {
      state.flushFailed = true;
    }
    sendBadge();
    if (!now) scheduleFlush();
  }

  function scheduleFlush() {
    if (pendingFlush) return;
    pendingFlush = setTimeout(function () {
      pendingFlush = null;
      flush(true);
    }, FLUSH_MS);
  }

  function sendBadge() {
    var n = state ? state.rows.size : 0;
    if (n === lastBadge) return;
    lastBadge = n;
    try {
      chrome.runtime.sendMessage({ type: 'mpx:badge', count: n });
    } catch (e) {}
  }

  /* --------------------------------------------------------------- router */

  function onMessage(ev) {
    var d = ev && ev.data;
    if (!d || d.tag !== TAG) return;

    try {
      if (d.kind === 'hello') {
        log('interceptor alive');
        return;
      }

      if (d.kind === 'sellers' || d.kind === 'endpoint') {
        var fresh = !state;
        ensureSession(d.params, false);
        if (!state.sessionKey) state.sessionKey = 'unknown';
        if (fresh) applyParams(d.params);
        if (d.rejectReason) warn(d.rejectReason);
        if (d.kind === 'sellers') state.sellers = prune(d.payload, 0, 12);
        touchEndpoints({
          url: d.url,
          pathname: d.pathname,
          kind: d.kind,
          params: d.params,
          rowCount: d.rowCount || 0,
          containerPath: d.containerPath,
          topKeys: d.topKeys,
          hits: 1,
          ts: d.ts
        });
        scheduleFlush();
        return;
      }

      /* Товарная таблица: ключ сессии менялся ⇒ массив обнуляется целиком. */
      if (d.kind === 'items') {
        ensureSession(d.params, true);
        applyParams(d.params);
        state.activeRequestId = d.requestId || null;
        state.keyStats = (d.keyStats && d.keyStats.keys) || [];
        state.keyStatsTotal = (d.keyStats && d.keyStats.total) || 0;
        state.containerPath = d.containerPath;
        if (d.total !== null && d.total !== undefined) state.apiTotal = d.total;
        state.lastEp = touchEndpoints({
          url: d.url,
          pathname: d.pathname,
          kind: 'items',
          method: d.method,
          params: d.params,
          rowCount: d.rowCount,
          total: d.total,
          containerPath: d.containerPath,
          status: d.status,
          bytes: d.bytes,
          hits: 1,
          ts: d.ts
        });
        if (!d.rowCount) warn('MPStats вернул ответ без списка товаров — обновите страницу (F5).');
        scheduleFlush();
        return;
      }

      if (d.kind === 'items-chunk') {
        if (!state) { warn('Данные пришли в неположенном порядке — обновите страницу (F5).'); return; }
        if (d.requestId && d.requestId !== state.activeRequestId) {
          log('stale chunk ignored', d.requestId, state.activeRequestId);
          return;
        }
        var added = mergeRows(d.rows || []);
        if (state.lastEp) state.lastEp.added = (state.lastEp.added || 0) + added;
        log('chunk', (d.rows || []).length, 'added', added, 'total', state.rows.size);
        scheduleFlush();
        return;
      }
    } catch (e) {
      log('message failed', e);
    }
  }

  window.addEventListener('message', onMessage);

  /* ------------------------------------------------------ runtime messages */

  chrome.runtime.onMessage.addListener(function (req, sender, respond) {
    if (!req || !req.type) return;
    if (req.type === 'mpx:ping') {
      respond({ ok: true, rows: state ? state.rows.size : 0, sessionKey: state ? state.sessionKey : null });
      return true;
    }
    if (req.type === 'mpx:getRows') {
      respond({
        ok: true,
        rows: state ? Array.from(state.rows.values()) : [],
        rawRows: state ? state.rawRows : 0,
        replaced: state ? state.replaced : 0,
        noId: state ? state.noId : 0
      });
      return true;
    }
    if (req.type === 'mpx:clear') {
      state = null;
      lastBadge = -1;
      try {
        chrome.storage.local.remove([SESSION_KEY]);
        chrome.runtime.sendMessage({ type: 'mpx:badge', count: 0 });
      } catch (e) {}
      respond({ ok: true });
      return true;
    }
  });

  window.addEventListener('pagehide', function () { flush(true); });
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden') flush(true);
  });

  log('bridge installed');
})();
