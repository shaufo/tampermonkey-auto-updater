'use strict';

const $ = (id) => document.getElementById(id);

const ICONS = {
  refresh: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11a8 8 0 0 0-14.9-3.9"/><path d="M4 4v4h4"/><path d="M4 13a8 8 0 0 0 14.9 3.9"/><path d="M20 20v-4h-4"/></svg>',
  stop: '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>',
  empty: '<svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>'
};

const INTERVAL_LABELS = {
  15: '15 分钟',
  30: '30 分钟',
  60: '1 小时',
  180: '3 小时',
  360: '6 小时',
  720: '12 小时',
  1440: '24 小时'
};

const PHASE_LABELS = {
  opening: '正在打开 Tampermonkey 管理面板…',
  starting: '正在启动检查…',
  loading: '正在读取脚本列表…',
  checking: '正在检查更新…',
  done: '正在整理结果…',
  error: '检查遇到问题…',
  cancelled: '检查已取消'
};

let state = {
  settings: null,
  tampermonkey: null,
  running: false,
  activeScan: null,
  report: null
};
let pollTimer = null;
let toastTimer = null;

const els = {
  tmPill: $('tmPill'),
  tmText: $('tmText'),
  enabledToggle: $('enabledToggle'),
  autoHint: $('autoHint'),
  intervalSelect: $('intervalSelect'),
  dailyTimeGroup: $('dailyTimeGroup'),
  dailyTimeInput: $('dailyTimeInput'),
  scheduleHint: $('scheduleHint'),
  protectToggle: $('protectToggle'),
  scanBtn: $('scanBtn'),
  scanIcon: $('scanIcon'),
  scanLabel: $('scanLabel'),
  dashboardBtn: $('dashboardBtn'),
  toast: $('toast'),
  progressCard: $('progressCard'),
  progressPhase: $('progressPhase'),
  progressCount: $('progressCount'),
  progressName: $('progressName'),
  progressBar: $('progressBar'),
  progressMeta: $('progressMeta'),
  reportTime: $('reportTime'),
  reportBody: $('reportBody')
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function sendMessage(message) {
  return new Promise((resolve, reject) => {
    try {
      chrome.runtime.sendMessage(message, (response) => {
        const err = chrome.runtime.lastError;
        if (err) reject(new Error(err.message));
        else resolve(response);
      });
    } catch (err) {
      reject(err);
    }
  });
}

function formatTime(ts) {
  if (!ts) return '';
  const date = new Date(ts);
  const now = new Date();
  const time = date.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });
  if (date.toDateString() === now.toDateString()) return '今天 ' + time;
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  if (date.toDateString() === tomorrow.toDateString()) return '明天 ' + time;
  const day = date.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' });
  return day + ' ' + time;
}

function formatDuration(ms) {
  const value = Number(ms) || 0;
  if (value < 1000) return Math.max(0, Math.round(value)) + ' 毫秒';
  if (value < 60000) return (value / 1000).toFixed(1) + ' 秒';
  const minutes = Math.floor(value / 60000);
  const seconds = Math.round((value % 60000) / 1000);
  return minutes + ' 分 ' + seconds + ' 秒';
}

function triggerLabel(trigger) {
  if (trigger === 'alarm') return '定时检查';
  if (trigger === 'install') return '安装后检查';
  return '手动检查';
}

function showToast(text, isError = false) {
  els.toast.hidden = false;
  els.toast.textContent = text;
  els.toast.classList.toggle('error', Boolean(isError));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.hidden = true;
  }, 4500);
}

function clearPoll() {
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
}

function schedulePoll() {
  clearPoll();
  pollTimer = setTimeout(async () => {
    pollTimer = null;
    try {
      const res = await sendMessage({ type: 'getStatus' });
      if (res && res.ok) {
        state = res;
        render();
      }
      if (state.running) schedulePoll();
    } catch (_) {
      schedulePoll();
    }
  }, 650);
}

function addStat(container, label, value, extraClass) {
  const stat = el('div', 'stat' + (extraClass ? ' ' + extraClass : ''));
  stat.appendChild(el('div', 'stat-num', value));
  stat.appendChild(el('div', 'stat-label', label));
  container.appendChild(stat);
}

