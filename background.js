/**
 * background.js — service worker: только бейдж и глобальный сброс.
 */
var BADGE_COLOR = '#22d3ee';

chrome.runtime.onInstalled.addListener(function () {
  chrome.action.setBadgeBackgroundColor({ color: BADGE_COLOR });
});

chrome.runtime.onMessage.addListener(function (req, sender, respond) {
  if (!req || !req.type) return;

  if (req.type === 'mpx:badge') {
    var tabId = sender && sender.tab ? sender.tab.id : undefined;
    var n = Number(req.count) || 0;
    var text = n <= 0 ? '' : n > 999 ? '999+' : String(n);
    var opts = tabId === undefined ? { text: text } : { text: text, tabId: tabId };
    chrome.action.setBadgeText(opts);
    if (tabId !== undefined) chrome.action.setBadgeBackgroundColor({ color: BADGE_COLOR, tabId: tabId });
    respond({ ok: true });
    return true;
  }

  if (req.type === 'mpx:clearAll') {
    chrome.storage.local.remove(['mpx:session:v1', 'mpx:archive:v1', 'mpx:report:v1'], function () {
      chrome.tabs.query({ url: '*://*.mpstats.io/*' }, function (tabs) {
        (tabs || []).forEach(function (t) {
          if (t.id === undefined) return;
          try {
            chrome.tabs.sendMessage(t.id, { type: 'mpx:clear' }, function () {
              void chrome.runtime.lastError;
            });
            chrome.action.setBadgeText({ text: '', tabId: t.id });
          } catch (e) {}
        });
      });
      respond({ ok: true });
    });
    return true;
  }
});
