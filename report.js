/**
 * report.js — страница отчёта (chrome-extension://…/report.html).
 * Достаёт HTML-фрагмент, который popup положил в chrome.storage.local, и вешает
 * кнопку «Сохранить в PDF» на window.print(). Inline-скрипты тут запрещены CSP MV3.
 */
(function () {
  'use strict';

  var REPORT_KEY = 'mpx:report:v1';
  var target = document.getElementById('report');
  var hint = document.getElementById('hint');

  function fmtDate(ts) {
    if (!ts) return '—';
    try {
      return new Date(ts).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    } catch (e) {
      return '—';
    }
  }

  function emptyState(text) {
    target.innerHTML = '<p class="empty">' + text + '</p>';
    hint.textContent = 'отчёт не найден';
  }

  function paint(payload) {
    if (!payload || !payload.html) {
      emptyState(
        'Отчёт не найден в памяти расширения. Закройте вкладку, откройте popup расширения на странице MPStats ' +
        'и нажмите <b>«Открыть отчёт (PDF / печать)»</b> ещё раз.'
      );
      document.title = 'Отчёт не найден · MPStats';
      return;
    }
    target.innerHTML = payload.html;
    var mm = payload.meta || {};
    var label = (mm.sellerName || mm.path || 'селлер') + ' · ' + (mm.d1 || '—') + ' → ' + (mm.d2 || '—');
    document.title = 'Аудит WB · ' + (mm.path || 'селлер');
    hint.textContent = label + ' · ' + (payload.summary || '') + ' · обновлён ' + fmtDate(payload.savedAt);
  }

  chrome.storage.local.get([REPORT_KEY], function (res) {
    var payload = res && res[REPORT_KEY];
    paint(payload);
    if (payload && payload.savedAt) {
      var ageMin = Math.round((Date.now() - payload.savedAt) / 60000);
      if (ageMin > 60) hint.textContent += ' · внимание: снимку больше часа';
    }
  });

  /* Popup мог пересобрать отчёт, пока вкладка открыта, или кэш мог быть очищен. */
  chrome.storage.onChanged.addListener(function (changes, area) {
    if (area !== 'local' || !changes[REPORT_KEY]) return;
    var next = changes[REPORT_KEY].newValue;
    if (!next) {
      emptyState('Кэш расширения очищен — данные отчёта больше не доступны.');
      return;
    }
    paint(next);
  });

  document.getElementById('btnPrint').addEventListener('click', function () {
    window.print();
  });

  document.getElementById('btnClose').addEventListener('click', function () {
    if (!chrome.tabs || !chrome.tabs.getCurrent) {
      window.close();
      return;
    }
    chrome.tabs.getCurrent(function (tab) {
      if (tab && tab.id !== undefined) chrome.tabs.remove(tab.id);
      else window.close();
    });
  });
})();