function renderReport(report) {
  els.reportBody.textContent = '';
  els.reportTime.textContent = report ? formatTime(report.startedAt) : '';

  if (!report) {
    const empty = el('div', 'empty');
    empty.innerHTML = ICONS.empty;
    empty.appendChild(document.createTextNode('还没有检查记录。点击“立即检查更新”开始第一次检查。'));
    els.reportBody.appendChild(empty);
    return;
  }

  const status = report.status || 'success';
  const updated = Array.isArray(report.updated) ? report.updated : [];
  const upToDate = Array.isArray(report.upToDate) ? report.upToDate : [];
  const skipped = Array.isArray(report.skipped) ? report.skipped : [];
  const failed = Array.isArray(report.failed) ? report.failed : [];
  const total = Number(report.total) || 0;

  if (report.error) {
    els.reportBody.appendChild(el('div', 'report-error', report.error));
  }

  if (status === 'cancelled') {
    els.reportBody.appendChild(el('div', 'report-note', '检查已取消，以下为取消前已完成的结果。'));
  } else if (status === 'partial') {
    els.reportBody.appendChild(el('div', 'report-note', '部分脚本未能完成检查，请查看下方原因。'));
  }

  if (!(total === 0 && status === 'error')) {
    const summary = el('div', 'summary');
    addStat(summary, '已更新', updated.length, 'updated');
    addStat(summary, '已是最新', upToDate.length);
    addStat(summary, '已跳过', skipped.length, 'skipped');
    addStat(summary, '失败', failed.length, 'failed');
    els.reportBody.appendChild(summary);

    if (total === 0 && status === 'success') {
      els.reportBody.appendChild(el('div', 'report-note', '没有发现已安装的 Tampermonkey 脚本。'));
    }

    if (updated.length) {
      els.reportBody.appendChild(el('div', 'section-label', '已更新 ' + updated.length + ' 个脚本'));
      const list = el('div', 'script-list');
      for (const item of updated) {
        const row = el('div', 'script-item updated');
        row.appendChild(el('div', 'mark', '✓'));
        const body = el('div', 'script-body');
        body.appendChild(el('div', 'script-name', item.name || '（未命名脚本）'));
        const flow = el('div', 'version-flow');
        flow.appendChild(el('span', '', 'v' + (item.from || '?')));
        flow.appendChild(el('span', '', '→'));
        flow.appendChild(el('span', '', 'v' + (item.to || '新版本')));
        body.appendChild(flow);
        row.appendChild(body);
        list.appendChild(row);
      }
      els.reportBody.appendChild(list);
    }

    if (failed.length) {
      els.reportBody.appendChild(el('div', 'section-label', '需要留意'));
      const list = el('div', 'script-list');
      for (const item of failed) {
        const row = el('div', 'script-item failed');
        row.appendChild(el('div', 'mark', '!'));
        const body = el('div', 'script-body');
        body.appendChild(el('div', 'script-name', item.name || '（未命名脚本）'));
        body.appendChild(el('div', 'script-detail', item.reason || '未能完成检查'));
        row.appendChild(body);
        list.appendChild(row);
      }
      els.reportBody.appendChild(list);
    }

    if (skipped.length) {
      const details = el('details', 'more');
      details.appendChild(el('summary', '', '已跳过 ' + skipped.length + ' 个脚本（查看原因）'));
      const list = el('div', 'more-list');
      for (const item of skipped) {
        const row = el('div', 'more-row');
        const left = el('div', 'name', item.name || '（未命名脚本）');
        left.appendChild(el('span', 'reason', item.reasonText || '已跳过'));
        row.appendChild(left);
        if (item.version) row.appendChild(el('span', 'ver', 'v' + item.version));
        list.appendChild(row);
      }
      details.appendChild(list);
      els.reportBody.appendChild(details);
    }

    if (upToDate.length) {
      const details = el('details', 'more');
      details.appendChild(el('summary', '', '已是最新 ' + upToDate.length + ' 个脚本'));
      const list = el('div', 'more-list');
      for (const item of upToDate) {
        const row = el('div', 'more-row');
        row.appendChild(el('span', 'name', item.name || '（未命名脚本）'));
        row.appendChild(el('span', 'ver', item.version ? 'v' + item.version : ''));
        list.appendChild(row);
      }
      details.appendChild(list);
      els.reportBody.appendChild(details);
    }
  }

  const meta = el('div', 'report-meta');
  meta.appendChild(el('span', '', triggerLabel(report.trigger) + ' · 共 ' + total + ' 个脚本'));
  meta.appendChild(el('span', '', '耗时 ' + formatDuration(report.durationMs)));
  els.reportBody.appendChild(meta);
}

