'use strict';

/*
 * Tampermonkey 更新助手 — background service worker
 *
 * Chrome isolates extension pages from each other, so this extension cannot
 * read or click Tampermonkey's dashboard or update prompts directly. It asks a
 * small Windows helper (native messaging) to drive those pages with Windows UI
 * Automation.
 *
 * Background mode: every scan uses a dedicated worker window. It is briefly
 * focused and warmed up (UI Automation needs one real focus event to expose the
 * page), then minimised. Update prompts opened by Tampermonkey are moved out
 * of the user's window into that minimised window immediately. The helper
 * checks scripts and confirms prompts there, restoring the foreground window
 * after each UI Automation action. At the end the original foreground app is
 * restored.
 */

const TM_ID = 'dhdgffkkebhmkfjojejmpbldmpobfkfo';
const HOST = 'com.tampermonkey.update_helper';
const ALARM = 'tm-auto-update';
const DASHBOARD_URL = `chrome-extension://${TM_ID}/options.html#nav=installed`;
const DEFAULT_SETTINGS = { enabled: true, mode: 'interval', intervalMinutes: 60, dailyTime: '08:00', includeModified: false };
const VALID_INTERVALS = [15, 30, 60, 180, 360, 720, 1440];
const DAILY_TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const ASK_WAIT_QUIET_MS = 2500;
const ASK_WAIT_MIN_MS = 1200;
const ASK_WAIT_MAX_MS = 30000;
const WORKER_RENDER_SETTLE_MS = 300;
// Chrome rejects `state: 'minimized'` together with bounds, so the worker is
// created minimised without bounds and moved to this rectangle when shown.
const WORKER_BOUNDS = { left: 40, top: 40, width: 1000, height: 720 };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...args) => console.log('[TM 更新助手]', ...args);

class ScanError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ScanError';
    this.code = code;
  }
}

class ScanCancelled extends Error {
  constructor() {
    super('检查已取消');
    this.name = 'ScanCancelled';
  }
}

/* ------------------------------------------------------------------ */
/* Native messaging                                                    */
/* ------------------------------------------------------------------ */

let nativePort = null;
let nativeSeq = 0;
const nativePending = new Map();

function connectNative() {
  if (nativePort) return nativePort;
  const port = chrome.runtime.connectNative(HOST);
  nativePort = port;

  port.onMessage.addListener((message) => {
    if (!message || !message.id) return;
    const pending = nativePending.get(message.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    nativePending.delete(message.id);
    pending.resolve(message);
  });

  port.onDisconnect.addListener(() => {
    const lastError = chrome.runtime.lastError;
    const detail = lastError && lastError.message ? lastError.message : '与本地辅助程序的连接已断开';
    const code = /not found|not installed|找不到/i.test(detail) ? 'HOST_NOT_FOUND' : 'HOST_DISCONNECTED';
    if (nativePort === port) nativePort = null;
    for (const pending of nativePending.values()) {
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, code, message: detail });
    }
    nativePending.clear();
  });

  return port;
}

function callNative(cmd, payload = {}, timeoutMs = 20000) {
  return new Promise((resolve) => {
    let port;
    try {
      port = connectNative();
    } catch (err) {
      resolve({ ok: false, code: 'HOST_NOT_FOUND', message: (err && err.message) || String(err) });
      return;
    }
    const id = String(++nativeSeq);
    const timer = setTimeout(() => {
      if (nativePending.delete(id)) {
        resolve({ ok: false, code: 'TIMEOUT', message: '本地辅助程序响应超时' });
        // A stuck UI Automation call must not block later commands on the
        // same native host. Closing the port terminates that host process.
        try {
          if (nativePort) nativePort.disconnect();
        } catch (_) { /* ignore */ }
      }
    }, timeoutMs);
    nativePending.set(id, { resolve, timer });
    try {
      port.postMessage({ id, cmd, ...payload });
    } catch (err) {
      clearTimeout(timer);
      nativePending.delete(id);
      resolve({ ok: false, code: 'HOST_DISCONNECTED', message: (err && err.message) || String(err) });
    }
  });
}

function disconnectNative() {
  const port = nativePort;
  nativePort = null;
  if (port) {
    try { port.disconnect(); } catch (_) { /* ignore */ }
  }
  for (const pending of nativePending.values()) {
    clearTimeout(pending.timer);
    pending.resolve({ ok: false, code: 'HOST_DISCONNECTED', message: '连接已关闭' });
  }
  nativePending.clear();
}

function nativeErrorMessage(res) {
  const code = res && res.code;
  const map = {
    HOST_NOT_FOUND: '未找到本地辅助程序。请先运行 native/install.ps1 完成注册，然后重试。',
    HOST_DISCONNECTED: '本地辅助程序连接已断开。请确认 native/install.ps1 已运行，必要时重启 Chrome。',
    TIMEOUT: '本地辅助程序响应超时。后台检查窗口可能尚未就绪，或桌面处于锁定状态，请重试。',
    NO_WORKER_WINDOW: '后台检查窗口尚未准备好，请重试。',
    NOT_DASHBOARD: '无法读取后台的 Tampermonkey 已安装脚本面板。请确认 Tampermonkey 已启用，且没有其他弹窗遮挡检查。',
    LOCAL_MODIFIED: 'Tampermonkey 检测到脚本被手动修改，已保留本地版本。',
    NOT_UPDATE_PROMPT: '后台窗口尚未显示 Tampermonkey 的更新确认页。',
    NO_CONFIRM_BUTTON: '更新确认页中找不到“更新”按钮。',
    NO_INVOKE_PATTERN: '更新确认页的“更新”按钮无法点击。',
    CONFIRM_FAILED: '点击“更新”确认按钮失败。',
    TAB_CLOSED: '更新确认页已经关闭。',
    CHECK_FAILED: '无法在后台触发 Tampermonkey 更新检查。',
    READ_FAILED: '无法在更新后读取后台的脚本列表。'
  };
  return map[code] || (res && res.message) || '本地辅助程序返回了未知错误。';
}

