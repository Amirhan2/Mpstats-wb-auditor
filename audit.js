/**
 * audit.js — генератор экспресс-аудита селлера WB по перехваченным данным MPStats.
 *
 * Поля подтверждены по реальной выгрузке MPStats (144 SKU, 111 ключей,
 * период 30 дней = длина *_graph). Проверенные тождества:
 *   revenue            == sum(revenue_graph)            — выручка за период, ₽
 *   sales              == sum(sales_graph)              — заказы за период, шт
 *   revenue_potential  == revenue + lost_profit         — потенциал выручки
 *   lost_profit_percent== lost_profit / revenue_potential * 100
 *   sales_per_day_average == sales / период_дней
 *   turnover_days      ~= balance / sales_per_day_average (запас в днях заказов)
 * Накопительные (не периодные) поля: purchase, purchase_after_return, comments,
 * rating, days_in_site, sku_first_date — в отчёте помечены как all-time.
 *
 * API: MPXAudit.resolveFields(keyStats) → словарь путей,
 *      MPXAudit.buildReport(session)     → объект отчёта,
 *      MPXAudit.renderMarkdown(report)   → текст для .md,
 *      MPXAudit.renderHtml(report)       → печать-страница для вкладки «PDF / печать»,
 *      MPXAudit.THRESHOLDS               → пороги правил (тюнинг без правки кода).
 */
