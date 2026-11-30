/* popup.js — рендер статуса + сборка CSV / sample.json из накопленных строк. */
(function () {
  'use strict';

  var SESSION_KEY = 'mpx:session:v1';
  var ARCHIVE_KEY = 'mpx:archive:v1';
  var REPORT_KEY = 'mpx:report:v1';
  var $ = function (id) { return document.getElementById(id); };
  var session = null;
  var liveRows = null;
  var archiveList = [];
  var rowStats = { total: 0, unique: 0, dupes: 0 };

  /* --------------------------------------------------------------- helpers */

  function activeTab() {
    return new Promise(function (resolve) {
      chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
        resolve((tabs || []).filter(function (t) { return t.id !== undefined; })[0] || null);
      });
    });
  }

  function askTab(tabId, msg) {
    return new Promise(function (resolve) {
      if (tabId === undefined || tabId === null) return resolve(null);
      try {
        chrome.tabs.sendMessage(tabId, msg, function (res) {
          if (chrome.runtime.lastError) return resolve(null);
          resolve(res || null);
        });
      } catch (e) {
        resolve(null);
      }
    });
  }

  function sanitize(s) {
    return String(s === null || s === undefined ? 'unknown' : s).replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 48) || 'unknown';
  }

  function stamp() {
    var d = new Date();
    var p = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes());
  }

  function download(filename, text, mime) {
    var blob = new Blob([text], { type: mime });
    var url = URL.createObjectURL(blob);
    if (!chrome.downloads || !chrome.downloads.download) {
      var a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.click();
      setTimeout(function () { URL.revokeObjectURL(url); }, 30000);
      return;
    }
    chrome.downloads.download({ url: url, filename: filename, saveAs: false, conflictAction: 'uniquify' }, function (id) {
      if (chrome.runtime.lastError) {
        var el = document.createElement('a');
        el.href = url;
        el.download = filename;
        el.click();
      }
      setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
    });
  }

  /* --------------------------------------------------------------- loading */

  function load() {
    chrome.storage.local.get([SESSION_KEY, ARCHIVE_KEY], function (res) {
      session = res[SESSION_KEY] || null;
      archiveList = res[ARCHIVE_KEY] || [];
      if (session && !(session.keyStats || []).length && (session.rows || []).length) {
        session.keyStats = computeKeyStats(session.rows);
      }
      if (session && session.version === 1) session.stale = true;
      if (liveRows && liveRows.length) session = Object.assign({ rowCount: liveRows.length }, session, { rows: liveRows });
      render(archiveList);
      ping();
    });
  }

  function ping() {
    activeTab().then(function (tab) {
      var href = (tab && (tab.url || tab.pendingUrl)) || '';
      return askTab(tab ? tab.id : null, { type: 'mpx:ping' }).then(function (r) {
        var dot = $('statusDot');
        var onMpstats = /(^|\.)mpstats\.io$/i.test(hostOf(href));
        if (r && r.ok) {
          dot.className = 'dot on';
          $('liveNote').textContent = 'страница на связи · собрано ' + r.rows + ' товаров';
          if ((!session || !(session.rows || []).length) && r.rows > 0) {
            return askTab(tab.id, { type: 'mpx:getRows' }).then(function (g) {
              liveRows = (g && g.rows) || [];
              if (!liveRows.length) return;
              if (!session) session = { rowCount: liveRows.length };
              session.rows = liveRows;
              session.rawRows = g.rawRows;
              session.replaced = g.replaced;
              session.noId = g.noId;
              if (!(session.keyStats || []).length) session.keyStats = computeKeyStats(liveRows);
              render(archiveList);
            });
          }
        } else {
          dot.className = 'dot off';
          $('liveNote').textContent = session
            ? 'показаны данные из сохранённой выборки — обновите страницу MPStats (F5), чтобы собрать свежие'
            : onMpstats
              ? 'страница MPStats открыта, но товары не приходят: обновите её (F5)'
              : 'откройте страницу селлера на mpstats.io';
        }
      });
    });
  }

  function hostOf(href) {
    try {
      return new URL(href).hostname;
    } catch (e) {
      return '';
    }
  }

  function idOf(row) {
    var v = row && row.id;
    return v === null || v === undefined || v === '' || typeof v === 'object' ? null : String(v);
  }

  /**
   * Единая точка очистки: CSV, sample.json и отчёт получают только уникальные по id строки,
   * даже если в storage лежит сессия старой версии расширения, собранная по хешу строк.
   */
  function getRows() {
    var src = session && Array.isArray(session.rows) && session.rows.length ? session.rows : liveRows || [];
    var seen = new Set();
    var out = [];
    var dupes = 0;
    for (var i = 0; i < src.length; i++) {
      var k = idOf(src[i]);
      if (k === null) {
        out.push(src[i]);
        continue;
      }
      if (seen.has(k)) {
        dupes++;
        continue;
      }
      seen.add(k);
      out.push(src[i]);
    }
    rowStats = { total: src.length, unique: out.length, dupes: dupes };
    return out;
  }

  /* --------------------------------------------------------------- render */

  function render(archive) {
    var s = session || {};
    var rows = getRows();
    $('sellerPath').textContent = s.path || '—';
    $('period').textContent = s.d1 && s.d2 ? s.d1 + ' → ' + s.d2 : '—';
    $('rowCount').textContent = rows.length || s.rowCount || 0;

    var total = s.apiTotal;
    $('totalHint').textContent = total ? '  из ' + total : '';
    var ratio = total ? Math.min(1, (rows.length || 0) / total) : rows.length ? 1 : 0;
    $('fill').style.width = (ratio * 100).toFixed(1) + '%';
    $('progressHint').textContent = total
      ? rows.length >= total
        ? 'Все товары получены — можно считать отчёт.'
        : 'Не хватает ' + (total - rows.length) + ' товаров — перейдите на следующую страницу таблицы (стрелка «вперёд» внизу справа).'
      : rows.length
        ? 'MPStats не вернул итоговое число — сверьте количество с таблицей на странице.'
        : 'Пока ничего не собрано — откройте карточку товаров селлера.';

    var keys = s.keyStats || [];
    $('keysCount').textContent = keys.length ? '(' + keys.length + (s.keyStatsTotal > keys.length ? ' из ' + s.keyStatsTotal : '') + ')' : '';
    $('keys').innerHTML =
      keys
        .map(function (k) {
          return (
            '<div class="krow"><code>' + esc(k.key) + '</code>' +
            '<span class="cov">' + k.coverage + '%</span>' +
            '<span class="tp">' + esc((k.types || []).join('|')) + '</span></div>'
          );
        })
        .join('') || '<p class="hint">полей пока нет</p>';

    renderPreview(rows, keys);

    var warns = (s.warnings || []).slice();
    if (s.truncated) warns.push('Слишком большая выборка: часть товаров не сохранилась в браузере.');
    if (s.stale) warns.push('Выборка собрана старой версией расширения. Нажмите «Очистить кэш», обновите страницу MPStats (F5) и соберите заново.');
    if (rowStats.dupes) warns.push('Одинаковых строк убрано: ' + rowStats.dupes + ' — каждый артикул посчитан один раз.');
    $('warns').innerHTML = warns
      .map(function (w, i) { return '<div class="warn ' + (i === 0 && /не сохранил|не сохранилась|не смог сохранить|старой версией/.test(w) ? 'bad' : '') + '">' + esc(w) + '</div>'; })
      .join('');

    $('archive').innerHTML = (archive || [])
      .filter(function (a) { return a.sessionKey !== s.sessionKey; })
      .map(function (a) {
        return '<div>Прошлая выборка: <b>' + esc(a.path || 'без номера') + '</b> ' + esc(a.d1 || '') + ' → ' + esc(a.d2 || '') + ' — ' + a.rows + ' товаров</div>';
      })
      .join('');

    renderAuditNote(s, keys);

    var empty = !rows.length;
    $('btnCsv').disabled = empty;
    $('btnJson').disabled = empty;
    $('btnReport').disabled = empty || !globalAudit();
    $('btnPrint').disabled = empty || !globalAudit();
    $('btnClear').disabled = !session && !(archive || []).length && !liveRows;
  }

  /** Тот же расчёт схемы, что и в interceptor.js — нужен, если keyStats не доехали в storage. */
  function computeKeyStats(rows) {
    var stats = Object.create(null);
    var n = 0;
    for (var i = 0; i < rows.length && i < 60; i++) {
      if (!rows[i] || typeof rows[i] !== 'object') continue;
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
          };
          if (v && typeof v === 'object' && !Array.isArray(v) && depth < 3) walk(v, path, depth + 1);
          else record(v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);
        });
      })(rows[i], '', 0);
    }
    return Object.keys(stats)
      .map(function (k) {
        return { key: k, coverage: n ? Math.round((stats[k].count / n) * 100) : 0, types: Object.keys(stats[k].types), sample: stats[k].sample };
      })
      .sort(function (a, b) { return b.coverage - a.coverage || a.key.localeCompare(b.key); });
  }

  /** Русское имя поля из словаря audit.js; если поля там нет — оставляем как есть. */
  function labelOfKey(key) {
    var A = window.MPXAudit;
    if (!A) return key;
    var leaf = String(key).split('.').pop().toLowerCase();
    for (var i = 0; i < A.METRICS.length; i++) {
      var m = A.METRICS[i];
      var hit = (m.aliases || []).some(function (a) { return String(a).toLowerCase() === leaf; });
      if (hit) return m.label;
    }
    return key;
  }

  /** Колонки предпросмотра: читаемые названия вместо сырых полей JSON, порядок — от артикула к заказам. */
  function previewCols(keys) {
    var A = window.MPXAudit;
    var want = [['nmId', 'Артикул'], ['title', 'Товар'], ['brand', 'Бренд'], ['revenue', 'Выручка, ₽'], ['sales', 'Заказы, шт']];
    var cols = [];
    if (A) {
      var dict = A.resolveFields(keys);
      cols = want
        .filter(function (w) { return dict[w[0]]; })
        .map(function (w) { return { key: dict[w[0]].path, head: w[1] }; });
    }
    if (cols.length) return cols;
    return keys.slice(0, 5).map(function (k) { return { key: k.key, head: labelOfKey(k.key) }; });
  }

  function renderPreview(rows, keys) {
    var cols = previewCols(keys);
    if (!rows.length || !cols.length) {
      $('preview').innerHTML = '';
      $('previewCard').style.display = 'none';
      return;
    }
    $('previewCard').style.display = '';
    var html = '<thead><tr>' + cols.map(function (c) { return '<th title="' + esc(c.key) + '">' + esc(c.head) + '</th>'; }).join('') + '</tr></thead><tbody>';
    rows.slice(0, 6).forEach(function (r) {
      html += '<tr>' + cols.map(function (c) { return '<td title="' + esc(String(getDeep(r, c.key))) + '">' + esc(truncate(getDeep(r, c.key))) + '</td>'; }).join('') + '</tr>';
    });
    $('preview').innerHTML = html + '</tbody>';
  }

  function renderAuditNote(s, keys) {
    if (!globalAudit()) {
      $('auditReady').textContent = 'Раздел аудита не загрузился: перезагрузите расширение на странице расширений.';
      $('auditTech').textContent = '';
      return;
    }
    var dict = window.MPXAudit.resolveFields(keys);
    var critical = window.MPXAudit.METRICS.filter(function (m) { return m.critical && !dict[m.id]; });
    $('auditReady').textContent = critical.length
      ? 'Часть разделов не рассчитается: в выгрузке нет полей «' + critical.map(function (m) { return m.label; }).join(', ') + '».'
      : 'Аудит готов: правил ' + window.MPXAudit.RULES.length + ', все нужные поля найдены.';
    $('auditTech').textContent =
      'audit.js v' + window.MPXAudit.VERSION + ' · полей сопоставлено ' + Object.keys(dict).length + '/' +
      window.MPXAudit.METRICS.length + ' · правил ' + window.MPXAudit.RULES.length;
  }

  function globalAudit() { return !!window.MPXAudit; }

  function esc(s) {
    return String(s === undefined || s === null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function truncate(v) {
    var s = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
    return s.length > 60 ? s.slice(0, 59) + '…' : s;
  }

  function getDeep(row, path) {
    var cur = row;
    var parts = String(path).split('.');
    for (var i = 0; i < parts.length; i++) {
      if (cur === null || cur === undefined) return undefined;
      if (Array.isArray(cur)) cur = cur[0];
      cur = cur[parts[i]];
    }
    return cur;
  }

  /* ------------------------------------------------------------- CSV build */

  function flatten(row, prefix, out, depth) {
    Object.keys(row).forEach(function (k) {
      var v = row[k];
      var path = prefix ? prefix + '.' + k : k;
      if (v !== null && typeof v === 'object' && depth < 4) {
        if (Array.isArray(v)) {
          if (v.length && typeof v[0] === 'object' && v[0] !== null) out[path] = JSON.stringify(v);
          else out[path] = v.join(', ');
        } else {
          flatten(v, path, out, depth + 1);
        }
      } else {
        out[path] = v;
      }
    });
    return out;
  }

  function columns(flatRows, preferred) {
    var seen = new Set();
    var list = [];
    (preferred || []).forEach(function (k) {
      var key = typeof k === 'string' ? k : k.key;
      if (key && !seen.has(key)) { seen.add(key); list.push(key); }
    });
    for (var i = 0; i < flatRows.length; i++) {
      Object.keys(flatRows[i]).forEach(function (k) {
        if (!seen.has(k)) { seen.add(k); list.push(k); }
      });
    }
    // выбрасываем «контейнерные» ключи: если есть stocks.fbo, колонка stocks не нужна
    return list.filter(function (k) {
      for (var j = 0; j < list.length; j++) if (list[j] !== k && list[j].indexOf(k + '.') === 0) return false;
      return true;
    });
  }

  function cell(value, opts) {
    if (value === null || value === undefined) return '';
    if (typeof value === 'number') {
      if (!isFinite(value)) return '';
      var fixed = Math.round(value * 1e8) / 1e8;
      return opts.decimal === ',' ? String(fixed).replace('.', ',') : String(fixed);
    }
    if (typeof value === 'boolean') return value ? '1' : '0';
    var s = typeof value === 'object' ? JSON.stringify(value) : String(value);
    s = s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ' ').trim();
    if (/^[=+@]\s*\S/.test(s)) s = "'" + s; // CSV injection guard
    return s;
  }

  function quote(s, delim) {
    if (s === '') return s;
    if (s.indexOf(delim) !== -1 || s.indexOf('"') !== -1 || s.indexOf('\n') !== -1 || s.indexOf('\r') !== -1 || /^\s|\s$/.test(s)) {
      return '"' + s.replace(/"/g, '""') + '"';
    }
    return s;
  }

  function buildCsv() {
    var rows = getRows();
    if (!rows.length) return null;
    var rawDelim = $('optDelim').value;
    var delim = rawDelim === '\\t' || rawDelim === '\t' ? '\t' : rawDelim;
    var opts = { decimal: $('optDecimal').value, flatten: $('optFlatten').checked };
    var flats = opts.flatten ? rows.map(function (r) { return flatten(r, '', {}, 0); }) : rows;
    var cols = columns(flats, (session && session.keyStats) || []);
    var sessionCols = $('optSessionCols').checked
      ? ['_mpstats_path', '_mpstats_d1', '_mpstats_d2']
      : [];

    var lines = [];
    lines.push((sessionCols.concat(cols)).map(function (c) { return quote(c, delim); }).join(delim));
    for (var i = 0; i < flats.length; i++) {
      var flat = flats[i];
      var out = [];
      if (sessionCols.length) {
        out.push(quote(String((session && session.path) || ''), delim));
        out.push(quote(String((session && session.d1) || ''), delim));
        out.push(quote(String((session && session.d2) || ''), delim));
      }
      for (var j = 0; j < cols.length; j++) {
        var v = flat[cols[j]];
        if (v === undefined) v = getDeep(rows[i], cols[j]);
        out.push(quote(cell(v, opts), delim));
      }
      lines.push(out.join(delim));
    }
    return { text: '\uFEFF' + lines.join('\r\n') + '\r\n', cols: cols.length };
  }

  function buildSample() {
    var rows = getRows();
    var s = session || {};
    var first = rows.slice(0, 2);
    var dict = window.MPXAudit ? window.MPXAudit.resolveFields(s.keyStats || []) : {};
    var payload = {
      _about: 'Снимок схемы MPStats: 2 первых товара + все найденные ключи. Сверяется с audit.js (METRICS[].aliases), если поля переименовали.',
      generatedAt: new Date().toISOString(),
      session: { path: s.path, d1: s.d1, d2: s.d2, href: s.href, rowCount: rows.length, apiTotal: s.apiTotal, idKey: s.idKey, idKeyMode: s.idKeyMode, rawRows: s.rawRows, replaced: s.replaced, noId: s.noId, containerPath: s.containerPath },
      endpoints: (s.endpoints || []).map(function (e) { return { kind: e.kind, url: e.url, params: e.params, rowCount: e.rowCount, total: e.total, added: e.added, hits: e.hits }; }),
      detectedMetrics: dict,
      allKeys: s.keyStats || [],
      allKeysCount: s.keyStatsTotal || (s.keyStats || []).length,
      flatKeyPaths: uniq(
        rows.slice(0, 300).reduce(function (acc, r) {
          Object.keys(flatten(r, '', {}, 0)).forEach(function (k) { acc.push(k); });
          return acc;
        }, [])
      ),
      sampleItems: first,
      sampleKeysOfFirstItems: first.map(function (r) { return Object.keys(r); })
    };
    return JSON.stringify(payload, null, 2);
  }

  function uniq(arr) {
    var seen = new Set();
    var out = [];
    arr.forEach(function (x) {
      if (!seen.has(x)) { seen.add(x); out.push(x); }
    });
    return out;
  }

  /* ---------------------------------------------------------------- events */

  $('btnCsv').addEventListener('click', function () {
    var res = buildCsv();
    if (!res) return flash('Нет данных для экспорта.');
    download('mpstats_items_' + sanitize(session && session.path) + '_' + stamp() + '.csv', res.text, 'text/csv;charset=utf-8');
    flash('CSV готов: ' + getRows().length + ' товаров, ' + res.cols + ' колонок.');
  });

  $('btnJson').addEventListener('click', function () {
    if (!getRows().length) return flash('Нет данных для экспорта.');
    download('mpstats_sample_' + sanitize(session && session.path) + '_' + stamp() + '.json', buildSample(), 'application/json;charset=utf-8');
    flash('Снимок данных сохранён в папку загрузок.');
  });

  /** Один расчёт на обе кнопки: Markdown-файл и печатная вкладка считают один и тот же отчёт. */
  function buildAuditReport() {
    if (!window.MPXAudit) return null;
    var rows = getRows();
    if (!rows.length) return null;
    var s = session || {};
    return window.MPXAudit.buildReport({
      rows: rows,
      keyStats: s.keyStats || [],
      meta: { path: s.path, d1: s.d1, d2: s.d2, sellerName: getDeep(rows[0], 'seller') || '', idKey: s.idKey }
    });
  }

  function reportNotice(report) {
    var ready = report.sections.filter(function (x) { return x.status === 'ready'; }).length;
    return 'разделов ' + ready + '/' + report.sections.length + ', товаров ' + report.uniqueRows +
      (report.duplicateRows ? ', повторов в выборке ' + report.duplicateRows : '');
  }

  $('btnReport').addEventListener('click', function () {
    if (!window.MPXAudit) return flash('Модуль аудита не загрузился — перезагрузите расширение.');
    var report = buildAuditReport();
    if (!report) return flash('Нет данных для отчёта.');
    var md = window.MPXAudit.renderMarkdown(report);
    download('mpstats_audit_' + sanitize((report.meta || {}).path) + '_' + stamp() + '.md', md, 'text/markdown;charset=utf-8');
    flash('Отчёт готов: ' + reportNotice(report) + '.');
  });

  /* Печатная вкладка: MV3 не даёт открыть blob-URL с inline-скриптами, поэтому HTML
     кладётся в storage, а report.html сам его достаёт и рисует. */
  $('btnPrint').addEventListener('click', function () {
    if (!window.MPXAudit) return flash('Модуль аудита не загрузился — перезагрузите расширение.');
    var report = buildAuditReport();
    if (!report) return flash('Нет данных для отчёта.');
    var payload = {
      version: report.version,
      savedAt: Date.now(),
      html: window.MPXAudit.renderHtml(report),
      summary: reportNotice(report),
      meta: report.meta || {}
    };
    var obj = {};
    obj[REPORT_KEY] = payload;
    chrome.storage.local.set(obj, function () {
      if (chrome.runtime.lastError) {
        return flash('Отчёт не открылся: ' + chrome.runtime.lastError.message);
      }
      chrome.tabs.create({ url: chrome.runtime.getURL('report.html') });
      flash('Отчёт открыт в новой вкладке — «Сохранить в PDF» сверху.');
    });
  });

  $('btnClear').addEventListener('click', function () {
    liveRows = null;
    session = null;
    chrome.runtime.sendMessage({ type: 'mpx:clearAll' }, function () {
      void chrome.runtime.lastError;
      load();
      flash('Сохранённые данные очищены.');
    });
  });

  $('btnReload').addEventListener('click', function () {
    liveRows = null;
    load();
  });

  function flash(msg) {
    $('progressHint').textContent = msg;
  }

  var pending = null;
  chrome.storage.onChanged.addListener(function (changes, area) {
    if (area !== 'local' || (!changes[SESSION_KEY] && !changes[ARCHIVE_KEY])) return;
    if (pending) clearTimeout(pending);
    pending = setTimeout(function () {
      pending = null;
      load();
    }, 400);
  });

  load();
})();