/* ------------------------------------------------------------------ */
/* Settings, alarm, Tampermonkey status                                */
/* ------------------------------------------------------------------ */

async function getSettings() {
  const data = await chrome.storage.local.get('settings');
  const stored = data.settings || {};
  const settings = { ...DEFAULT_SETTINGS, ...stored };
  if (stored.mode !== 'interval' && stored.mode !== 'daily') {
    // Legacy data: v1.1.x stored only intervalMinutes; the daily-only build stored only dailyTime.
    settings.mode = stored.intervalMinutes === undefined && stored.dailyTime !== undefined ? 'daily' : 'interval';
  }
  return settings;
}

function parseDailyTime(value) {
  const match = DAILY_TIME_RE.exec(String(value || '').trim());
  if (!match) return null;
  return { hours: Number(match[1]), minutes: Number(match[2]) };
}

function normalizeDailyTime(value) {
  return parseDailyTime(value) ? String(value).trim() : DEFAULT_SETTINGS.dailyTime;
}

// Local-clock next occurrence of HH:MM strictly after `timestamp`.
function nextDailyRun(timestamp, dailyTime) {
  const parsed = parseDailyTime(dailyTime) || parseDailyTime(DEFAULT_SETTINGS.dailyTime);
  const next = new Date(timestamp);
  next.setHours(parsed.hours, parsed.minutes, 0, 0);
  if (next.getTime() <= timestamp) next.setDate(next.getDate() + 1);
  return next.getTime();
}

// mode 'interval': periodic alarm every N minutes (as in v1.1.x).
// mode 'daily': a one-shot alarm at the next local HH:MM; when it fires, the
// alarm listener schedules the following day's alarm.
async function configureAlarm(settings, afterTs = Date.now()) {
  const existing = await chrome.alarms.get(ALARM).catch(() => null);
  if (!settings.enabled) {
    if (existing) await chrome.alarms.clear(ALARM);
    return;
  }
  if (settings.mode === 'daily') {
    const next = nextDailyRun(afterTs, normalizeDailyTime(settings.dailyTime));
    if (existing && existing.periodInMinutes === undefined && existing.scheduledTime === next) return;
    if (existing) await chrome.alarms.clear(ALARM);
    await chrome.alarms.create(ALARM, { when: next });
    return;
  }
  const period = VALID_INTERVALS.includes(Number(settings.intervalMinutes))
    ? Number(settings.intervalMinutes)
    : DEFAULT_SETTINGS.intervalMinutes;
  if (existing && existing.periodInMinutes === period) return;
  if (existing) await chrome.alarms.clear(ALARM);
  await chrome.alarms.create(ALARM, { delayInMinutes: period, periodInMinutes: period });
}

async function updateSettings(patch) {
  const current = await getSettings();
  const next = { ...current };
  if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
  if (typeof patch.includeModified === 'boolean') next.includeModified = patch.includeModified;
  if (patch.mode !== undefined) {
    if (patch.mode !== 'interval' && patch.mode !== 'daily') {
      return { ok: false, error: '不支持的检查方式。' };
    }
    next.mode = patch.mode;
  }
  if (patch.intervalMinutes !== undefined) {
    const interval = Number(patch.intervalMinutes);
    if (!VALID_INTERVALS.includes(interval)) {
      return { ok: false, error: '不支持的检查频率。' };
    }
    next.intervalMinutes = interval;
  }
  if (patch.dailyTime !== undefined) {
    const dailyTime = String(patch.dailyTime || '').trim();
    if (!parseDailyTime(dailyTime)) {
      return { ok: false, error: '时间格式无效，请使用 24 小时制 HH:MM。' };
    }
    next.dailyTime = dailyTime;
  }
  await chrome.storage.local.set({ settings: next });
  await configureAlarm(next);
  return { ok: true, settings: next };
}