function renderProgress(scan) {
  if (!scan) {
    els.progressCard.hidden = true;
    return;
  }
  els.progressCard.hidden = false;
  els.progressPhase.textContent = PHASE_LABELS[scan.phase] || '正在检查更新…';
  const checking = scan.phase === 'checking';
  els.progressCount.textContent = scan.total > 0
    ? (checking ? scan.total + ' 个脚本' : scan.processed + ' / ' + scan.total)
    : '准备中';
  els.progressName.textContent = scan.current
    ? (scan.current.name + '  ·  v' + (scan.current.version || '?'))
    : (scan.phase === 'loading' || scan.phase === 'opening' || scan.phase === 'starting'
      ? '正在连接 Tampermonkey…'
      : (checking ? '正在等待并确认 Tampermonkey 的更新提示…' : '正在完成检查…'));
  const percent = scan.phase === 'done' ? 100
    : checking ? Math.min(90, 40 + (scan.updatedCount || 0) * 10)
      : scan.phase === 'loading' ? 35
        : scan.phase === 'starting' ? 20
          : scan.phase === 'opening' ? 10 : 0;
  els.progressBar.style.width = percent + '%';
  els.progressBar.classList.toggle('indeterminate', checking);

  const parts = [
    '已更新 ' + (scan.updatedCount || 0),
    '已是最新 ' + (scan.upToDateCount || 0),
    '已跳过 ' + (scan.skippedCount || 0),
    '失败 ' + (scan.failedCount || 0)
  ];
  if (scan.cancelRequested) parts.push('正在停止…');
  els.progressMeta.textContent = parts.join('  ·  ');
}

function render() {
  const settings = state.settings || { enabled: true, mode: 'interval', intervalMinutes: 60, dailyTime: '08:00', includeModified: false };
  const mode = settings.mode === 'daily' ? 'daily' : 'interval';
  document.body.dataset.mode = mode;
  const interval = INTERVAL_LABELS[settings.intervalMinutes] ? Number(settings.intervalMinutes) : 60;
  const dailyTime = settings.dailyTime || '08:00';
  els.enabledToggle.checked = Boolean(settings.enabled);
  els.intervalSelect.value = mode === 'daily' ? 'daily' : String(interval);
  els.intervalSelect.disabled = !settings.enabled;
  els.dailyTimeGroup.hidden = mode !== 'daily';
  els.dailyTimeInput.value = dailyTime;
  els.dailyTimeInput.disabled = !settings.enabled;
  els.protectToggle.checked = !settings.includeModified;
  if (settings.enabled) {
    const base = mode === 'daily'
      ? '每天 ' + dailyTime + ' 自动检查一次'
      : '每 ' + INTERVAL_LABELS[interval] + '自动检查一次';
    els.autoHint.textContent = state.nextRunAt ? base + ' · 下次 ' + formatTime(state.nextRunAt) : base;
    els.scheduleHint.textContent = '每天到点自动检查一次';
  } else {
    els.autoHint.textContent = '自动检查已关闭，仍可手动检查';
    els.scheduleHint.textContent = '仅自动检查开启时生效';
  }

  const tm = state.tampermonkey;
  els.tmPill.classList.remove('pill-ok', 'pill-warn', 'pill-bad', 'pill-muted');
  if (tm && tm.enabled) {
    els.tmPill.classList.add('pill-ok');
    els.tmText.textContent = 'Tampermonkey' + (tm.version ? ' v' + tm.version : ' 已连接');
    els.tmPill.title = 'Tampermonkey 已连接';
  } else if (tm) {
    els.tmPill.classList.add('pill-warn');
    els.tmText.textContent = 'Tampermonkey 已禁用';
    els.tmPill.title = 'Tampermonkey 已安装但处于禁用状态';
  } else {
    els.tmPill.classList.add('pill-bad');
    els.tmText.textContent = '未检测到 Tampermonkey';
    els.tmPill.title = '未检测到 Tampermonkey 扩展';
  }

  if (state.running) {
    els.scanBtn.classList.add('running');
    els.scanIcon.innerHTML = ICONS.stop;
    const stopping = Boolean(state.activeScan && state.activeScan.cancelRequested);
    els.scanLabel.textContent = stopping ? '正在停止…' : '停止检查';
    els.scanBtn.disabled = stopping;
  } else {
    els.scanBtn.classList.remove('running');
    els.scanIcon.innerHTML = ICONS.refresh;
    els.scanLabel.textContent = '立即检查更新';
    els.scanBtn.disabled = false;
  }

  renderProgress(state.running ? state.activeScan : null);
  renderReport(state.report);
}