(function (global) {
  'use strict';

  var VERSION = '1.2.0';

  /* ------------------------------------------------------------- поле → метрика
     scope: period | alltime | snapshot | unknown
     Первый алиас — подтверждённое имя поля, остальные — запасные (на случай смены схемы). */
  var METRICS = [
    { id: 'nmId', label: 'nmID (артикул WB)', kind: 'string', scope: 'snapshot', aliases: ['id', 'nmId', 'nmid', 'itemId'], critical: true },
    { id: 'mpId', label: 'Внутренний ID MPStats', kind: 'string', scope: 'snapshot', aliases: ['itemid', 'item_id'] },
    { id: 'title', label: 'Название товара', kind: 'string', scope: 'snapshot', aliases: ['name', 'title', 'productName'] },
    { id: 'brand', label: 'Бренд', kind: 'string', scope: 'snapshot', aliases: ['brand', 'vendor'] },
    { id: 'subject', label: 'Предмет / категория', kind: 'string', scope: 'snapshot', aliases: ['subject', 'category', 'categoryName'] },
    { id: 'subjectId', label: 'ID предмета', kind: 'int', scope: 'snapshot', aliases: ['subject_id', 'subjectId'] },
    { id: 'seller', label: 'Продавец', kind: 'string', scope: 'snapshot', aliases: ['seller', 'supplierName'] },
    { id: 'supplierId', label: 'ID селлера', kind: 'string', scope: 'snapshot', aliases: ['supplier_id', 'path', 'sellerId'] },

    { id: 'revenue', label: 'Выручка за период', kind: 'money', scope: 'period', aliases: ['revenue', 'amount', 'sum'], critical: true },
    { id: 'sales', label: 'Заказы за период, шт', kind: 'int', scope: 'period', aliases: ['sales', 'ordersCount', 'orders'], critical: true },
    { id: 'revenueGraph', label: 'Выручка по дням', kind: 'array', scope: 'period', aliases: ['revenue_graph'] },
    { id: 'salesGraph', label: 'Заказы по дням', kind: 'array', scope: 'period', aliases: ['sales_graph'] },
    { id: 'stocksGraph', label: 'Остаток по дням', kind: 'array', scope: 'period', aliases: ['stocks_graph'] },
    { id: 'lostProfit', label: 'Упущенная выручка (MPStats)', kind: 'money', scope: 'period', aliases: ['lost_profit', 'lostProfit', 'lost'], critical: true },
    { id: 'lostProfitPct', label: 'Упущенная выручка, %', kind: 'percent', scope: 'period', aliases: ['lost_profit_percent', 'lostProfitPercent'] },
    { id: 'revenuePotential', label: 'Потенциал выручки', kind: 'money', scope: 'period', aliases: ['revenue_potential', 'potential'] },
    { id: 'revenueShare', label: 'Доля в выручке селлера, %', kind: 'percent', scope: 'period', aliases: ['percent_from_revenue', 'shareOfRevenue'] },
    { id: 'revenueEstimated', label: 'Оценка выручки (прогноз)', kind: 'money', scope: 'period', aliases: ['revenue_estimated'] },
    { id: 'salesEstimated', label: 'Оценка заказов (прогноз), шт', kind: 'int', scope: 'period', aliases: ['sales_estimated'] },

    { id: 'buyouts', label: 'Выкупы (накопительно)', kind: 'int', scope: 'alltime', aliases: ['purchase', 'buyout', 'buyouts'] },
    { id: 'buyoutsAfterReturn', label: 'Выкупы после возвратов (накопит.)', kind: 'int', scope: 'alltime', aliases: ['purchase_after_return'] },
    { id: 'commentsAll', label: 'Отзывов всего', kind: 'int', scope: 'alltime', aliases: ['comments'] },
    { id: 'commentsPeriod', label: 'Отзывов за период', kind: 'int', scope: 'period', aliases: ['comments_for_period'] },
    { id: 'salesPerComments', label: 'Заказов на 1 отзыв', kind: 'number', scope: 'alltime', aliases: ['sales_per_comments'] },
    { id: 'daysInSite', label: 'Дней в каталоге', kind: 'int', scope: 'alltime', aliases: ['days_in_site'] },
    { id: 'firstDate', label: 'Дата появления SKU', kind: 'string', scope: 'alltime', aliases: ['sku_first_date', 'firstcommentdate'] },

    { id: 'stockFbo', label: 'Остаток FBO, шт', kind: 'int', scope: 'snapshot', aliases: ['balance', 'stockFbo', 'remainFbo'], critical: true },
    { id: 'stockFbs', label: 'Остаток FBS, шт', kind: 'int', scope: 'snapshot', aliases: ['balance_fbs', 'stockFbs', 'remainFbs'], critical: true },
    { id: 'isFbs', label: 'Работает по FBS (0/1)', kind: 'int', scope: 'snapshot', aliases: ['is_fbs', 'fbs'] },
    { id: 'frozenStocks', label: 'Замороженный остаток, шт', kind: 'int', scope: 'snapshot', aliases: ['frozen_stocks'] },
    { id: 'frozenCost', label: 'Замороженный остаток, ₽', kind: 'money', scope: 'snapshot', aliases: ['frozen_stocks_cost'] },
    { id: 'frozenPct', label: 'Заморозка, %', kind: 'percent', scope: 'snapshot', aliases: ['frozen_stocks_percent'] },
    { id: 'balanceCapped', label: 'Лимит остатка WB (0/1)', kind: 'int', scope: 'snapshot', aliases: ['is_balance_capped'] },
    { id: 'warehouses', label: 'Складов с товаром', kind: 'int', scope: 'snapshot', aliases: ['warehouses_count'] },
    { id: 'daysInStock', label: 'Дней с остатком за период', kind: 'int', scope: 'period', aliases: ['days_in_stock'] },
    { id: 'daysWithSales', label: 'Дней с заказами за период', kind: 'int', scope: 'period', aliases: ['days_with_sales'] },
    { id: 'salesPerDay', label: 'Заказов в день (средн.)', kind: 'number', scope: 'period', aliases: ['sales_per_day_average'] },
    { id: 'avgIfInStock', label: 'Заказов в день (только в стоке)', kind: 'number', scope: 'period', aliases: ['average_if_in_stock'] },
    { id: 'turnoverDays', label: 'Запас в днях заказов', kind: 'number', scope: 'snapshot', aliases: ['turnover_days', 'daysOfStock'] },
    { id: 'turnoverTimes', label: 'Оборачиваемость, раз', kind: 'number', scope: 'snapshot', aliases: ['turnover_once'] },
    { id: 'sizeCount', label: 'Размеров в карточке', kind: 'int', scope: 'snapshot', aliases: ['size_count'] },
    { id: 'sizeInStock', label: 'Размеров в остатке', kind: 'int', scope: 'snapshot', aliases: ['size_count_in_stock'] },

    { id: 'price', label: 'Итоговая цена, ₽', kind: 'money', scope: 'snapshot', aliases: ['final_price', 'client_price', 'price'], critical: true },
    { id: 'priceWallet', label: 'Цена в корзине, ₽', kind: 'money', scope: 'snapshot', aliases: ['wallet_price'] },
    { id: 'priceStart', label: 'Цена без скидки, ₽', kind: 'money', scope: 'snapshot', aliases: ['start_price', 'basic_price'] },
    { id: 'discount', label: 'Скидка от базовой цены, %', kind: 'percent', scope: 'snapshot', aliases: ['basic_sale', 'discount'] },
    { id: 'spp', label: 'СПП (скидка постоянной оплаты, платит WB), %', kind: 'percent', scope: 'period', aliases: ['spp_avg', 'spp'] },
    { id: 'commissionFbo', label: 'Комиссия FBO, %', kind: 'percent', scope: 'snapshot', aliases: ['commission_fbo'] },
    { id: 'commissionFbs', label: 'Комиссия FBS, %', kind: 'percent', scope: 'snapshot', aliases: ['commission_fbs'] },

    { id: 'searchPosition', label: 'Средняя позиция в поиске', kind: 'number', scope: 'period', aliases: ['search_position_avg'] },
    { id: 'organicPosition', label: 'Средняя органическая позиция', kind: 'number', scope: 'period', aliases: ['search_organic_position_avg'] },
    { id: 'adPosition', label: 'Средняя позиция рекламы', kind: 'number', scope: 'period', aliases: ['search_ad_position_avg'] },
    { id: 'categoryPosition', label: 'Позиция в категории (свежая)', kind: 'int', scope: 'snapshot', aliases: ['category_position'] },
    { id: 'categoryPositionAvg', label: 'Позиция в категории (средн.)', kind: 'number', scope: 'period', aliases: ['category_position_avg'] },
    { id: 'searchVisibility', label: 'Видимость в поиске, %', kind: 'percent', scope: 'period', aliases: ['search_visibility'] },
    { id: 'categoryVisibility', label: 'Видимость в категории, %', kind: 'percent', scope: 'period', aliases: ['category_visibility'] },
    { id: 'advertising', label: 'Товар в рекламе (0/1)', kind: 'int', scope: 'snapshot', aliases: ['ext_advertising'] },
    { id: 'cpm', label: 'CPM в поиске', kind: 'money', scope: 'period', aliases: ['search_cpm_avg'] },
    { id: 'searchWords', label: 'Ключевых слов в рекламе', kind: 'int', scope: 'snapshot', aliases: ['search_words_in_ad'] },
    { id: 'topSells', label: 'Попадания в топ продаж', kind: 'int', scope: 'snapshot', aliases: ['top_sells'] },

    { id: 'cardRating', label: 'Индекс карточки', kind: 'int', scope: 'snapshot', aliases: ['cardratingval', 'cardRating'] },
    { id: 'ratingLatest', label: 'Рейтинг по свежим отзывам', kind: 'number', scope: 'alltime', aliases: ['avg_latest_rating'] },
    { id: 'valuation', label: 'Средняя оценка', kind: 'number', scope: 'alltime', aliases: ['commentsvaluation', 'rating'] },
    { id: 'negativePct', label: 'Доля негативных отзывов, %', kind: 'percent', scope: 'alltime', aliases: ['latest_negative_comments_percent'] },
    { id: 'pics', label: 'Фото в карточке', kind: 'int', scope: 'snapshot', aliases: ['picscount'] },
    { id: 'hasVideo', label: 'Видео в карточке (0/1)', kind: 'int', scope: 'snapshot', aliases: ['hasvideo'] },
    { id: 'descLength', label: 'Длина описания', kind: 'int', scope: 'snapshot', aliases: ['description_length'] },
    { id: 'nameLength', label: 'Длина названия', kind: 'int', scope: 'snapshot', aliases: ['name_length'] },
    { id: 'pkgVolume', label: 'Объём упаковки, л', kind: 'number', scope: 'snapshot', aliases: ['package_length'] },
    { id: 'country', label: 'Страна производства', kind: 'string', scope: 'snapshot', aliases: ['country'] },
    { id: 'color', label: 'Цвет', kind: 'string', scope: 'snapshot', aliases: ['color'] },
    { id: 'url', label: 'Ссылка на карточку WB', kind: 'string', scope: 'snapshot', aliases: ['url', 'thumb'] }
  ];

  /* --------------------------------------------------------------- пороги */
  var THRESHOLDS = {
    outOfStockDays: 3,          // дней без остатка за период — уже сигнал
    deadStockDays: 21,          // лежит на складе, заказов нет
    overstockTurnoverDays: 60,  // запас больше 60 дней заказов
    negCommentsPct: 20,
    lowCardRating: 70,
    minPics: 6,
    minDescLength: 800,
    minNameLength: 25,
    concentrationTopPct: 50,    // доля топ-5 SKU в выручке, при которой риск концентрации
    revenueShareCoveragePct: 90 // сумма percent_from_revenue по выборке должна быть ~100
  };

  /* ------------------------------------------------------------- утилиты */

  function normalize(s) {
    return String(s || '').toLowerCase().replace(/[^a-z0-9а-я]/g, '');
  }

  function resolveFields(keyStats) {
    var dict = {};
    var keys = keyStats || [];
    METRICS.forEach(function (m) {
      var best = null;
      keys.forEach(function (entry) {
        var name = typeof entry === 'string' ? entry : entry.key;
        var leaf = normalize(name.split('.').pop());
        var full = normalize(name);
        var score = 0;
        m.aliases.forEach(function (a, idx) {
          var na = normalize(a);
          if (leaf === na) score = Math.max(score, 100 - idx);
          else if (leaf.indexOf(na) === 0) score = Math.max(score, 70 - idx);
          else if (full.indexOf(na) !== -1) score = Math.max(score, 35 - idx);
        });
        if (!score) return;
        var cov = typeof entry === 'string' ? 100 : entry.coverage;
        var types = typeof entry === 'string' ? ['string'] : entry.types || [];
        if (cov < 50) score -= 30;
        if (m.kind === 'array') { if (types.indexOf('array') === -1) score -= 100; }
        else if (m.kind === 'string') { if (types.indexOf('string') === -1 && types.length === 1) score -= 25; }
        else if (types.indexOf('number') === -1) score -= 40;
        if (score > 20 && (!best || score > best.score)) {
          best = { path: name, coverage: cov, type: types[0], score: score };
        }
      });
      if (best) dict[m.id] = best;
    });
    return dict;
  }

  function getDeep(row, path) {
    if (!path) return undefined;
    var cur = row;
    var parts = String(path).split('.');
    for (var i = 0; i < parts.length; i++) {
      if (cur === null || cur === undefined) return undefined;
      if (Array.isArray(cur)) cur = cur[0];
      cur = cur[parts[i]];
    }
    return cur;
  }

  function metric(mId) {
    for (var i = 0; i < METRICS.length; i++) if (METRICS[i].id === mId) return METRICS[i];
    return null;
  }

  /**
   * Защитный дедуп по артикулу. Мост ключует строки по id, но отчёт может строиться
   * из CSV/архива или из устаревшего кэша — тогда один nmID встречается несколько раз
   * и все суммы завышаются. Оставляем строку с максимальной выручкой.
   */
  function dedupeRows(rows, dict) {
    var keyPath = (dict && dict.nmId && dict.nmId.path) || 'id';
    var revPath = (dict && dict.revenue && dict.revenue.path) || 'revenue';
    var index = new Map();
    var out = [];
    var dupes = 0;
    for (var i = 0; i < rows.length; i++) {
      var key = getDeep(rows[i], keyPath);
      if (key === null || key === undefined || key === '') {
        out.push(rows[i]);
        continue;
      }
      key = String(key);
      if (!index.has(key)) {
        index.set(key, out.length);
        out.push(rows[i]);
        continue;
      }
      dupes++;
      var at = index.get(key);
      var held = Number(getDeep(out[at], revPath)) || 0;
      var came = Number(getDeep(rows[i], revPath)) || 0;
      if (came > held) out[at] = rows[i];
    }
    return { rows: out, key: keyPath, dupes: dupes, rawCount: rows.length };
  }

  function raw(ctx, id, row) {
    var f = ctx.dict[id];
    return f ? getDeep(row, f.path) : undefined;
  }

  function num(ctx, id, row) {
    var v = raw(ctx, id, row);
    if (v === null || v === undefined || v === '') return null;
    var n = typeof v === 'number' ? v : parseFloat(String(v).replace(/\s/g, '').replace(',', '.'));
    return isFinite(n) ? n : null;
  }

  function str(ctx, id, row) {
    var v = raw(ctx, id, row);
    return v === null || v === undefined ? '' : String(v);
  }

  function arr(ctx, id, row) {
    var v = raw(ctx, id, row);
    return Array.isArray(v) ? v.filter(function (x) { return typeof x === 'number' && isFinite(x); }) : null;
  }

  function totals(ctx, id) {
    var vals = [];
    for (var i = 0; i < ctx.rows.length; i++) {
      var n = num(ctx, id, ctx.rows[i]);
      if (n !== null) vals.push(n);
    }
    if (!vals.length) return null;
    var sum = vals.reduce(function (a, b) { return a + b; }, 0);
    var sorted = vals.slice().sort(function (a, b) { return a - b; });
    var mid = Math.floor(sorted.length / 2);
    var median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    return {
      sum: sum,
      avg: sum / vals.length,
      median: median,
      max: sorted[sorted.length - 1],
      min: sorted[0],
      count: vals.length,
      coverage: vals.length / ctx.rows.length
    };
  }

  function money(n) {
    if (n === null || n === undefined || !isFinite(n)) return '—';
    return new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 }).format(Math.round(n)) + '\u00A0₽';
  }

  function qty(n) {
    if (n === null || n === undefined || !isFinite(n)) return '—';
    return new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 }).format(Math.round(n * 100) / 100);
  }

  function percent(n, digits) {
    if (n === null || n === undefined || !isFinite(n)) return '—';
    return qty(n.toFixed(digits === undefined ? 1 : digits)) + '%';
  }

  function esc(s) {
    return String(s === null || s === undefined ? '' : s).replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
  }

  function cut(s, n) {
    s = esc(s);
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
  }

  function periodDays(ctx) {
    var g = arr(ctx, 'revenueGraph', ctx.rows[0]);
    if (g && g.length) return g.length;
    try {
      var a = new Date(ctx.meta.d1), b = new Date(ctx.meta.d2);
      var d = Math.round((b - a) / 86400000) + 1;
      if (d > 0 && d < 400) return d;
    } catch (e) {}
    return null;
  }

  /* --------------------------------------------------------------- секции */

  /**
   * Единый источник цифр воронки: раздел 1 и раздел 3 обязаны показывать один и тот же
   * процент упущенной выручки от потенциала.
   */
  function funnel(ctx) {
    if (!ctx._funnel) {
      var rev = totals(ctx, 'revenue');
      var sal = totals(ctx, 'sales');
      var lost = totals(ctx, 'lostProfit');
      var pot = totals(ctx, 'revenuePotential');
      var potential = pot && pot.sum ? pot.sum : rev && lost ? rev.sum + lost.sum : null;
      ctx._funnel = {
        rev: rev,
        sal: sal,
        lost: lost,
        potential: potential,
        lostShare: potential && lost ? (lost.sum / potential) * 100 : null,
        demandShare: potential && rev ? (rev.sum / potential) * 100 : null
      };
    }
    return ctx._funnel;
  }

  var SECTIONS = [
    {
      id: 'summary',
      title: '1. Сводка за период',
      needs: ['revenue', 'sales'],
      build: function (ctx) {
        var fn = funnel(ctx);
        var rev = fn.rev;
        var sal = fn.sal;
        var lost = fn.lost;
        var share = totals(ctx, 'revenueShare');
        var price = totals(ctx, 'price');
        var days = periodDays(ctx);
        var rows = ctx.rows.slice().sort(function (a, b) { return (num(ctx, 'revenue', b) || 0) - (num(ctx, 'revenue', a) || 0); });
        var top5 = rows.slice(0, 5).reduce(function (s, r) { return s + (num(ctx, 'revenue', r) || 0); }, 0);
        var top10 = rows.slice(0, 10).reduce(function (s, r) { return s + (num(ctx, 'revenue', r) || 0); }, 0);
        var zero = ctx.rows.filter(function (r) { return (num(ctx, 'revenue', r) || 0) === 0; }).length;
        var potential = fn.potential;
        var lines = [
          '| Показатель | Значение | Комментарий |',
          '| --- | --- | --- |',
          '| SKU в выборке | ' + ctx.rows.length + ' | ' + (ctx.rawRows && ctx.rawRows !== ctx.rows.length ? 'в выгрузке ' + ctx.rawRows + ' строк' : ctx.meta.path ? 'селлер ' + ctx.meta.path : '') + ' |',
          '| Период | ' + (ctx.meta.d1 || '—') + ' → ' + (ctx.meta.d2 || '—') + ' | ' + (days ? days + ' дн. по графику заказов' : 'длительность не определена') + ' |',
          '| Выручка | ' + money(rev && rev.sum) + ' | сумма по всем SKU |',
          '| Заказы, шт | ' + qty(sal && sal.sum) + ' | это заказы, а не выкупы |',
          '| Средний чек | ' + (rev && sal && sal.sum ? money(rev.sum / sal.sum) : '—') + ' | выручка / заказы |',
          '| Медианная цена | ' + money(price && price.median) + ' | по итоговым ценам |',
          '| Потенциал выручки | ' + money(potential) + ' | выручка + упущенная |',
          '| Упущенная выручка | ' + money(lost && lost.sum) + ' | ' + percent(fn.lostShare) + ' от потенциала |',
          '| Реализация спроса | ' + percent(fn.demandShare) + ' | выручка / потенциал |',
          '| SKU без заказов за период | ' + zero + ' (' + percent(ctx.rows.length ? (zero / ctx.rows.length) * 100 : null) + ') | выручка = 0 |',
          '| Доля топ-5 SKU в выручке | ' + (rev && rev.sum ? percent(top5 / rev.sum * 100) : '—') + ' | риск концентрации |',
          '| Доля топ-10 SKU в выручке | ' + (rev && rev.sum ? percent(top10 / rev.sum * 100) : '—') + ' | — |',
          '| Сумма долей по выборке | ' + (share ? percent(share.sum, 1) : '—') + ' | ' + (share && Math.abs(share.sum - 100) < 10 ? 'выборка полная ✓' : 'проверьте, что собраны все товары селлера') + ' |'
        ];
        return { lines: lines };
      }
    },
    {
      id: 'fbo-fbs',
      title: '2. Разрез FBO / FBS и остатки',
      needs: ['stockFbo', 'stockFbs'],
      build: function (ctx) {
        var fbo = totals(ctx, 'stockFbo');
        var fbs = totals(ctx, 'stockFbs');
        var frozen = totals(ctx, 'frozenStocks');
        var frozenCost = totals(ctx, 'frozenCost');
        var turn = totals(ctx, 'turnoverDays');
        var dis = totals(ctx, 'daysInStock');
        var days = periodDays(ctx) || 30;
        var noStock = 0, hasFbo = 0, hasFbs = 0, both = 0, capped = 0, overstock = 0, deadStock = 0;
        ctx.rows.forEach(function (r) {
          var a = num(ctx, 'stockFbo', r) || 0;
          var b = num(ctx, 'stockFbs', r) || 0;
          var rev = num(ctx, 'revenue', r) || 0;
          var t = num(ctx, 'turnoverDays', r);
          if (a > 0) hasFbo++;
          if (b > 0) hasFbs++;
          if (!a && !b) noStock++;
          else if (a > 0 && b > 0) both++;
          if ((num(ctx, 'balanceCapped', r) || 0) === 1) capped++;
          if (t !== null && t > THRESHOLDS.overstockTurnoverDays) overstock++;
          if ((a + b) > 0 && rev === 0 && (num(ctx, 'daysInStock', r) || 0) >= THRESHOLDS.deadStockDays) deadStock++;
        });
        var stockValue = ctx.rows.reduce(function (s, r) {
          var a = (num(ctx, 'stockFbo', r) || 0) + (num(ctx, 'stockFbs', r) || 0);
          var p = num(ctx, 'price', r) || 0;
          return s + a * p;
        }, 0);
        var lines = [
          '| Модель | SKU с остатком | Остаток, шт | Заморозка |',
          '| --- | --- | --- | --- |',
          '| FBO (остатки на складе WB) | ' + hasFbo + ' | ' + qty(fbo && fbo.sum) + ' | ' + qty(frozen && frozen.sum) + ' шт / ' + money(frozenCost && frozenCost.sum) + ' |',
          '| FBS (отгрузка со своего склада) | ' + hasFbs + ' | ' + qty(fbs && fbs.sum) + ' | — |',
          '| Совмещают FBO+FBS | ' + both + ' | — | — |',
          '| Без остатка | ' + noStock + ' | 0 | — |',
          '',
          '| Показатель | Значение |',
          '| --- | --- |',
          '| Стоимость стока в ценах продажи | ' + money(stockValue) + ' |',
          '| Средний запас в днях заказов | ' + qty(turn && turn.avg) + ' дн. |',
          '| SKU с запасом > ' + THRESHOLDS.overstockTurnoverDays + ' дн. | ' + overstock + ' |',
          '| SKU с лимитом остатка от WB | ' + capped + ' |',
          '| Лежит без заказов ≥ ' + THRESHOLDS.deadStockDays + ' дн. из ' + days + ' | ' + deadStock + ' |',
          '| Среднее число дней с остатком | ' + qty(dis && dis.avg) + ' из ' + days + ' |'
        ];
        return { lines: lines };
      }
    },
    {
      id: 'lost-revenue',
      title: '3. Упущенная выручка',
      needs: ['lostProfit'],
      build: function (ctx) {
        var fn = funnel(ctx);
        var lost = fn.lost;
        var rev = fn.rev;
        var days = periodDays(ctx) || 30;
        var ranked = ctx.rows
          .map(function (r) {
            var l = num(ctx, 'lostProfit', r) || 0;
            var d = num(ctx, 'daysInStock', r);
            return {
              r: r,
              lost: l,
              oosDays: d === null ? null : Math.max(0, days - d),
              stock: (num(ctx, 'stockFbo', r) || 0) + (num(ctx, 'stockFbs', r) || 0),
              capped: (num(ctx, 'balanceCapped', r) || 0) === 1,
              share: rev && rev.sum ? l / rev.sum : null
            };
          })
          .filter(function (x) { return x.lost > 0; })
          .sort(function (a, b) { return b.lost - a.lost; });

        var oosDriven = ranked.filter(function (x) { return x.oosDays !== null && x.oosDays >= THRESHOLDS.outOfStockDays; });
        var lines = [
          'Расчёт по данным упущенной выручки MPStats за выбранный период.',
          '',
          '| Показатель | Значение |',
          '| --- | --- |',
          '| Упущенная выручка суммарно | ' + money(lost && lost.sum) + ' |',
          '| Доля от потенциала | ' + percent(fn.lostShare) + ' |',
          '| SKU с упущенной выручкой > 0 | ' + ranked.length + ' из ' + ctx.rows.length + ' |',
          '| Из них с простоем ≥ ' + THRESHOLDS.outOfStockDays + ' дн. без остатка | ' + oosDriven.length + ' |',
          '| Суммарно простоев (SKU-дней без остатка) | ' + qty(oosDriven.reduce(function (s, x) { return s + (x.oosDays || 0); }, 0)) + ' |',
          '| Упущенная выручка на 1 день простоя | ' + money(oosDriven.length ? oosDriven.reduce(function (s, x) { return s + x.lost; }, 0) / Math.max(1, oosDriven.reduce(function (s, x) { return s + x.oosDays; }, 0)) : null) + ' |',
          '',
          '### Топ-10 SKU по упущенной выручке',
          '',
          '| # | Артикул | Товар | Упущенно | Простой, дн. | Остаток FBO+FBS | Лимит WB |',
          '| --- | --- | --- | --- | --- | --- | --- |'
        ];
        ranked.slice(0, 10).forEach(function (x, i) {
          lines.push(
            '| ' + (i + 1) + ' | ' + (str(ctx, 'nmId', x.r) || '—') + ' | ' + cut(str(ctx, 'title', x.r), 40) +
            ' | ' + money(x.lost) + ' | ' + (x.oosDays === null ? '—' : x.oosDays) +
            ' | ' + qty(x.stock) + ' | ' + (x.capped ? 'да' : 'нет') + ' |'
          );
        });
        return { lines: lines };
      }
    },
    {
      id: 'top-sku',
      title: '4. Топ SKU',
      needs: ['revenue'],
      build: function (ctx) {
        var rev = totals(ctx, 'revenue');
        var top = ctx.rows.slice().sort(function (a, b) {
          return (num(ctx, 'revenue', b) || 0) - (num(ctx, 'revenue', a) || 0);
        }).slice(0, 15);
        var lines = [
          '| # | Артикул | Бренд | Товар | Выручка | Заказы, шт | Цена | Остаток | Дней с заказами | Доля селлера |',
          '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |'
        ];
        top.forEach(function (r, i) {
          var rv = num(ctx, 'revenue', r);
          lines.push(
            '| ' + (i + 1) +
            ' | ' + (str(ctx, 'nmId', r) || '—') +
            ' | ' + cut(str(ctx, 'brand', r), 14) +
            ' | ' + cut(str(ctx, 'title', r), 34) +
            ' | ' + money(rv) +
            ' | ' + (rv && rev ? percent(rv / rev.sum * 100) : '—') + ' / ' + qty(num(ctx, 'sales', r)) +
            ' | ' + money(num(ctx, 'price', r)) +
            ' | ' + qty((num(ctx, 'stockFbo', r) || 0) + (num(ctx, 'stockFbs', r) || 0)) +
            ' | ' + qty(num(ctx, 'daysWithSales', r)) +
            ' | ' + percent(num(ctx, 'revenueShare', r)) + ' |'
          );
        });
        return { lines: lines };
      }
    },
    {
      id: 'brands',
      title: '5. Бренды и предметы',
      needs: ['revenue'],
      build: function (ctx) {
        var key = ctx.dict.brand ? 'brand' : ctx.dict.subject ? 'subject' : null;
        if (!key) return { status: 'unresolved', lines: [] };
        var groups = Object.create(null);
        ctx.rows.forEach(function (r) {
          var name = str(ctx, key, r) || '(без названия)';
          var g = groups[name] || (groups[name] = { name: name, sku: 0, revenue: 0, sales: 0, lost: 0, stock: 0 });
          g.sku++;
          g.revenue += num(ctx, 'revenue', r) || 0;
          g.sales += num(ctx, 'sales', r) || 0;
          g.lost += num(ctx, 'lostProfit', r) || 0;
          g.stock += (num(ctx, 'stockFbo', r) || 0) + (num(ctx, 'stockFbs', r) || 0);
        });
        var list = Object.keys(groups).map(function (k) { return groups[k]; }).sort(function (a, b) { return b.revenue - a.revenue; });
        var lines = [
          'Группировка по ' + (key === 'brand' ? 'брендам' : 'предметам') + '.',
          '',
          '| ' + (key === 'brand' ? 'Бренд' : 'Предмет') + ' | SKU | Выручка | Заказы, шт | Упущенно | Остаток |',
          '| --- | --- | --- | --- | --- | --- |'
        ];
        list.slice(0, 12).forEach(function (g) {
          lines.push('| ' + cut(g.name, 34) + ' | ' + g.sku + ' | ' + money(g.revenue) + ' | ' + qty(g.sales) + ' | ' + money(g.lost) + ' | ' + qty(g.stock) + ' |');
        });
        if (list.length > 12) lines.push('| … ещё ' + (list.length - 12) + ' групп | | | | | |');
        return { lines: lines };
      }
    },
    {
      id: 'risks',
      title: '6. Риски и рекомендации',
      needs: ['revenue', 'stockFbo'],
      build: function (ctx) {
        var hits = RULES.map(function (rule) {
          var rows = [];
          for (var i = 0; i < ctx.rows.length; i++) {
            var r = ctx.rows[i];
            var v = null;
            try { v = rule.test(ctx, r); } catch (e) { v = null; }
            if (v) rows.push({ r: r, v: v });
          }
          rows.sort(function (a, b) { return (b.v.weight || 0) - (a.v.weight || 0); });
          return { rule: rule, rows: rows };
        }).filter(function (x) { return x.rows.length; });

        if (!hits.length) return { lines: ['Отдельных рисков не обнаружено: ни одно правило не сработало либо для проверки не хватает данных.'] };
        var lines = [
          '| Правило | SKU | Оценка ущерба / метрика | Что делать |',
          '| --- | --- | --- | --- |'
        ];
        hits.forEach(function (h) {
          lines.push(
            '| **' + h.rule.label + '** | ' + h.rows.length + ' | ' + cut(h.rows[0].v.metric, 46) + ' | ' + cut(h.rule.action, 60) + ' |'
          );
        });
        lines.push('', '### Детализация по правилам');
        hits.forEach(function (h) {
          lines.push('', '**' + h.rule.label + '** — ' + h.rows.length + ' SKU');
          h.rows.slice(0, 6).forEach(function (x) {
            lines.push('- `' + (str(ctx, 'nmId', x.r) || '—') + '` ' + cut(str(ctx, 'title', x.r), 46) + ' — ' + x.v.metric);
          });
          if (h.rows.length > 6) lines.push('- … ещё ' + (h.rows.length - 6));
        });
        return {
          lines: lines,
          hits: hits.map(function (h) {
            return {
              id: h.rule.id,
              label: h.rule.label,
              sev: h.rule.sev || 'info',
              action: h.rule.action,
              count: h.rows.length,
              worst: h.rows[0].v.metric,
              items: h.rows.slice(0, 6).map(function (x) {
                return { nmId: str(ctx, 'nmId', x.r) || '—', title: cut(str(ctx, 'title', x.r), 46), metric: x.v.metric };
              }),
              rest: Math.max(0, h.rows.length - 6)
            };
          })
        };
      }
    }
  ];

  /* ------------------------------------------------------------ правила */

  function m(value, weight) {
    return { metric: value, weight: weight === undefined ? 0 : weight };
  }

  var RULES = [
    {
      id: 'out_of_stock_demand',
      sev: 'critical',
      label: 'Нет остатка, а спрос есть',
      action: 'Срочная поставка / перераспределение со FBS; проверить лимит остатка WB.',
      test: function (ctx, r) {
        var stock = (num(ctx, 'stockFbo', r) || 0) + (num(ctx, 'stockFbs', r) || 0);
        var days = periodDays(ctx) || 30;
        var din = num(ctx, 'daysInStock', r);
        var lost = num(ctx, 'lostProfit', r) || 0;
        if (stock > 0 || lost <= 0) return null;
        if (din !== null && days - din < THRESHOLDS.outOfStockDays) return null;
        return m('простой ' + (din === null ? '?' : days - din) + ' дн., упущено ' + money(lost), lost);
      }
    },
    {
      id: 'dead_stock',
      sev: 'warning',
      label: 'Затоваривание без заказов',
      action: 'Распродажа/скидка, отзыв остатка, выключить рекламу; проверить позиции в поиске.',
      test: function (ctx, r) {
        var stock = (num(ctx, 'stockFbo', r) || 0) + (num(ctx, 'stockFbs', r) || 0);
        var rev = num(ctx, 'revenue', r) || 0;
        var din = num(ctx, 'daysInStock', r) || 0;
        if (stock <= 0 || rev > 0 || din < THRESHOLDS.deadStockDays) return null;
        var price = num(ctx, 'price', r) || 0;
        return m(stock + ' шт на ' + money(stock * price) + ', ' + din + ' дн. в стоке без заказов', stock * price);
      }
    },
    {
      id: 'overstock',
      sev: 'warning',
      label: 'Запас больше 60 дней заказов',
      action: 'Снизить поставку, сравнить с оборачиваемостью предмета в категории.',
      test: function (ctx, r) {
        var t = num(ctx, 'turnoverDays', r);
        if (t === null || t <= THRESHOLDS.overstockTurnoverDays) return null;
        var stock = (num(ctx, 'stockFbo', r) || 0) + (num(ctx, 'stockFbs', r) || 0);
        return m(t.toFixed(0) + ' дн. запаса при ' + stock + ' шт', t);
      }
    },
    {
      id: 'balance_capped',
      sev: 'critical',
      label: 'WB ограничил остаток на складе',
      action: 'Запросить снятие лимита / изменить габариты-объём, пересчитать поставку.',
      test: function (ctx, r) {
        if ((num(ctx, 'balanceCapped', r) || 0) !== 1) return null;
        var lost = num(ctx, 'lostProfit', r) || 0;
        return m('лимит активен, упущено ' + money(lost), lost + 1);
      }
    },
    {
      id: 'frozen',
      sev: 'warning',
      label: 'Замороженный остаток',
      action: 'Разобраться с причиной заморозки (брак/пересорт), вывести со склада.',
      test: function (ctx, r) {
        var f = num(ctx, 'frozenStocks', r) || 0;
        if (f <= 0) return null;
        return m(f + ' шт, ' + money(num(ctx, 'frozenCost', r) || 0) + ' (' + percent(num(ctx, 'frozenPct', r)) + ')', f);
      }
    },
    {
      id: 'sizes_out',
      sev: 'info',
      label: 'Размеры не выкупаются из-за пустого остатка',
      action: 'Подвезти отсутствующие размеры: сейчас часть размеров пуста и не выкупается.',
      test: function (ctx, r) {
        var total = num(ctx, 'sizeCount', r) || 0;
        var inStock = num(ctx, 'sizeInStock', r) || 0;
        if (total <= 1 || inStock >= total) return null;
        var rev = num(ctx, 'revenue', r) || 0;
        return m(inStock + ' из ' + total + ' размеров в остатке', rev);
      }
    },
    {
      id: 'negative_feedback',
      sev: 'warning',
      label: 'Много негативных отзывов',
      action: 'Работать с браком/описанием: негатив ≥ ' + THRESHOLDS.negCommentsPct + '% блокирует конверсию.',
      test: function (ctx, r) {
        var neg = num(ctx, 'negativePct', r);
        if (neg === null || neg < THRESHOLDS.negCommentsPct) return null;
        var rev = num(ctx, 'revenue', r) || 0;
        return m(percent(neg) + ' негатива, отзывов за период ' + qty(num(ctx, 'commentsPeriod', r)), rev * neg / 100);
      }
    },
    {
      id: 'weak_content',
      sev: 'info',
      label: 'Слабая карточка (фото/видео/текст)',
      action: 'Дописать контент: фото ≥ ' + THRESHOLDS.minPics + ', видео обязательно, описание ≥ ' + THRESHOLDS.minDescLength + ' симв.',
      test: function (ctx, r) {
        var pics = num(ctx, 'pics', r);
        var video = num(ctx, 'hasVideo', r);
        var desc = num(ctx, 'descLength', r);
        var name = num(ctx, 'nameLength', r);
        var bad = [];
        if (pics !== null && pics < THRESHOLDS.minPics) bad.push('фото ' + pics);
        if (video === 0) bad.push('нет видео');
        if (desc !== null && desc < THRESHOLDS.minDescLength) bad.push('описание ' + desc);
        if (name !== null && name < THRESHOLDS.minNameLength) bad.push('название ' + name);
        if (!bad.length) return null;
        return m(bad.join(', '), num(ctx, 'revenue', r) || 0);
      }
    },
    {
      id: 'invisible',
      sev: 'info',
      label: 'Нулевая видимость при заказах',
      action: 'Собрать семантику ключей и включить рекламу: товар не виден в поиске, позиции отсутствуют.',
      test: function (ctx, r) {
        var vis = num(ctx, 'searchVisibility', r);
        var pos = num(ctx, 'searchPosition', r);
        var rev = num(ctx, 'revenue', r) || 0;
        if (rev <= 0) return null;
        if ((vis !== null && vis > 0) || (pos !== null && pos > 0)) return null;
        return m('выручка ' + money(rev) + ' при нулевой видимости', rev);
      }
    },
    {
      id: 'low_card_rating',
      sev: 'info',
      label: 'Низкий индекс карточки',
      action: 'Поднять индекс карточки: ниже ' + THRESHOLDS.lowCardRating + ' он режет показ в выдаче.',
      test: function (ctx, r) {
        var c = num(ctx, 'cardRating', r);
        if (c === null || c >= THRESHOLDS.lowCardRating) return null;
        return m('индекс ' + c + ', рейтинг ' + qty(num(ctx, 'ratingLatest', r)), num(ctx, 'revenue', r) || 0);
      }
    },
    {
      id: 'no_ads_with_lost',
      sev: 'warning',
      label: 'Не в рекламе при большой упущенной выручке',
      action: 'Включить автокабинет: товар не участвует в рекламе при большой упущенной выручке.',
      test: function (ctx, r) {
        if ((num(ctx, 'advertising', r) || 0) !== 0) return null;
        var lost = num(ctx, 'lostProfit', r) || 0;
        if (lost < 50000) return null;
        return m('упущено ' + money(lost) + ' без рекламы', lost);
      }
    }
  ];

  /* ---------------------------------------------------------- рендеринг */

  function missingLabels(dict, needs) {
    var ids = needs || METRICS.map(function (x) { return x.id; });
    return ids.filter(function (id) { return !dict[id]; }).map(function (id) {
      var mm = metric(id);
      return mm ? mm.label + ' (ожидается `' + mm.aliases[0] + '`)' : id;
    });
  }

  /** Только русские названия метрик: печать не должна показывать имена полей JSON. */
  function missingNames(needs) {
    return (needs || []).map(function (id) {
      var mm = metric(id);
      return mm ? mm.label : id;
    });
  }

  function buildReport(session) {
    var incoming = (session && session.rows) || [];
    var meta = (session && session.meta) || session || {};
    var dict = resolveFields(session && session.keyStats);
    var dedup = dedupeRows(incoming, dict);
    var ctx = { rows: dedup.rows, meta: meta, dict: dict, session: session, rawRows: dedup.rawCount, dedupKey: dedup.key };
    var sections = SECTIONS.map(function (s) {
      var needsMissing = (s.needs || []).filter(function (id) { return !dict[id]; });
      if (needsMissing.length) {
        return { id: s.id, title: s.title, status: 'unresolved', missing: needsMissing, lines: [] };
      }
      var out;
      try {
        out = s.build(ctx) || {};
      } catch (e) {
        out = { status: 'error', lines: ['> Не удалось рассчитать раздел: ' + e.message] };
      }
      return {
        id: s.id,
        title: s.title,
        status: out.status || 'ready',
        missing: [],
        lines: out.lines || [],
        hits: out.hits || null
      };
    });
    return {
      version: VERSION,
      generatedAt: new Date().toISOString(),
      meta: meta,
      rows: dedup.rows.length,
      rawRows: dedup.rawCount,
      uniqueRows: dedup.rows.length,
      dedupKey: dedup.key,
      duplicateRows: dedup.dupes,
      periodDays: dedup.rows.length ? periodDays(ctx) : null,
      fields: Object.keys(dict).reduce(function (acc, k) {
        acc[k] = { path: dict[k].path, coverage: dict[k].coverage, scope: (metric(k) || {}).scope, label: (metric(k) || {}).label };
        return acc;
      }, {}),
      unresolved: missingLabels(dict, null),
      criticalUnresolved: (session && session.critical) || [],
      sections: sections
    };
  }

  function renderMarkdown(report) {
    var mm = report.meta || {};
    var raw = report.rawRows === undefined ? report.rows : report.rawRows;
    var uniq = report.uniqueRows === undefined ? report.rows : report.uniqueRows;
    var head = [
      '# Экспресс-аудит селлера WB · MPStats',
      '',
      '- Селлер: `' + (mm.path || '—') + '`' + (mm.sellerName ? ' — ' + mm.sellerName : ''),
      '- Период: `' + (mm.d1 || '—') + '` → `' + (mm.d2 || '—') + '`' + (report.periodDays ? ' (' + report.periodDays + ' дн.)' : ''),
      '- Строк в выборке: **' + raw + '** · Уникальных артикулов: **' + uniq + '** · Ключ дедупа: `' + (report.dedupKey || 'id') + '`'
    ];
    if (raw !== uniq) {
      head.push(
        '',
        '> ⚠️ В выгрузке ' + report.duplicateRows + ' повторяющихся строк по артикулу (' + qty(raw / uniq) + ' строк на артикул).',
        '> Все суммы и счётчики ниже пересчитаны по уникальным артикулам; если строки различаются складом/периодом — это другой срез, выгрузите его отдельно.'
      );
    }
    head.push(
      '',
      '- Отчёт собран: ' + new Date(report.generatedAt).toLocaleString('ru-RU') + ', модуль `audit.js v' + report.version + '`',
      ''
    );
    var out = head;
    report.sections.forEach(function (s) {
      out.push('## ' + s.title, '');
      if (s.status === 'unresolved') {
        out.push('> ⚠️ Раздел не рассчитан: в данных нет полей → ' + missingLabels(report.fields, s.missing).map(function (x) { return '`' + x + '`'; }).join(', '));
      } else {
        out = out.concat(s.lines);
      }
      out.push('');
    });

    out.push('---', '## Приложение A. Сопоставление полей (подтверждено sample.json)', '');
    out.push('| Метрика | Поле в JSON | Покрытие | Область |');
    out.push('| --- | --- | --- | --- |');
    Object.keys(report.fields).forEach(function (k) {
      var f = report.fields[k];
      out.push('| ' + f.label + ' | `' + f.path + '` | ' + f.coverage + '% | ' + (f.scope || '—') + ' |');
    });
    if (report.unresolved.length) {
      out.push('', '### Не сопоставлено', '');
      report.unresolved.forEach(function (x) { out.push('- [ ] ' + x); });
    }
    out.push(
      '',
      '---',
      '## Приложение B. Методика',
      '',
      '- `выручка = Σ revenue`, `заказы = Σ sales` (периодные поля, совпадают с суммой `revenue_graph`/`sales_graph`).',
      '- `sales` — это заказы, а не выкупы; выкупы за всё время лежат в `purchase` / `purchase_after_return` и с периодом не смешиваются.',
      '- `потенциал = revenue + lost_profit`, `реализация спроса = revenue / потенциал`; доля упущенной выручки в разделах 1 и 3 считается из одного `потенциала`, поэтому проценты не расходятся.',
      '- `простой SKU = период_дней − days_in_stock`; `запас в днях = turnover_days ≈ balance / sales_per_day_average`.',
      '- Накопительные поля (`purchase`, `comments`, `rating`, `days_in_site`) не суммируются с периодными.',
      '- Стоимость стока считается в ценах продажи (`final_price`), без себестоимости и логистики — полей нет в MPStats.',
      '- Пороги правил: ' + Object.keys(THRESHOLDS).map(function (k) { return '`' + k + '=' + THRESHOLDS[k] + '`'; }).join(', ') + '.'
    );
    return out.join('\n');
  }

  /* ------------------------------------------------- HTML-отчёт (печать/PDF)
     Считаем те же ctx-цифры, что и в Markdown: здесь только рендер, без новой математики.
     Приложения A/B (словарь полей и методика) в печать не попадают — они для аналитика. */

  var SEVERITY = {
    critical: { label: 'Критично', cls: 'crit' },
    warning: { label: 'Внимание', cls: 'warn' },
    info: { label: 'К наблюдению', cls: 'info' }
  };

  function escHtml(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  /** Жирный шрифт и `код` из Markdown-строк; всё остальное экранируется. */
  function inlineHtml(s) {
    return escHtml(s)
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/`([^`]+)`/g, '<code>$1</code>');
  }

  function splitRow(line) {
    return line.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map(function (c) { return c.trim(); });
  }

  function isSepRow(cells) {
    return cells.length > 0 && cells.every(function (c) { return /^:?-{2,}:?$/.test(c); });
  }

  function mdBlocks(lines) {
    var out = [], i = 0, l = lines || [];
    while (i < l.length) {
      var line = l[i];
      if (!line || !String(line).trim()) { i++; continue; }
      if (line.charAt(0) === '|') {
        var rows = [];
        while (i < l.length && l[i].charAt(0) === '|') { rows.push(splitRow(l[i])); i++; }
        out.push({ type: 'table', rows: rows.filter(function (c) { return !isSepRow(c); }) });
        continue;
      }
      if (line.indexOf('### ') === 0) { out.push({ type: 'h3', text: line.slice(4) }); i++; continue; }
      if (line.indexOf('# ') === 0) { out.push({ type: 'h3', text: line.slice(2) }); i++; continue; }
      if (line.indexOf('> ') === 0) { out.push({ type: 'quote', text: line.slice(2) }); i++; continue; }
      if (line.indexOf('- ') === 0) {
        var items = [];
        while (i < l.length && l[i].indexOf('- ') === 0) { items.push(l[i].slice(2)); i++; }
        out.push({ type: 'list', items: items });
        continue;
      }
      out.push({ type: 'p', text: line });
      i++;
    }
    return out;
  }

  /** Таблица «Показатель | Значение | Комментарий» — это KPI, а не таблица: делаем карточки. */
  function renderBlock(b) {
    if (b.type === 'h3') return '<h3>' + inlineHtml(b.text) + '</h3>';
    if (b.type === 'quote') return '<p class="callout">' + inlineHtml(b.text) + '</p>';
    if (b.type === 'p') return '<p>' + inlineHtml(b.text) + '</p>';
    if (b.type === 'list') {
      return '<ul class="ticks">' + b.items.map(function (x) { return '<li>' + inlineHtml(x) + '</li>'; }).join('') + '</ul>';
    }
    var rows = b.rows;
    if (!rows.length) return '';
    if (rows.length > 1 && /показатель/i.test(rows[0][0])) {
      return '<div class="kpis">' + rows.slice(1).map(function (r) {
        return '<div class="kpi"><span class="kpi-label">' + inlineHtml(r[0]) + '</span>' +
          '<span class="kpi-value">' + inlineHtml(r[1] || '—') + '</span>' +
          (r[2] ? '<span class="kpi-note">' + inlineHtml(r[2]) + '</span>' : '') + '</div>';
      }).join('') + '</div>';
    }
    return '<table><thead><tr>' + rows[0].map(function (c) { return '<th>' + inlineHtml(c) + '</th>'; }).join('') +
      '</tr></thead><tbody>' + rows.slice(1).map(function (r) {
        return '<tr>' + r.map(function (c, i) {
          return '<td' + (i ? ' class="num"' : '') + '>' + inlineHtml(c) + '</td>';
        }).join('') + '</tr>';
      }).join('') + '</tbody></table>';
  }

  function renderRisks(hits) {
    var counts = { critical: 0, warning: 0, info: 0 };
    hits.forEach(function (h) { counts[h.sev in counts ? h.sev : 'info']++; });
    var legend = ['critical', 'warning', 'info'].filter(function (k) { return counts[k]; }).map(function (k) {
      return '<span class="badge ' + SEVERITY[k].cls + '">' + SEVERITY[k].label + ' · ' + counts[k] + '</span>';
    }).join(' ');
    return '<div class="legend">' + legend + '</div><div class="risks">' + hits.map(function (h) {
      var sv = SEVERITY[h.sev] || SEVERITY.info;
      return '<article class="risk ' + sv.cls + '">' +
        '<div class="risk-top"><span class="badge ' + sv.cls + '">' + sv.label + '</span>' +
        '<h3 class="risk-label">' + escHtml(h.label) + '</h3>' +
        '<span class="risk-count">' + h.count + ' SKU</span></div>' +
        '<p class="risk-worst">Худший случай: ' + inlineHtml(h.worst) + '</p>' +
        '<ul class="risk-items">' + h.items.map(function (it) {
          return '<li><code>' + escHtml(it.nmId) + '</code> ' + escHtml(it.title) +
            ' <span class="metric">' + inlineHtml(it.metric) + '</span></li>';
        }).join('') + (h.rest ? '<li class="more">… ещё ' + h.rest + ' SKU по этому же правилу</li>' : '') + '</ul>' +
        '<p class="risk-action"><span class="act">Что делать</span>' + escHtml(h.action) + '</p>' +
        '</article>';
    }).join('') + '</div>';
  }

  function renderHtml(report) {
    var mm = report.meta || {};
    var raw = report.rawRows === undefined ? report.rows : report.rawRows;
    var uniq = report.uniqueRows === undefined ? report.rows : report.uniqueRows;
    var chips = [
      { k: 'Селлер', v: (mm.path || '—') + (mm.sellerName ? ' · ' + mm.sellerName : '') },
      { k: 'Период', v: (mm.d1 || '—') + ' → ' + (mm.d2 || '—') + (report.periodDays ? ' (' + report.periodDays + ' дн.)' : '') },
      { k: 'Артикулов', v: String(uniq) + (raw !== uniq ? ' из ' + raw + ' строк выгрузки' : '') },
      { k: 'Собран', v: new Date(report.generatedAt).toLocaleString('ru-RU') }
    ];
    var parts = ['<header class="rp-head">',
      '<p class="rp-kicker">Wildberries · данные MPStats · экспресс-аудит</p>',
      '<h1>' + escHtml(mm.sellerName || ('Селлер ' + (mm.path || '—'))) + '</h1>',
      '<div class="chips">' + chips.map(function (c) {
        return '<span class="chip"><b>' + escHtml(c.k) + '</b>' + inlineHtml(c.v) + '</span>';
      }).join('') + '</div>',
      '</header>'];
    if (raw !== uniq) {
      parts.push('<p class="callout dup">В выгрузке ' + report.duplicateRows + ' повторов по артикулу (' +
        qty(raw / uniq) + ' строк на артикул). Все суммы ниже посчитаны по уникальным артикулам.</p>');
    }
    report.sections.forEach(function (s) {
      parts.push('<section class="sec">');
      parts.push('<h2>' + inlineHtml(s.title) + '</h2>');
      if (s.status === 'unresolved') {
        parts.push('<p class="callout">Раздел не рассчитан: в данных нет полей ' +
          escHtml(missingNames(s.missing).join(', ')) + '.</p>');
      } else if (s.id === 'risks' && s.hits && s.hits.length) {
        parts.push(renderRisks(s.hits));
      } else {
        mdBlocks(s.lines).forEach(function (b) { parts.push(renderBlock(b)); });
      }
      parts.push('</section>');
    });
    parts.push('<footer class="rp-foot">Сформировано расширением «MPStats Express Exporter &amp; Auditor». ' +
      'Все разделы считаются по одной выборке уникальных артикулов, совмещать цифры вручную не нужно.</footer>');
    return parts.join('\n');
  }

  global.MPXAudit = {
    VERSION: VERSION,
    METRICS: METRICS,
    RULES: RULES,
    SECTIONS: SECTIONS,
    THRESHOLDS: THRESHOLDS,
    resolveFields: resolveFields,
    buildReport: buildReport,
    renderMarkdown: renderMarkdown,
    renderHtml: renderHtml,
    dedupeRows: dedupeRows,
    getDeep: getDeep,
    num: num,
    totals: totals
  };
})(typeof window !== 'undefined' ? window : globalThis);