async function getTampermonkeyInfo() {
  try {
    const info = await chrome.management.get(TM_ID);
    return { installed: true, enabled: Boolean(info.enabled), version: info.version || null };
  } catch (_) {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Tab helpers                                                          */
/* ------------------------------------------------------------------ */

function isAskTab(tab) {
  return Boolean(tab && typeof tab.url === 'string' &&
    tab.url.startsWith(`chrome-extension://${TM_ID}/ask.html`));
}

function isDashboardTab(tab) {
  return Boolean(tab && typeof tab.url === 'string' &&
    tab.url.startsWith(`chrome-extension://${TM_ID}/options.html`) &&
    /[?#&]nav=installed(?:[&#]|$)/.test(tab.url));
}

async function getOriginTab() {
  try {
    const win = await chrome.windows.getLastFocused({ populate: false });
    if (!win) return null;
    const tabs = await chrome.tabs.query({ active: true, windowId: win.id });
    if (tabs.length && tabs[0].id != null) {
      return { tabId: tabs[0].id, windowId: win.id };
    }
  } catch (err) {
    log('getOriginTab failed', err);
  }
  return null;
}

// Used only by the explicit "open dashboard" button. Scans never call this.
async function focusTab(tabId, windowId) {
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch (_) {
    return false;
  }
  try {
    await chrome.tabs.update(tabId, { active: true });
  } catch (err) {
    log('activate tab failed', err);
    return false;
  }
  try {
    const win = await chrome.windows.get(tab.windowId || windowId);
    if (win.state === 'minimized') {
      await chrome.windows.update(win.id, { state: 'normal' });
    }
    await chrome.windows.update(win.id, { focused: true });
  } catch (err) {
    log('focus window failed', err);
  }
  await sleep(350);
  return true;
}

async function waitForTabComplete(tabId, timeoutMs = 12000) {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < timeoutMs) {
    try {
      last = await chrome.tabs.get(tabId);
    } catch (_) {
      return null;
    }
    if (last.status === 'complete') return last;
    await sleep(120);
  }
  return last;
}

async function waitForDashboardReady(tabId, timeoutMs = 12000) {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < timeoutMs) {
    try {
      last = await chrome.tabs.get(tabId);
    } catch (_) {
      return null;
    }
    if (last.status === 'complete' && isDashboardTab(last)) return last;
    await sleep(120);
  }
  return last;
}

async function openDashboard() {
  const tabs = await chrome.tabs.query({});
  let tab = tabs.find(isDashboardTab) || null;
  if (!tab) {
    tab = await chrome.tabs.create({ url: DASHBOARD_URL, active: true });
  } else {
    try { await chrome.tabs.reload(tab.id); } catch (_) { /* ignore */ }
  }
  await waitForDashboardReady(tab.id);
  const current = await chrome.tabs.get(tab.id).catch(() => tab);
  await focusTab(tab.id, current.windowId);
  return { tab: current };
}

async function closeTabQuiet(tabId) {
  try { await chrome.tabs.remove(tabId); } catch (_) { /* already closed */ }
}

/*
 * Update prompts that this extension left open on purpose (protected local
 * modifications, or a prompt whose confirmation failed). They are remembered
 * so a later scan can confirm them after the user turns protection off,
 * instead of treating them as unrelated tabs and ignoring them forever.
 */
async function loadDeferredAsks() {
  try {
    const data = await chrome.storage.local.get('deferredAskTabs');
    const entries = Array.isArray(data.deferredAskTabs) ? data.deferredAskTabs : [];
    const askTabs = (await chrome.tabs.query({})).filter(isAskTab);
    const byId = new Map(askTabs.map((tab) => [tab.id, tab]));
    const kept = entries.filter((entry) => {
      const tab = byId.get(entry.tabId);
      return Boolean(tab && tab.url === entry.url);
    });
    if (kept.length !== entries.length) {
      await chrome.storage.local.set({ deferredAskTabs: kept });
    }
    return kept;
  } catch (_) {
    return [];
  }
}

function rememberDeferredAsk(list, tab, scriptName) {
  const entry = { tabId: tab.id, url: tab.url, scriptName: scriptName || '', at: Date.now() };
  const idx = list.findIndex((item) => item.tabId === tab.id);
  if (idx >= 0) list[idx] = entry; else list.push(entry);
}

function forgetDeferredAsk(list, tabId) {
  const idx = list.findIndex((item) => item.tabId === tabId);
  if (idx >= 0) list.splice(idx, 1);
}

async function saveDeferredAsks(list) {
  try { await chrome.storage.local.set({ deferredAskTabs: list }); } catch (_) { /* ignore */ }
}

/* ------------------------------------------------------------------ */
/* Worker window + prompt relocation                                   */
/* ------------------------------------------------------------------ */

let relocator = null;
let activeScanState = null;
let scanPromise = null;

function isEligibleAsk(ctx, tab) {
  return isAskTab(tab) &&
    !ctx.processedAskIds.has(tab.id) &&
    (!ctx.ignoredAskIds.has(tab.id) || ctx.deferredIds.has(tab.id));
}

async function relocateAskTab(tabId, state) {
  let tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || !state.active || !isEligibleAsk(state.ctx, tab) || tab.windowId === state.windowId) {
    return false;
  }
  const sourceWindowId = tab.windowId;
  const previousTabId = state.activeTabsByWindow.get(sourceWindowId) || null;

  // Tampermonkey opens the prompt as the active tab of the user's window.
  // Hand the user's tab straight back (the prompt keeps loading in the
  // background), so the page they were viewing is never replaced for the
  // whole page-load duration.
  if (tab.active) {
    await chrome.tabs.update(tabId, { active: false }).catch(() => {});
    if (previousTabId && previousTabId !== tabId) {
      await chrome.tabs.update(previousTabId, { active: true }).catch(() => {});
    }
  }

  // Let the prompt finish loading while it is still in a normal visible
  // window (even if only briefly): Chrome only builds the page accessibility
  // tree for a tab that has actually rendered. Moving it to the minimised
  // worker while it is still loading leaves UI Automation with browser chrome
  // only (the tab title/URL are there, but no document or buttons).
  await waitForTabComplete(tabId, 8000);
  tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || !state.active || !isEligibleAsk(state.ctx, tab) || tab.windowId === state.windowId) {
    return false;
  }

  let moved = null;
  try {
    moved = await chrome.tabs.move(tabId, { windowId: state.windowId, index: -1 });
  } catch (err) {
    // The prompt may have been answered or closed before we could move it.
    log('move ask tab failed', err && err.message ? err.message : err);
    return false;
  }
  if (!moved) return false;

  // Usually the page is already complete; wait briefly in case the move
  // restarted a pending navigation.
  await waitForTabComplete(tabId, 3000);

  // Keep the dashboard as the worker's active tab while the helper is still
  // walking its rows. Prompts are activated one-by-one only afterwards.
  await chrome.tabs.update(state.dashboardTabId, { active: true }).catch(() => {});
  if (tab.active && previousTabId && previousTabId !== tabId) {
    const previous = await chrome.tabs.get(previousTabId).catch(() => null);
    if (previous && previous.windowId === sourceWindowId) {
      await chrome.tabs.update(previousTabId, { active: true }).catch(() => {});
    }
  }
  state.movedAskIds.add(tabId);
  log('moved update prompt to worker', tabId, 'from window', sourceWindowId);
  return true;
}

