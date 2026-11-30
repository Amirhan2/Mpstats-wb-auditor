/**
 * interceptor.js — MAIN world.
 * Патчит fetch + XHR и постит перехваченные JSON-ответы MPStats в ISOLATED world (bridge.js).
 * Никаких chrome.* API здесь нет и быть не может: MAIN world их не видит.
 */
(function () {
  'use strict';

  if (window.__MPX_INTERCEPTED__) return;
  window.__MPX_INTERCEPTED__ = true;

  var TAG = 'MPX_CAPTURE_V1';
  var SELLER_BASE = '/api/analytics/v1/wb/seller';
  var ROWS_PER_CHUNK = 100;
  var seq = 0;
  function post(payload) {
    try {
      payload.tag = TAG;
      payload.ts = Date.now();
      window.postMessage(payload, window.location.origin || '*');
    } catch (e) {
      debug('post failed', e);
    }
  }

  function debugEnabled() {
    try {
      return !!(window.__MPX_DEBUG || window.localStorage.getItem('mpx_debug'));
    } catch (e) {
      return false;
    }
  }

  function debug() {
    try {
      if (debugEnabled()) console.debug.apply(console, ['[MPX]'].concat([].slice.call(arguments)));
    } catch (e) {}
  }

  /* ---------------------------------------------------------------- helpers */

  function isObj(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
  }

  function absUrl(raw) {
    if (!raw) return null;
    try {
      if (typeof raw === 'string') return new URL(raw, window.location.href);
      if (raw instanceof URL) return raw;
      if (typeof raw.href === 'string') return new URL(raw.href, window.location.href);
    } catch (e) {}
    return null;
  }

  /**
   * items | sellers | endpoint | null
   * В массив товаров попадает ТОЛЬКО таблица /api/analytics/v1/wb/seller/items.
   * Склады, поисковые слова, размеры, статистика и прочие /wb/seller/* идут как
   * «endpoint»: они видны в popup списком, но их строки никогда не смешиваются с товарами.
   */
  var ITEMS_PATH = /\/wb\/seller\/items\/?$/i;
  var SELLERS_PATH = /\/wb\/seller\/sellers?\/?$/i;

  function classify(url) {
    if (!url) return null;
    if (!/^mpstats\.io$/i.test(url.hostname.replace(/^www\./i, ''))) return null;
    var p = url.pathname;
    if (p.indexOf(SELLER_BASE) === -1 && p.indexOf('/wb/seller') === -1) return null;
    if (ITEMS_PATH.test(p)) return 'items';
    if (SELLERS_PATH.test(p)) return 'sellers';
    return 'endpoint';
  }

  var PARAM_KEYS = ['path', 'd1', 'd2', 'period', 'pagination', 'sorting', 'filters'];

  function extractParams(url, reqBody) {
    var out = {};
    try {
      url.searchParams.forEach(function (v, k) {
        if (PARAM_KEYS.indexOf(k) !== -1) out[k] = v;
        else if (/^(seller|supplier)/i.test(k)) out[k] = v;
      });
    } catch (e) {}

    if (reqBody != null) {
      var parsed = null;
      try {
        if (typeof reqBody === 'string') {
          var t = reqBody.trim();
          parsed = t.charAt(0) === '{' || t.charAt(0) === '[' ? JSON.parse(t) : Object.fromEntries(new URLSearchParams(t));
        } else if (reqBody instanceof URLSearchParams) {
          parsed = Object.fromEntries(reqBody.entries());
        } else if (isObj(reqBody)) {
          parsed = reqBody;
        }
      } catch (e) {
        parsed = null;
      }
      if (isObj(parsed)) {
        PARAM_KEYS.forEach(function (k) {
          if (out[k] === undefined && parsed[k] !== undefined && typeof parsed[k] !== 'object') out[k] = String(parsed[k]);
        });
      }
    }
    return out;
  }

  var PREFERRED_ARRAY_KEYS = ['items', 'result', 'data', 'rows', 'list', 'records', 'products', 'content', 'values', 'cells'];

  /** Ищем самый крупный массив объектов внутри произвольного JSON. */
  function pickRows(json) {
    if (Array.isArray(json)) return { rows: json, containerPath: '[root]' };
    var best = null;
    (function visit(node, path, depth) {
      if (node === null || typeof node !== 'object' || depth > 5) return;
      if (Array.isArray(node)) {
        var objCount = 0;
        for (var i = 0; i < node.length; i++) if (isObj(node[i])) objCount++;
        if (objCount > 0) {
          var lastKey = (path.split('.').pop() || '').replace('[]', '');
          var score = objCount * (PREFERRED_ARRAY_KEYS.indexOf(lastKey) !== -1 ? 3 : 1);
          if (!best || score > best.score) best = { score: score, rows: node, containerPath: path };
        }
        for (var j = 0; j < Math.min(node.length, 4); j++) visit(node[j], path + '[]', depth + 1);
        return;
      }
      Object.keys(node).forEach(function (k) {
        visit(node[k], path ? path + '.' + k : k, depth + 1);
      });
    })(json, '', 0);
    return best ? { rows: best.rows, containerPath: best.containerPath } : { rows: [], containerPath: null };
  }

  var TOTAL_KEYS = /^(total|totalCount|totalRows|found|foundCount|rowsCount|itemsCount|count|size)$/i;

  function pickTotal(json) {
    var found = null;
    (function visit(node, depth) {
      if (found !== null || node === null || typeof node !== 'object' || depth > 4) return;
      if (Array.isArray(node)) return;
      Object.keys(node).forEach(function (k) {
        if (found !== null) return;
        var v = node[k];
        if (TOTAL_KEYS.test(k) && typeof v === 'number' && isFinite(v)) found = v;
        else if (isObj(v)) visit(v, depth + 1);
      });
    })(json, 0);
    return found;
  }

  /** Плоские пути ключей + краткая типизация: это и есть «схема», которую мы ещё не знаем. */
  function keyStats(rows, limit) {
    var stats = Object.create(null);
    var n = 0;
    for (var i = 0; i < rows.length && i < 60; i++) {
      if (!isObj(rows[i])) continue;
      n++;
      (function walk(obj, prefix, depth) {
        Object.keys(obj).forEach(function (k) {
          var v = obj[k];
          var path = prefix ? prefix + '.' + k : k;
          if (path.length > 120) return;
          var record = function (type) {
            var s = stats[path] || (stats[path] = { count: 0, types: Object.create(null), sample: undefined });
            s.count++;
            s.types[type] = (s.types[type] || 0) + 1;
            if (s.sample === undefined && v !== null && typeof v !== 'object') s.sample = String(v).slice(0, 60);
            if (type === 'array') s.sample = s.sample === undefined ? '[array]' : s.sample;
          };
          if (isObj(v) && depth < 3) walk(v, path, depth + 1); // контейнер не пишем — пишем листья
          else record(v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);
        });
      })(rows[i], '', 0);
    }
    var list = Object.keys(stats)
      .map(function (k) {
        return {
          key: k,
          coverage: n ? Math.round((stats[k].count / n) * 100) : 0,
          types: Object.keys(stats[k].types),
          sample: stats[k].sample
        };
      })
      .sort(function (a, b) {
        return b.coverage - a.coverage || a.key.localeCompare(b.key);
      });
    return { total: list.length, keys: list.slice(0, limit || 400), rowCount: n };
  }

  /** Товарная строка обязана нести скалярный id — на нём мост строит дедуп. */
  function hasId(rows) {
    var checked = Math.min(rows.length, 20);
    var withId = 0;
    for (var i = 0; i < checked; i++) {
      var v = rows[i].id;
      if (v !== null && v !== undefined && v !== '' && typeof v !== 'object') withId++;
    }
    return checked === 0 ? false : withId / checked >= 0.6;
  }

  /* -------------------------------------------------------------- emitting */

  function emit(kind, url, method, status, reqBody, text) {
    var json;
    try {
      json = JSON.parse(text);
    } catch (e) {
      debug('not json', url.href);
      return;
    }
    var params = extractParams(url, reqBody);
    var base = {
      method: method || 'GET',
      status: status,
      url: url.href,
      pathname: url.pathname,
      params: params,
      bytes: text ? text.length : 0
    };

    if (kind === 'sellers') {
      post(Object.assign({ kind: 'sellers' }, base, { payload: json }));
      return;
    }

    var picked = pickRows(json);
    var rows = picked.rows.filter(isObj);

    if (kind !== 'items' || !hasId(rows)) {
      post(
        Object.assign({ kind: 'endpoint' }, base, {
          rowCount: rows.length,
          containerPath: picked.containerPath,
          total: pickTotal(json),
          topKeys: Object.keys(json || {}).slice(0, 40),
          rejectReason: kind === 'items' ? 'Ответ /items пришёл без скалярного поля id — в массив товаров не записан.' : null
        })
      );
      return;
    }

    var id = 'r' + ++seq + '_' + Math.random().toString(36).slice(2, 8);
    var stats = keyStats(rows, 400);

    post(
      Object.assign({ kind: 'items', requestId: id, idField: 'id' }, base, {
        containerPath: picked.containerPath,
        total: pickTotal(json),
        rowCount: rows.length,
        chunkSize: ROWS_PER_CHUNK,
        chunkCount: Math.max(1, Math.ceil(rows.length / ROWS_PER_CHUNK)),
        keyStats: stats
      })
    );

    for (var i = 0; i < rows.length; i += ROWS_PER_CHUNK) {
      post({ kind: 'items-chunk', requestId: id, offset: i, rows: rows.slice(i, i + ROWS_PER_CHUNK) });
    }
    debug('items captured', rows.length, picked.containerPath);
  }

  /* ------------------------------------------------------------ fetch hook */

  var nativeFetch = window.fetch;
  if (typeof nativeFetch === 'function') {
    window.fetch = function (input, init) {
      var url = null;
      var kind = null;
      var reqBody = null;
      try {
        url = absUrl(typeof input === 'object' && input ? input.url || input : input);
        kind = classify(url);
        reqBody = init && init.body;
        if (!reqBody && typeof Request !== 'undefined' && input instanceof Request) reqBody = null;
      } catch (e) {}

      var promise = kind ? nativeFetch.apply(this, arguments) : nativeFetch.apply(this, arguments);
      if (!kind) return promise;

      return promise.then(function (res) {
        try {
          res
            .clone()
            .text()
            .then(function (text) {
              emit(kind, url, (init && init.method) || (input && input.method) || 'GET', res.status, reqBody, text);
            })
            .catch(function (e) {
              debug('clone/text failed', e);
            });
        } catch (e) {
          debug('fetch hook failed', e);
        }
        return res;
      });
    };
    try {
      window.fetch.toString = function () {
        return Function.prototype.toString.call(nativeFetch);
      };
    } catch (e) {}
  }

  /* ------------------------------------------------------------- XHR hook */

  var nativeOpen = XMLHttpRequest.prototype.open;
  var nativeSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url) {
    try {
      var u = absUrl(url);
      this.__mpx = { method: method, url: u, kind: classify(u) };
    } catch (e) {}
    return nativeOpen.apply(this, arguments);
  };

  XMLHttpRequest.prototype.send = function (body) {
    var ctx = this.__mpx;
    if (!ctx || !ctx.kind) return nativeSend.apply(this, arguments);

    var xhr = this;
    var finish = function () {
      try {
        var rt = xhr.responseType || '';
        var text = null;
        if (rt === '' || rt === 'text') text = xhr.responseText;
        else if (rt === 'json') text = xhr.response ? JSON.stringify(xhr.response) : null;
        else if (rt === 'arraybuffer') text = xhr.response ? new TextDecoder('utf-8').decode(xhr.response) : null;
        else if (rt === 'document') text = null;
        else if (rt === 'blob' && xhr.response && xhr.response.text) {
          xhr.response
            .text()
            .then(function (t) {
              emit(ctx.kind, ctx.url, ctx.method, xhr.status, body, t);
            })
            .catch(function () {});
          return;
        }
        if (text) emit(ctx.kind, ctx.url, ctx.method, xhr.status, body, text);
      } catch (e) {
        debug('xhr read failed', e);
      }
    };

    xhr.addEventListener('loadend', finish);
    return nativeSend.apply(this, arguments);
  };

  /* ------------------------------------------------------------------ init */

  post({ kind: 'hello', href: window.location.href });
  debug('interceptor installed');
})();