async function refresh() {
  try {
    const res = await sendMessage({ type: 'getStatus' });
    if (!res || !res.ok) throw new Error((res && res.error) || '无法读取状态');
    state = res;
    render();
    if (state.running) schedulePoll();
    else clearPoll();
  } catch (err) {
    showToast('读取状态失败：' + ((err && err.message) || err), true);
  }
}

async function saveSettings(patch) {
  try {
    const res = await sendMessage({ type: 'updateSettings', settings: patch });
    if (!res || !res.ok) throw new Error((res && res.error) || '保存失败');
    showToast('设置已保存');
  } catch (err) {
    showToast('保存设置失败：' + ((err && err.message) || err), true);
  }
  await refresh();
}

async function onScanClick() {
  if (state.running) {
    els.scanBtn.disabled = true;
    try {
      const res = await sendMessage({ type: 'cancelScan' });
      if (res && res.ok) showToast('正在停止检查…');
      else showToast((res && res.error) || '停止检查失败', true);
    } catch (err) {
      showToast('停止检查失败：' + ((err && err.message) || err), true);
    }
    await refresh();
    return;
  }

  els.scanBtn.disabled = true;
  try {
    const res = await sendMessage({ type: 'startScan' });
    if (res && res.ok) showToast('已开始检查更新');
    else showToast((res && res.error) || '启动检查失败', true);
  } catch (err) {
    showToast('启动检查失败：' + ((err && err.message) || err), true);
  }
  await refresh();
}

async function onDashboardClick() {
  try {
    const res = await sendMessage({ type: 'openDashboard' });
    if (!res || !res.ok) showToast((res && res.error) || '打开 Tampermonkey 面板失败', true);
  } catch (err) {
    showToast('打开 Tampermonkey 面板失败：' + ((err && err.message) || err), true);
  }
}

function bindEvents() {
  els.enabledToggle.addEventListener('change', () => {
    saveSettings({ enabled: els.enabledToggle.checked });
  });
  els.intervalSelect.addEventListener('change', () => {
    const value = els.intervalSelect.value;
    if (value === 'daily') saveSettings({ mode: 'daily' });
    else saveSettings({ mode: 'interval', intervalMinutes: Number(value) });
  });
  els.dailyTimeInput.addEventListener('change', () => {
    const value = els.dailyTimeInput.value;
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
      showToast('请选择有效的更新时间（24 小时制 HH:MM）', true);
      render();
      return;
    }
    saveSettings({ dailyTime: value });
  });
  els.protectToggle.addEventListener('change', () => {
    saveSettings({ includeModified: !els.protectToggle.checked });
  });
  els.scanBtn.addEventListener('click', onScanClick);
  els.dashboardBtn.addEventListener('click', onDashboardClick);
  window.addEventListener('pagehide', clearPoll);
}

async function init() {
  els.scanIcon.innerHTML = ICONS.refresh;
  bindEvents();
  await refresh();
}

init();