function trackRelocation(tabId, state) {
  if (!state || !state.active || state.pendingIds.has(tabId)) return;
  state.pendingIds.add(tabId);
  const promise = relocateAskTab(tabId, state).catch((err) => {
    log('relocate prompt failed', err && err.message ? err.message : err);
  }).finally(() => {
    state.pendingIds.delete(tabId);
    state.pending.delete(promise);
  });
  state.pending.add(promise);
}

chrome.tabs.onCreated.addListener((tab) => {
  if (relocator && relocator.active && isAskTab(tab)) {
    trackRelocation(tab.id, relocator);
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (relocator && relocator.active && isAskTab(tab) && tab.windowId !== relocator.windowId) {
    trackRelocation(tabId, relocator);
  }
});

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  const state = relocator;
  if (!state || !state.active || windowId === state.windowId) return;
  chrome.tabs.get(tabId).then((tab) => {
    if (relocator === state && state.active && tab && tab.windowId === windowId && !isAskTab(tab)) {
      state.activeTabsByWindow.set(windowId, tabId);
    }
  }).catch(() => {});
});

async function createWorkerWindow() {
  // Created minimised so the window never flashes on screen before the first
  // (short) warm-up pulse. Chrome forbids combining state 'minimized' with
  // left/top/width/height ("Invalid value for state").
  const win = await chrome.windows.create({
    url: DASHBOARD_URL,
    focused: false,
    state: 'minimized',
    type: 'normal'
  });
  const tabs = await chrome.tabs.query({ windowId: win.id });
  const dashboard = tabs.find(isDashboardTab) || tabs[0] || (win.tabs && win.tabs[0]);
  if (!dashboard) {
    try { await chrome.windows.remove(win.id); } catch (_) { /* ignore */ }
    throw new ScanError('WORKER_FAILED', '无法创建后台检查窗口。');
  }
  return { windowId: win.id, dashboardTabId: dashboard.id };
}

async function warmWorkerForCheck(ctx) {
  const worker = ctx.worker;
  // UI Automation exposes a Chrome page tree only after the window has had a
  // real focus event at least once. Keep that foreground pulse as short as
  // possible: restore + reload the dashboard immediately, hide the window as
  // soon as the page is complete, and let the helper's retry loop wait for the
  // table to become readable.
  ctx.focusTouched = true;
  await chrome.windows.update(worker.windowId, { focused: true, state: 'normal', ...WORKER_BOUNDS });
  await chrome.tabs.reload(worker.dashboardTabId).catch(() => {});
  const tab = await waitForDashboardReady(worker.dashboardTabId);
  if (!tab) throw new ScanError('WORKER_FAILED', '后台 Tampermonkey 面板加载超时。');
  await sleep(WORKER_RENDER_SETTLE_MS);
  await chrome.windows.update(worker.windowId, { state: 'minimized' });

  // Make the user's Chrome window Chrome's "last focused" window so
  // Tampermonkey opens any new prompt there (it is deactivated on creation and
  // moved into the worker right away), then give the OS foreground straight
  // back to whatever app the user was using.
  if (ctx.origin) {
    await chrome.windows.update(ctx.origin.windowId, { focused: true }).catch((err) => {
      log('could not refocus origin window after warm-up', err);
    });
    await sleep(40);
  }
  await restoreInitialForeground(ctx);
}

/*
 * A prompt that was opened in the minimised worker may never have painted, so
 * its moved copy can be left without a UI Automation document. Give that one
 * prompt a brief real render in the worker window, minimise again and restore
 * the user's foreground app before retrying.
 */
async function warmWorkerForPrompt(ctx, tab) {
  const worker = ctx.worker;
  if (!worker) return;
  log('prompt document not available; briefly warming worker for prompt', tab.id);
  ctx.focusTouched = true;
  await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
  await chrome.windows.update(worker.windowId, { focused: true, state: 'normal', ...WORKER_BOUNDS });
  await waitForTabComplete(tab.id, 3000);
  await sleep(WORKER_RENDER_SETTLE_MS);
  await chrome.windows.update(worker.windowId, { state: 'minimized' });
  await restoreInitialForeground(ctx);
}

async function reloadWorkerForRead(ctx, restoreFocus = true) {
  const worker = ctx.worker;
  await chrome.tabs.update(worker.dashboardTabId, { active: true }).catch(() => {});
  ctx.focusTouched = true;
  await chrome.windows.update(worker.windowId, { focused: true, state: 'normal', ...WORKER_BOUNDS });
  await chrome.tabs.reload(worker.dashboardTabId).catch(() => {});
  const tab = await waitForDashboardReady(worker.dashboardTabId);
  if (!tab) throw new ScanError('WORKER_FAILED', '后台 Tampermonkey 面板加载超时。');
  await sleep(WORKER_RENDER_SETTLE_MS);
  await chrome.windows.update(worker.windowId, { state: 'minimized' });
  if (restoreFocus) await restoreInitialForeground(ctx);
}

async function restoreInitialForeground(ctx) {
  if (ctx.initialForeground) {
    const res = await callNative('restore_foreground', { hwnd: ctx.initialForeground }, 8000);
    if (res && res.ok) {
      ctx.foregroundRestored = true;
      return true;
    }
    log('restore previous foreground failed', res);
  }
  if (ctx.focusTouched && ctx.origin) {
    try {
      await chrome.windows.update(ctx.origin.windowId, { focused: true });
      ctx.foregroundRestored = true;
      return true;
    } catch (err) {
      log('fallback focus origin failed', err);
    }
  }
  return false;
}

async function cleanupWorker(ctx) {
  const worker = ctx.worker;
  if (!worker) return;
  let remaining = 0;
  try {
    const tabs = await chrome.tabs.query({ windowId: worker.windowId });
    const asks = tabs.filter(isAskTab);
    for (const tab of asks) {
      const oldEntry = ctx.deferredAsks.find((item) => item.tabId === tab.id) || null;
      let moved = null;
      if (ctx.origin) {
        try {
          moved = await chrome.tabs.move(tab.id, { windowId: ctx.origin.windowId, index: -1 });
        } catch (err) {
          log('could not move deferred prompt out of worker', err && err.message ? err.message : err);
        }
      }
      if (moved) {
        if (!ctx.deferredIds.has(tab.id)) {
          rememberDeferredAsk(ctx.deferredAsks, moved, oldEntry ? oldEntry.scriptName : '');
          ctx.deferredIds.add(tab.id);
        }
      } else {
        remaining++;
        if (!ctx.deferredIds.has(tab.id)) {
          rememberDeferredAsk(ctx.deferredAsks, tab, oldEntry ? oldEntry.scriptName : '');
          ctx.deferredIds.add(tab.id);
        }
      }
    }
    if (ctx.deferredAsks.length) await saveDeferredAsks(ctx.deferredAsks);
    if (remaining === 0) {
      try { await chrome.windows.remove(worker.windowId); } catch (_) { /* already closed */ }
      ctx.worker = null;
    } else {
      log('worker left open because', remaining, 'prompt(s) could not be moved');
    }
  } catch (err) {
    log('cleanupWorker error', err && err.message ? err.message : err);
  }
}

/* ------------------------------------------------------------------ */
/* Native command wrappers (worker window; no foreground activation)    */
/* ------------------------------------------------------------------ */

async function nativeCheckAll() {
  let last = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    last = await callNative('check_all', {}, 120000);
    if (last && last.ok) return last;
    if (last && (last.code === 'NO_WORKER_WINDOW' || last.code === 'NOT_DASHBOARD')) {
      await sleep(350);
      continue;
    }
    return last || { ok: false, code: 'NO_RESPONSE', message: '本地辅助程序没有响应。' };
  }
  return last || { ok: false, code: 'NOT_DASHBOARD', message: '无法读取后台 Tampermonkey 面板。' };
}

async function nativeReadVersions() {
  let last = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    last = await callNative('read_versions', {}, 20000);
    if (last && last.ok) return last;
    if (last && (last.code === 'NO_WORKER_WINDOW' || last.code === 'NOT_DASHBOARD')) {
      await sleep(350);
      continue;
    }
    return last || { ok: false, code: 'NO_RESPONSE', message: '本地辅助程序没有响应。' };
  }
  return last || { ok: false, code: 'NOT_DASHBOARD', message: '无法读取后台 Tampermonkey 面板。' };
}

async function nativeConfirmAsk(tab, protectModified) {
  let last = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    const exists = await chrome.tabs.get(tab.id).catch(() => null);
    if (!exists) {
      return { ok: false, code: 'TAB_CLOSED', message: '更新确认页已经关闭。' };
    }
    last = await callNative('confirm_ask', { protectModified }, 20000);
    if (last && last.ok) return last;
    if (last && (last.code === 'NOT_UPDATE_PROMPT' || last.code === 'NO_WORKER_WINDOW')) {
      await sleep(350);
      continue;
    }
    return last || { ok: false, code: 'NO_RESPONSE', message: '本地辅助程序没有响应。' };
  }
  return last || { ok: false, code: 'NOT_UPDATE_PROMPT', message: '无法识别后台更新确认页。' };
}

async function waitForTabGone(tabId, timeoutMs = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const exists = await chrome.tabs.get(tabId).catch(() => null);
    if (!exists) return true;
    await sleep(150);
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* Scan orchestration                                                   */
/* ------------------------------------------------------------------ */

async function setProgress(patch) {
  if (!activeScanState) return;
  Object.assign(activeScanState, patch);
  try {
    await chrome.storage.local.set({ activeScan: activeScanState });
  } catch (_) { /* ignore */ }
}

function cancelRequested() {
  return Boolean(activeScanState && activeScanState.cancelRequested);
}

function initialScan(trigger) {
  return {
    phase: 'opening',
    trigger,
    startedAt: Date.now(),
    total: 0,
    processed: 0,
    current: null,
    updatedCount: 0,
    upToDateCount: 0,
    skippedCount: 0,
    failedCount: 0,
    cancelRequested: false
  };
}

async function startScan(trigger = 'manual') {
  if (scanPromise) {
    return { ok: false, error: '已有检查正在进行，请稍候。' };
  }
  const settings = await getSettings();
  if (trigger === 'alarm' && !settings.enabled) {
    return { ok: false, error: '自动检查已关闭。' };
  }
  const scan = initialScan(trigger);
  activeScanState = scan;
  await chrome.storage.local.set({ activeScan: scan });
  try { await chrome.action.setBadgeText({ text: '' }); } catch (_) { /* ignore */ }

  scanPromise = runScan(trigger, settings).catch((err) => {
    log('scan fatal', err);
  }).finally(async () => {
    scanPromise = null;
    activeScanState = null;
    disconnectNative();
    try { await chrome.storage.local.set({ activeScan: null }); } catch (_) { /* ignore */ }
  });
  return { ok: true, started: true };
}

async function finishReport(report) {
  await chrome.storage.local.set({ lastReport: report, lastCheckAt: Date.now() });
  await updateBadge(report);
}

async function updateBadge(report) {
  try {
    if (report && report.status === 'error') {
      await chrome.action.setBadgeBackgroundColor({ color: '#c62828' });
      await chrome.action.setBadgeText({ text: '!' });
    } else if (report && Array.isArray(report.updated) && report.updated.length > 0) {
      await chrome.action.setBadgeBackgroundColor({ color: '#1b7f4b' });
      await chrome.action.setBadgeText({ text: String(report.updated.length) });
    } else {
      await chrome.action.setBadgeText({ text: '' });
    }
  } catch (_) { /* ignore */ }
}

function buildReport(before, after, ctx) {
  const remaining = Array.isArray(after) ? after.slice() : [];
  const updated = [];
  const upToDate = [];
  let skipped = ctx.skippedItems.slice();
  let failed = ctx.failedItems.slice();

  for (let i = 0; i < before.length; i++) {
    const oldRow = before[i];
    let idx = remaining.findIndex((row) => row.name === oldRow.name);
    if (idx < 0 && i < remaining.length && remaining[i].name === oldRow.name) idx = i;
    if (idx < 0) {
      failed.push({ name: oldRow.name || '（未命名脚本）', reason: '更新后无法在脚本列表中读取该脚本。' });
      continue;
    }
    const nowRow = remaining.splice(idx, 1)[0];
    const key = oldRow.name || '';
    if (nowRow.version !== oldRow.version) {
      updated.push({ name: oldRow.name || '（未命名脚本）', from: oldRow.version || '?', to: nowRow.version || '新版本' });
    } else if (ctx.skippedNames.has(key)) {
      // Already recorded with the local-modification reason.
    } else if (ctx.failedNames.has(key)) {
      // Already recorded as a failed confirmation.
    } else {
      upToDate.push({ name: oldRow.name || '（未命名脚本）', version: oldRow.version || '' });
    }
  }

  const updatedNames = new Set(updated.map((item) => item.name));
  skipped = skipped.filter((item) => !updatedNames.has(item.name));
  failed = failed.filter((item) => !updatedNames.has(item.name));
  skipped = skipped.map((item) => {
    if (item.version) return item;
    const oldRow = before.find((row) => row.name === item.name);
    return { ...item, version: (oldRow && oldRow.version) || '' };
  });
  return { updated, upToDate, skipped, failed };
}

async function drainUpdatePrompts(ctx) {
  const waitStart = Date.now();
  let lastActivity = waitStart;

  while (true) {
    if (cancelRequested()) throw new ScanCancelled();
    const state = relocator;

    // Catch prompts that were created just before/after our listeners, or
    // deferred prompts left from an earlier scan.
    const allTabs = await chrome.tabs.query({});
    for (const tab of allTabs) {
      if (isEligibleAsk(ctx, tab) && tab.windowId !== ctx.worker.windowId) {
        trackRelocation(tab.id, state);
      }
    }
    if (state && state.pending.size) {
      await Promise.allSettled([...state.pending]);
    }

    let asks = (await chrome.tabs.query({ windowId: ctx.worker.windowId }))
      .filter((tab) => isAskTab(tab) && isEligibleAsk(ctx, tab));
    // A script can have both an older deferred prompt and a newly opened one
    // (Tampermonkey opened a fresh prompt even though the previous one was
    // still around). Confirm the fresh prompt first; once that update lands,
    // the older leftover prompt no longer has a page to confirm and is closed
    // below instead of being reported as a failure.
    const previouslyDeferred = new Set(ctx.deferredIds);
    asks.sort((a, b) =>
      Number(previouslyDeferred.has(a.id)) - Number(previouslyDeferred.has(b.id)));

    if (asks.length > 0) {
      for (const tab of asks) {
        if (cancelRequested()) throw new ScanCancelled();
        if (ctx.processedAskIds.has(tab.id)) continue;
        ctx.processedAskIds.add(tab.id);

        try {
          await waitForTabComplete(tab.id, 5000).catch(() => null);
          await sleep(220);
          await chrome.tabs.update(tab.id, { active: true });
        } catch (_) {
          // Prompt vanished before we activated it.
          continue;
        }
        await setProgress({ phase: 'checking', current: { name: '正在确认更新提示…', version: '' } });
        let res = await nativeConfirmAsk(tab, ctx.protectModified);
        let name = (res && res.scriptName) || '';
        const priorDeferred = ctx.deferredAsks.find((item) => item.tabId === tab.id);
        const staleDuplicateHint = Boolean(res && res.code === 'NOT_UPDATE_PROMPT' &&
          priorDeferred && priorDeferred.scriptName &&
          ctx.updatedPromptNames.has(priorDeferred.scriptName));
        if (res && res.code === 'NOT_UPDATE_PROMPT' && !staleDuplicateHint) {
          await warmWorkerForPrompt(ctx, tab);
          res = await nativeConfirmAsk(tab, ctx.protectModified);
          name = (res && res.scriptName) || '';
        }
        let staleDuplicate = false;
        if (res && res.ok) {
          ctx.updatedPromptNames.add(name);
          await setProgress({ updatedCount: ctx.updatedPromptNames.size });
          await waitForTabGone(tab.id, 3000);
        } else if (res && res.code === 'LOCAL_MODIFIED') {
          if (name) ctx.skippedNames.add(name);
          ctx.skippedItems.push({
            name: name || '（检测到手动修改的脚本）',
            version: '',
            reasonText: '检测到本地修改，已保留本地版本'
          });
          await setProgress({ skippedCount: ctx.skippedItems.length });
          // Deliberately leave this prompt open for the user to decide.
        } else if (res && res.code === 'NOT_UPDATE_PROMPT' && priorDeferred &&
                   priorDeferred.scriptName &&
                   ctx.updatedPromptNames.has(priorDeferred.scriptName)) {
          // An earlier prompt was deferred by a previous scan, but this scan
          // already confirmed a newer prompt for the same script. The old
          // page is now stale (Chrome exposes only its title/URL, no prompt
          // document), so close it quietly rather than leaving a broken
          // deferred tab and a false failure in the report.
          await closeTabQuiet(tab.id);
          await waitForTabGone(tab.id, 1200);
          log('closed stale duplicate prompt', tab.id, priorDeferred.scriptName);
          staleDuplicate = true;
        } else {
          if (name) ctx.failedNames.add(name);
          ctx.failedItems.push({
            name: name || '更新确认提示',
            reason: nativeErrorMessage(res)
          });
          await setProgress({ failedCount: ctx.failedItems.length });
        }

        const stillOpen = await chrome.tabs.get(tab.id).catch(() => null);
        if (staleDuplicate) {
          forgetDeferredAsk(ctx.deferredAsks, tab.id);
          ctx.deferredIds.delete(tab.id);
        } else if (stillOpen) {
          rememberDeferredAsk(ctx.deferredAsks, stillOpen, name);
          ctx.deferredIds.add(tab.id);
        } else {
          forgetDeferredAsk(ctx.deferredAsks, tab.id);
          ctx.deferredIds.delete(tab.id);
        }
        await saveDeferredAsks(ctx.deferredAsks);
        // Keep the dashboard active so the next prompt isn't accidentally
        // hidden behind a deferred one, and so native reads see the table.
        await chrome.tabs.update(ctx.worker.dashboardTabId, { active: true }).catch(() => {});
        lastActivity = Date.now();
      }
      continue;
    }

    const elapsed = Date.now() - waitStart;
    const idle = Date.now() - lastActivity;
    if (elapsed >= ASK_WAIT_MIN_MS && idle >= ASK_WAIT_QUIET_MS) break;
    if (elapsed >= ASK_WAIT_MAX_MS) break;
    await sleep(180);
  }
}

async function runScan(trigger, settings) {
  const startedAt = activeScanState.startedAt;
  let origin = null;
  let before = [];
  const ctx = {
    updatePromptNames: new Set(),
    updatedPromptNames: new Set(),
    skippedNames: new Set(),
    failedNames: new Set(),
    skippedItems: [],
    failedItems: [],
    ignoredAskIds: new Set(),
    deferredIds: new Set(),
    processedAskIds: new Set(),
    deferredAsks: [],
    protectModified: !settings.includeModified,
    initialForeground: null,
    foregroundRestored: false,
    focusTouched: false,
    worker: null
  };

  const makeReport = (status, error, reportData) => ({
    status,
    error: error || null,
    trigger,
    startedAt,
    durationMs: Math.max(0, Date.now() - startedAt),
    total: reportData && typeof reportData.total === 'number' ? reportData.total : before.length,
    updated: reportData && reportData.updated ? reportData.updated : [],
    upToDate: reportData && reportData.upToDate ? reportData.upToDate : [],
    skipped: reportData && reportData.skipped ? reportData.skipped : [],
    failed: reportData && reportData.failed ? reportData.failed : []
  });

  try {
    const tm = await getTampermonkeyInfo();
    if (!tm || !tm.installed) {
      throw new ScanError('TM_MISSING', '未检测到 Tampermonkey 扩展，请先安装并启用它。');
    }
    if (!tm.enabled) {
      throw new ScanError('TM_DISABLED', 'Tampermonkey 已安装但处于禁用状态，请先启用它。');
    }
    if (cancelRequested()) throw new ScanCancelled();

    const helper = await callNative('ping', {}, 10000);
    if (!helper || !helper.ok) {
      throw new ScanError((helper && helper.code) || 'HELPER_ERROR', nativeErrorMessage(helper));
    }

    // Remember which app/window the user was using. It is restored at the end
    // of the scan, even when it is not Chrome.
    const foreground = await callNative('get_foreground', {}, 5000);
    if (foreground && foreground.ok) {
      ctx.initialForeground = foreground.hwnd;
    }

    origin = await getOriginTab();
    ctx.origin = origin;
    if (origin) {
      try {
        const originWindow = await chrome.windows.get(origin.windowId);
        ctx.originWasMinimized = originWindow.state === 'minimized';
      } catch (_) { /* ignore */ }
    }
    ctx.deferredAsks = await loadDeferredAsks();
    ctx.deferredIds = new Set(ctx.deferredAsks.map((entry) => entry.tabId));
    // Prompts that already existed BEFORE this scan are unrelated unless they
    // were deliberately deferred by an earlier scan.
    ctx.ignoredAskIds = new Set((await chrome.tabs.query({})).filter(isAskTab).map((tab) => tab.id));

    await setProgress({ phase: 'opening' });
    ctx.worker = await createWorkerWindow();
    const state = {
      active: true,
      ctx,
      windowId: ctx.worker.windowId,
      dashboardTabId: ctx.worker.dashboardTabId,
      activeTabsByWindow: new Map(),
      movedAskIds: new Set(),
      pending: new Set(),
      pendingIds: new Set()
    };
    if (origin) state.activeTabsByWindow.set(origin.windowId, origin.tabId);
    relocator = state;

    await warmWorkerForCheck(ctx);
    await setProgress({ phase: 'starting' });

    const check = await nativeCheckAll();
    if (!check || !check.ok) {
      throw new ScanError((check && check.code) || 'CHECK_FAILED', nativeErrorMessage(check));
    }
    before = Array.isArray(check.scripts) ? check.scripts : [];
    await setProgress({ phase: 'loading', total: before.length, processed: 0, current: null });

    if (before.length === 0) {
      const report = makeReport('success', null, { total: 0, updated: [], upToDate: [], skipped: [], failed: [] });
      await setProgress({ phase: 'done' });
      await finishReport(report);
      return report;
    }

    if (cancelRequested()) throw new ScanCancelled();

    await setProgress({ phase: 'checking', total: before.length, processed: 0, current: null });
    await drainUpdatePrompts(ctx);

    if (cancelRequested()) throw new ScanCancelled();
    await setProgress({ phase: 'done', current: null });

    // The minimised dashboard does not update its rows by itself, so reload it
    // while briefly focused, minimise again, and put the user's foreground app
    // back before the (slower) UI Automation read.
    await reloadWorkerForRead(ctx, true);
    const afterRes = await nativeReadVersions();
    if (!afterRes || !afterRes.ok) {
      throw new ScanError((afterRes && afterRes.code) || 'READ_FAILED', nativeErrorMessage(afterRes));
    }
    const after = Array.isArray(afterRes.scripts) ? afterRes.scripts : [];
    const diff = buildReport(before, after, ctx);
    const status = diff.failed.length > 0 ? 'partial' : 'success';
    const report = makeReport(status, null, {
      total: before.length,
      updated: diff.updated,
      upToDate: diff.upToDate,
      skipped: diff.skipped,
      failed: diff.failed
    });
    await finishReport(report);
    return report;
  } catch (err) {
    if (err instanceof ScanCancelled) {
      let reportData = { total: before.length, updated: [], upToDate: [], skipped: ctx.skippedItems.slice(), failed: ctx.failedItems.slice() };
      if (ctx.worker && before.length > 0) {
        try {
          await reloadWorkerForRead(ctx, true);
          const afterRes = await nativeReadVersions();
          if (afterRes && afterRes.ok && Array.isArray(afterRes.scripts)) {
            const diff = buildReport(before, afterRes.scripts, ctx);
            reportData = { total: before.length, ...diff };
          }
        } catch (readErr) {
          log('cancel best-effort read failed', readErr);
        }
      }
      const report = makeReport('cancelled', null, reportData);
      await finishReport(report);
      return report;
    }

    const message = err && err.message ? err.message : String(err);
    const report = makeReport('error', message, { total: before.length });
    log('scan error', message);
    await finishReport(report);
    return report;
  } finally {
    try { await setProgress({ current: null }); } catch (_) { /* ignore */ }

    const state = relocator;
    if (state) {
      relocator = null;
      state.active = false;
      if (state.pending.size) await Promise.allSettled([...state.pending]);
    }

    await cleanupWorker(ctx);

    if (origin) {
      // Never yank the user back to the tab the scan started from: the tab
      // they are on now is theirs. Only re-minimise the origin window if the
      // warm-up had to restore it.
      if (ctx.originWasMinimized) {
        try { await chrome.windows.update(origin.windowId, { state: 'minimized' }); } catch (_) { /* ignore */ }
      }
    }
    // Always finish by returning activation to the app/window the user had
    // before the scan. cleanupWorker and tab activation above do not change the
    // foreground window themselves.
    await restoreInitialForeground(ctx);
  }
}

async function cancelScan() {
  if (!scanPromise || !activeScanState) {
    return { ok: false, error: '当前没有正在进行的检查。' };
  }
  activeScanState.cancelRequested = true;
  await chrome.storage.local.set({ activeScan: activeScanState });
  return { ok: true };
}

/* ------------------------------------------------------------------ */
/* Message handling                                                     */
/* ------------------------------------------------------------------ */

async function getStatus() {
  const settings = await getSettings();
  const tampermonkey = await getTampermonkeyInfo();
  const data = await chrome.storage.local.get('lastReport');
  const alarm = await chrome.alarms.get(ALARM).catch(() => null);
  return {
    ok: true,
    settings,
    tampermonkey,
    running: Boolean(scanPromise),
    activeScan: activeScanState,
    report: data.lastReport || null,
    nextRunAt: settings.enabled && alarm ? alarm.scheduledTime : null
  };
}

async function handleMessage(message) {
  const type = message && message.type;
  switch (type) {
    case 'getStatus':
      return getStatus();
    case 'updateSettings':
      return updateSettings(message.settings || {});
    case 'startScan':
      return startScan('manual');
    case 'cancelScan':
      return cancelScan();
    case 'openDashboard': {
      const tm = await getTampermonkeyInfo();
      if (!tm || !tm.installed) return { ok: false, error: '未检测到 Tampermonkey 扩展。' };
      await openDashboard();
      return { ok: true };
    }
    case 'pingHelper': {
      return callNative('ping', {}, 10000);
    }
    default:
      return { ok: false, error: '未知的消息类型。' };
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message).then((response) => sendResponse(response)).catch((err) => {
    sendResponse({ ok: false, error: (err && err.message) || String(err) });
  });
  return true;
});

/* ------------------------------------------------------------------ */
/* Lifecycle                                                            */
/* ------------------------------------------------------------------ */

async function recoverStaleScan() {
  try {
    const data = await chrome.storage.local.get('activeScan');
    if (data.activeScan && !scanPromise) {
      await chrome.storage.local.set({ activeScan: null });
    }
  } catch (_) { /* ignore */ }
}

async function handleStartup() {
  const settings = await getSettings();
  const existing = await chrome.alarms.get(ALARM).catch(() => null);
  const now = Date.now();
  // In daily mode a persisted alarm whose time passed while the browser was
  // closed means the daily run was missed: reschedule and run one catch-up scan.
  const missed = Boolean(settings.enabled && settings.mode === 'daily' && existing && existing.scheduledTime <= now);
  await configureAlarm(settings, now);
  if (missed) await startScan('alarm');
}

chrome.runtime.onInstalled.addListener(() => {
  getSettings().then((settings) => configureAlarm(settings)).catch((err) => log('onInstalled alarm error', err));
});

chrome.runtime.onStartup.addListener(() => {
  handleStartup().catch((err) => log('onStartup alarm error', err));
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (!alarm || alarm.name !== ALARM) return;
  getSettings().then(async (settings) => {
    if (!settings.enabled) return null;
    // Daily mode uses a one-shot alarm, cleared once fired: schedule tomorrow's run first.
    if (settings.mode === 'daily') {
      await configureAlarm(settings, Math.max(Date.now(), (alarm.scheduledTime || 0) + 1000));
    }
    return startScan('alarm');
  }).catch((err) => log('alarm scan error', err));
});

recoverStaleScan();
