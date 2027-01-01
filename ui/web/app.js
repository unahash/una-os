const main = document.querySelector('main[data-view]');
const headerDevice = $('header-device');
const navigationGroups = Object.fromEntries(['overview', 'profiles', 'components', 'hardware', 'system'].map(name => [name, {
  toggle: $(`${name}-nav-toggle`), links: $(`una-nav-${name}`)
}]));
const mobileToggle = $('una-toggle');
const mobileMenu = $('una-menu');
const mobileNavigation = matchMedia('(max-width: 760px)');
const scenario = new URLSearchParams(location.search).get('scenario');
const viewNames = { overview: 'summary', boards: 'hashboards', profiles: 'profiles', pools: 'pools',
  schedule: 'schedule', hardware: 'hardware', cooling: 'cooling', scanner: 'scanner', stabilization: 'stabilization', debug: 'debug', system: 'system', users: 'users', components: 'components' };
const overviewMetrics = new Map([
  ['hashrate', 'rate'],
  ['max-chip-temperature', 'temperature'],
  ['peak-chip-temperature', 'peak-temperature'],
  ['accepted-shares', 'accepted'],
  ['rejected-shares', 'rejected'],
  ['share-acceptance-rate', 'acceptance-rate'],
  ['power', 'energy-watts'],
  ['energy-today', 'energy-today'],
  ['power-efficiency', 'energy-efficiency'],
  ['uptime', 'uptime'],
  ['time-remaining', 'remaining'],
  ['controller-cpu-usage', 'resource-cpu'],
  ['controller-load-average', 'resource-load'],
  ['controller-memory-usage', 'resource-memory'],
  ['controller-temperature', 'sensor-temperatures'],
  ['controller-fan-speed', 'sensor-fans'],
  ['controller-fan-pwm', 'sensor-pwm'],
  ['controller-voltage', 'sensor-voltages']
]);
const unitlessOverviewMetrics = new Set(['accepted-shares', 'rejected-shares', 'controller-load-average']);
const overviewCountMetrics = new Set(['hashboard-count', 'chip-count']);
const deviceTextMetrics = new Set(['device-model', 'firmware-version', 'controller-hostname', 'controller-kernel']);
const extraOverviewMetrics = new Set(['frequency', 'pll-frequency', 'chip-frequency', 'pool-difficulty', 'pool-latency', 'pool-latency-ms', 'power-voltage', 'power-current', 'power-source']);
const serviceErrorKeys = new Map([
  ['invalid_scenario', 'errorInvalidScenario'],
  ['source_unavailable', 'errorUnavailable'],
  ['data_unavailable', 'errorUnavailable'],
  ['backend_unreachable', 'errorUnavailable'],
  ['invalid_request', 'errorUnavailable'],
  ['method_not_allowed', 'errorUnavailable'],
  ['not_found', 'errorUnavailable']
]);
const statusLabels = {
  loading: t('statusLoading'),
  empty: t('statusEmpty'),
  ready: t('statusReady'),
  error: t('statusError')
};
let restoredView;
let deviceReadings = new Map();
const installedViews = { profiles: false, pools: false, schedule: false, hardware: false, cooling: false, scanner: false, stabilization: false, debug: false, system: false, users: false, components: false };
const views = {
  summary: {
    section: $('view-overview'),
    title: t('overviewTitle'),
    description: t('summaryDescription'),
    api: main.dataset.summaryApi,
    list: 'widgets',
    render: renderSummary
  },
  hashboards: {
    section: $('view-boards'),
    title: t('hashboards'),
    description: t('hashboardsDescription'),
    api: main.dataset.hashboardsApi,
    list: 'boards',
    render: renderHashboards
  },
  profiles: {
    section: $('view-tuning'),
    title: t('profiles'),
    description: t('profilesDescription')
  },
  pools: {
    section: $('view-pools'),
    title: t('pools'),
    description: t('poolsDescription')
  },
  schedule: {
    section: $('view-schedule'),
    title: t('scheduleTitle'),
    description: t('scheduleDescription')
  },
  hardware: {
    section: $('view-hardware'),
    title: t('hardware'),
    description: t('hardwareDescription')
  },
  cooling: {
    section: $('view-cooling'),
    title: t('coolingTitle'),
    description: t('coolingDescription')
  },
  scanner: {
    section: $('view-scanner'),
    title: t('scannerTitle'),
    description: t('scannerDescription')
  },
  stabilization: {
    section: $('view-stabilization'),
    title: t('stabilizationTitle'),
    description: t('stabilizationDescription')
  },
  debug: {
    section: $('view-debug'),
    title: t('debugTitle'),
    description: t('debugDescription')
  },
  system: {
    section: $('view-system'),
    title: t('system'),
    description: t('systemDescription')
  },
  users: {
    section: $('view-users'),
    title: t('usersTitle'),
    description: t('usersDescription')
  },
  components: {
    section: $('view-components'),
    title: t('componentCatalog'),
    description: t('componentCatalogDescription')
  }
};

function hasReading(metric) {
  if (metric?.value == null) return false;
  const requiresUnit = (overviewMetrics.has(metric.id) && !unitlessOverviewMetrics.has(metric.id))
    || metric.id === 'board-temperature-max' || profileMetricIds.has(metric.id);
  return !requiresUnit || Boolean(metric.unit?.trim());
}

function uniqueReadings(metrics) {
  const readings = new Map();
  for (const metric of metrics) {
    // Leave competing readings in their source widgets.
    readings.set(metric.id, readings.has(metric.id) ? null : metric);
  }
  return readings;
}

function overviewCount(metric, used) {
  if (!Number.isSafeInteger(metric?.value) || metric.value < 0 || metric.unit?.trim()) return;
  used.add(metric);
  return metric.value;
}

function renderReadingPairs(id, pairs) {
  const list = $(id);
  list.replaceChildren();
  for (const [label, value] of pairs) {
    if (value == null) continue;
    const row = element('div');
    const reading = element('dd');
    reading.append(element('bdi', '', value));
    row.append(element('dt', '', t(label)), reading);
    list.append(row);
  }
  return list.children.length > 0;
}

function renderDeviceViews() {
  const metricValue = id => {
    const metric = deviceReadings.get(id);
    if (!hasReading(metric)) return;
    return [displayValue(metric.value), metric.unit].filter(Boolean).join(' ');
  };
  const topologyKnown = topologyCounts.boards !== undefined;
  const boards = overviewCounts.boards ?? topologyCounts.boards;
  const chips = overviewCounts.chips ?? topologyCounts.chips;
  const fan = renderReadingPairs('idle-fan-readings', [
    ['fanSpeed', metricValue('controller-fan-speed')], ['fanPwm', metricValue('controller-fan-pwm')]
  ]);
  const hardware = renderReadingPairs('hardware-state', [
    ['hashboards', boards == null ? null : displayValue(boards)],
    ['chips', chips == null ? null : displayValue(chips)],
    ['chipTemperature', metricValue('max-chip-temperature')],
    ['controllerTemperature', metricValue('controller-temperature')],
    ['controllerVoltage', metricValue('controller-voltage')]
  ]);
  $('idle-fan-card').hidden = !fan;
  $('hardware-board-link').hidden = !topologyKnown;
  $('hardware-empty').hidden = hardware || fan;
  installedViews.hardware = hardware || fan;

  const info = renderReadingPairs('device-system', [
    ['hostname', metricValue('controller-hostname')], ['firmwareVersion', metricValue('firmware-version')],
    ['kernel', metricValue('controller-kernel')], ['uptime', metricValue('uptime')],
    ['cpuUsage', metricValue('controller-cpu-usage')], ['loadAveragePeriods', metricValue('controller-load-average')],
    ['memory', metricValue('controller-memory-usage')]
  ]);
  const metricModel = metricValue('device-model');
  const authModel = typeof authStatus !== 'undefined' && typeof authStatus?.device_model === 'string' && authStatus.device_model.trim()
    ? authStatus.device_model.trim() : '';
  const model = (metricModel && !/\bfamily\b/i.test(metricModel)) ? metricModel
    : (authModel && !/\bfamily\b/i.test(authModel)) ? authModel
    : (metricModel || authModel || undefined);
  const adapter = boardModel?.adapter?.name;
  const device = renderReadingPairs('device-selection-details', [['deviceModel', model], ['boardAdapter', adapter]]);
  $('device-selection-panel').hidden = !device;
  $('system-controller').hidden = device && !info;
  $('system-empty').hidden = info;
  installedViews.system = info || device;

  if (typeof renderBoardFansAndCooling === 'function') renderBoardFansAndCooling();
  if (typeof renderCoolingCard === 'function' && (main.dataset.view === 'cooling' || main.dataset.view === 'hardware')) {
    renderCoolingCard();
  }
  syncOsVersionBadges();
}

let boardSupport;
let canonicalOsVersion = '';
let summarySourcesUnavailable = false;
let lastSummarySourcesKey = null;
let lastNandRenderKey = null;
let lastPoolStats = { accepted: null, rejected: null, latency: null, difficulty: null };

function resolvedOsVersion() {
  const fromBoard = typeof boardSupport?.osVersion === 'string' ? boardSupport.osVersion.trim() : '';
  if (fromBoard) {
    canonicalOsVersion = fromBoard;
    return fromBoard;
  }
  const fwMetric = deviceReadings.get('firmware-version');
  if (hasReading(fwMetric)) {
    const val = [displayValue(fwMetric.value), fwMetric.unit].filter(Boolean).join(' ').trim();
    if (val) {
      if (!canonicalOsVersion || !/^\d+$/.test(val)) canonicalOsVersion = val;
      return canonicalOsVersion || val;
    }
  }
  if (canonicalOsVersion) return canonicalOsVersion;
  const rev = boardSupport?.installed?.revision;
  if (rev !== undefined && rev !== null && String(rev).trim()) {
    const raw = String(rev).trim();
    return /^\d+$/.test(raw) ? `r${raw}` : raw;
  }
  return '—';
}

function setTextIfChanged(id, value) {
  const el = $(id);
  if (el && el.textContent !== value) el.textContent = value;
}

function metricReadingText(id) {
  const metric = deviceReadings.get(id);
  if (!hasReading(metric)) return '';
  return [displayValue(metric.value), metric.unit].filter(Boolean).join(' ').trim();
}

function resolvedDeviceModel() {
  const metricModel = metricReadingText('device-model');
  const authModel = typeof authStatus !== 'undefined' && typeof authStatus?.device_model === 'string'
    ? authStatus.device_model.trim() : '';
  const adapter = typeof boardModel !== 'undefined' && typeof boardModel?.adapter?.name === 'string'
    ? boardModel.adapter.name.trim() : '';
  if (metricModel && !/\bfamily\b/i.test(metricModel)) return metricModel;
  if (authModel && !/\bfamily\b/i.test(authModel)) return authModel;
  if (metricModel) return metricModel;
  if (authModel) return authModel;
  if (adapter && !/^una\s*os$/i.test(adapter)) return adapter;
  return '';
}

function syncHeaderDeviceIdentity() {
  const model = resolvedDeviceModel();
  const adapter = typeof boardModel !== 'undefined' ? (boardModel?.adapter?.name || '') : '';
  const boards = overviewCounts?.boards ?? topologyCounts?.boards;
  const placeholder = $('device-placeholder');
  if (placeholder) placeholder.hidden = Boolean(model);
  if (headerDevice) headerDevice.hidden = !model;
  setTextIfChanged('device-model', model || t('device'));
  setTextIfChanged('header-board-adapter', adapter || '—');
  setTextIfChanged('header-board-count', boards == null ? '—' : displayValue(boards));
  const osVer = resolvedOsVersion();
  const osLabel = osVer && osVer !== '—' ? `UNA OS ${osVer}` : 'UNA OS';
  setTextIfChanged('header-os-version', osLabel);
  const nextTitle = model ? `${model} · UNA OS` : t('pageTitle');
  if (typeof document !== 'undefined' && document.title !== nextTitle) {
    document.title = nextTitle;
  }
  const heroDevice = $('una-hero-device-model');
  if (heroDevice) {
    heroDevice.hidden = !model;
    setTextIfChanged('una-hero-device-model', model);
  }
}

function syncOsVersionBadges() {
  const osVer = resolvedOsVersion();
  const hasVer = osVer && osVer !== '—';
  setTextIfChanged('una-overview-firmware-version', osVer);
  if (hasVer) {
    setTextIfChanged('una-hero-os-version', osVer);
    setTextIfChanged('una-ov-os-ver', osVer);
    setTextIfChanged('sidebar-firmware-version', ` · ${osVer}`);
  } else {
    if ($('una-hero-os-version') && !$('una-hero-os-version').textContent) setTextIfChanged('una-hero-os-version', '—');
    if ($('una-ov-os-ver') && !$('una-ov-os-ver').textContent) setTextIfChanged('una-ov-os-ver', '—');
  }
  syncHeaderDeviceIdentity();
}

window.resolvedOsVersion = resolvedOsVersion;
window.resolvedDeviceModel = resolvedDeviceModel;
window.syncHeaderDeviceIdentity = syncHeaderDeviceIdentity;
window.getLatestDeviceReadings = () => deviceReadings;
window.getLastPoolStats = () => lastPoolStats;

function formatHashrateDisplay(value, unit) {
  const trimmed = typeof unit === 'string' ? unit.trim() : '';
  if (Number.isFinite(value) && /^sol\/s$/i.test(trimmed) && value >= 1000) {
    return { text: displayValue(Number((value / 1000).toFixed(1))), unit: 'kSol/s' };
  }
  return { text: displayValue(value), unit: trimmed };
}

function formatUptimeDisplay(value, unit) {
  if (typeof value === 'string' && value.includes(':')) {
    return { text: value, unit: '' };
  }
  if (!Number.isFinite(value) || value < 0) {
    return { text: displayValue(value), unit: unit ?? '' };
  }
  const u = (unit ?? '').trim().toLowerCase();
  let totalSeconds = null;
  if (u === 'h' || u === 'hr' || u === 'hrs' || u === 'hour' || u === 'hours' || u === 'ч') {
    totalSeconds = Math.round(value * 3600);
  } else if (u === 'm' || u === 'min' || u === 'mins' || u === 'minute' || u === 'minutes' || u === 'мин') {
    totalSeconds = Math.round(value * 60);
  } else if (u === 's' || u === 'sec' || u === 'secs' || u === 'second' || u === 'seconds' || u === 'с') {
    totalSeconds = Math.round(value);
  } else if (u === 'd' || u === 'day' || u === 'days' || u === 'д') {
    totalSeconds = Math.round(value * 86400);
  }
  if (totalSeconds === null) {
    return { text: displayValue(value), unit: unit ?? '' };
  }
  const hours = Math.floor(totalSeconds / 3600);
  const mins = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;
  const pad = n => String(n).padStart(2, '0');
  return { text: `${pad(hours)}:${pad(mins)}:${pad(secs)}`, unit: '' };
}

function renderComponentPresence() {
  const hasSources = $('component-grid').children.length > 0;
  const hasSolutions = ($('catalog-solutions-grid')?.children.length ?? 0) > 0;
  installedViews.components = hasSources || hasSolutions || Boolean(boardSupport);
  $('component-empty').hidden = installedViews.components || summarySourcesUnavailable;
}

function activeUnaTab() {
  const tab = new URLSearchParams(location.search).get('tab');
  return ['catalog', 'updates', 'ssh'].includes(tab) ? tab : 'overview';
}

function renderUnaTabs() {
  const tab = activeUnaTab();
  for (const name of ['overview', 'catalog', 'updates', 'ssh']) {
    const panel = $(`una-tab-${name}`);
    if (panel) panel.hidden = tab !== name;
    const btn = $(`una-tab-btn-${name}`);
    if (btn) {
      btn.classList.toggle('active', tab === name);
      btn.setAttribute('aria-selected', String(tab === name));
    }
  }
  for (const link of document.querySelectorAll('a[data-una-tab]')) {
    if (!link.dataset.unaTab) continue;
    const isCurrent = main.dataset.view === 'components' && link.dataset.unaTab === tab;
    link.classList.toggle('active', isCurrent);
    if (isCurrent) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  if (typeof renderUpdatePopup === 'function') renderUpdatePopup();
}

function renderSummarySources(widgets, unavailable) {
  const sources = new Map();
  for (const { source } of widgets) sources.set(JSON.stringify([source.kind, source.id]), source);
  const grid = $('component-grid');
  const entries = [...sources.values()];
  const renderKey = JSON.stringify([uiLocale, entries.map(s => [s.kind, s.id, s.name])]);
  if (renderKey !== lastSummarySourcesKey) {
    lastSummarySourcesKey = renderKey;
    grid.replaceChildren();
    for (const source of entries) {
      const card = element('article', 'market-card');
      card.dataset.source = source.id;
      const kind = t(source.kind === 'plugin' ? 'sourcePlugin' : 'sourceSolution');
      card.append(element('span', 'market-category', kind), element('h3', '', source.name),
        element('bdi', 'market-version', source.id));
      grid.append(card);
    }
  }
  summarySourcesUnavailable = unavailable;
  renderComponentPresence();
}

function switchUnaTab(targetTab) {
  const normalized = ['catalog', 'updates', 'ssh'].includes(targetTab) ? targetTab : 'overview';
  const url = new URL(location.href);
  url.pathname = '/overview/components';
  if (normalized === 'overview') url.searchParams.delete('tab');
  else url.searchParams.set('tab', normalized);
  history.pushState(null, '', url.href);
  restoreView();
  renderUnaTabs();
}
window.switchUnaTab = switchUnaTab;

const boardSupportPath = '/api/v1/catalog/board-support';
const boardSupportCleanupApi = '/api/v1/catalog/board-support/cleanup-stock';
let nandCleanupBusy = false;
let latestPowerMeter = null;
let lastSummaryReadings = new Map();
let lastHashrateKsol = null;
let lastPowerWidgetSource = '';
const boardSupportRebootKey = 'una-board-support-reboot';
const boardSupportPhases = new Map([
  ['downloading', 'updateDownloading'], ['unpacking', 'updateUnpacking'],
  ['verifying', 'updateVerifying'], ['installing', 'updateInstalling'],
  ['readback', 'updateReadback'], ['failed', 'updateFailed'],
  ['unavailable', 'errorUnavailable'], ['stop_mining', 'updateStopMining'],
  ['reboot_required', 'updateReady']
]);
const boardSupportPhasePills = new Map([
  ['current', { key: 'otaPhaseCurrent', tone: 'tag-good' }],
  ['available', { key: 'otaPhaseAvailable', tone: 'tag-accent' }],
  ['downloading', { key: 'otaPhaseDownloading', tone: 'tag-accent' }],
  ['unpacking', { key: 'otaPhaseUnpacking', tone: 'tag-accent' }],
  ['verifying', { key: 'otaPhaseVerifying', tone: 'tag-accent' }],
  ['installing', { key: 'otaPhaseInstalling', tone: 'tag-warning' }],
  ['readback', { key: 'otaPhaseReadback', tone: 'tag-warning' }],
  ['stop_mining', { key: 'otaPhaseStopMining', tone: 'tag-warning' }],
  ['reboot_required', { key: 'otaPhaseRebootRequired', tone: 'tag-good' }],
  ['rebooting', { key: 'otaPhaseRebooting', tone: 'tag-accent' }],
  ['failed', { key: 'otaPhaseFailed', tone: 'tag-danger' }],
  ['unavailable', { key: 'otaPhaseUnavailable', tone: 'tag-danger' }],
  ['authentication_required', { key: 'otaPhaseAuthRequired', tone: 'tag-warning' }]
]);
const boardSupportActivePhases = new Set(['downloading', 'unpacking', 'verifying', 'installing', 'readback']);
const boardSupportErrorKeys = new Set([
  'updateSignInFailed',
  'otaForbidden',
  'otaInitialPasswordRequired',
  'otaChannelFailed',
  'updateConflict',
  'errorUnavailable',
  'updateBootMismatch',
  'updateBootUnconfirmed',
  'updateFailed'
]);
const boardSupportGoodKeys = new Set([
  'otaCheckedNow',
  'otaChannelSwitched',
  'updateBootConfirmed'
]);
let boardSupportBusy = false;
let boardSupportChannelBusy = false;
let boardSupportLoading = false;
let boardSupportOffline = false;
let boardSupportResult = '';
let boardSupportResultVars = {};
let boardSupportPollTimer = null;
let boardSupportInitialTimer = null;
let boardSupportBackgroundTimer = null;
const updateDismissedStorageKey = 'una_dismissed_update_key';
const updatePopupSuppressedPhases = new Set([
  'downloading', 'unpacking', 'verifying', 'installing', 'readback',
  'writing', 'staged', 'stop_mining', 'reboot_required', 'rebooting'
]);
const boardSupportBackgroundPollMs = 10 * 60 * 1000;
const boardSupportInitialPollDelayMs = 2000;
let updatePopupSessionDismissedKey = '';
let boardSupportReboot;
try { boardSupportReboot = JSON.parse(sessionStorage.getItem(boardSupportRebootKey)); } catch (_) {}

function formatByteSize(bytes) {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num <= 0) return '—';
  if (num >= 1024 * 1024) {
    return `${(num / (1024 * 1024)).toFixed(1)} ${t('unitMB')}`;
  }
  return `${Math.round(num / 1024)} ${t('unitKB')}`;
}

function shortDigest(digest) {
  const raw = String(digest ?? '').trim();
  if (!raw) return '';
  if (raw.length <= 18) return raw;
  return `${raw.slice(0, 15)}…`;
}

function formatLastChecked(unixSeconds) {
  const sec = Number(unixSeconds);
  if (!Number.isFinite(sec) || sec <= 0) return '';
  try {
    return new Intl.DateTimeFormat(uiLocale, {
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit'
    }).format(new Date(sec * 1000));
  } catch {
    return new Date(sec * 1000).toISOString().slice(0, 16).replace('T', ' ');
  }
}

function buildUpdateNotificationKey(snapshot) {
  const latest = snapshot?.latest;
  const channel = String(snapshot?.channel || latest?.channel || '').trim().toLowerCase();
  const release = String(latest?.release ?? latest?.revision ?? '').trim();
  const version = String(latest?.version ?? latest?.release ?? latest?.revision ?? '').trim();
  if (!release && !version) return '';
  return `${channel}:${release}:${version}`;
}

function readDismissedUpdateKey() {
  try {
    return typeof localStorage !== 'undefined' ? (localStorage.getItem(updateDismissedStorageKey) || '') : '';
  } catch {
    return '';
  }
}

function writeDismissedUpdateKey(key) {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(updateDismissedStorageKey, key);
  } catch {}
}

function shouldShowUpdatePopup() {
  if (typeof authState === 'undefined' || authState !== 'authenticated') return false;
  if (!boardSupport || boardSupport.updateAvailable !== true) return false;
  const latest = boardSupport.latest;
  const version = String(latest?.version ?? latest?.release ?? '').trim();
  if (!version) return false;
  if (boardSupportReboot) return false;
  const phase = String(boardSupport.phase || '').toLowerCase();
  if (updatePopupSuppressedPhases.has(phase)) return false;
  if (main.dataset.view === 'components' && activeUnaTab() === 'updates') return false;
  const key = buildUpdateNotificationKey(boardSupport);
  if (!key) return false;
  if (readDismissedUpdateKey() === key) return false;
  if (updatePopupSessionDismissedKey === key) return false;
  return true;
}

function renderUpdatePopup() {
  const popup = $('update-available-popup');
  if (!popup) return;
  if (!shouldShowUpdatePopup()) {
    popup.hidden = true;
    return;
  }
  const latest = boardSupport.latest;
  const newVersion = String(latest.version || latest.release).trim();
  const currentVersion = String(
    boardSupport.osVersion || canonicalOsVersion || boardSupport.installed?.revision || ''
  ).trim();
  const channel = String(boardSupport.channel || latest.channel || 'stable').toLowerCase();
  const key = buildUpdateNotificationKey(boardSupport);
  popup.dataset.updateKey = key;
  const titleEl = $('update-popup-title');
  if (titleEl) {
    const titleText = t('updatePopupTitle', { version: newVersion });
    if (titleEl.textContent !== titleText) titleEl.textContent = titleText;
  }
  const versionsEl = $('update-popup-versions');
  if (versionsEl) {
    const versionText = currentVersion ? `${currentVersion} → ${newVersion}` : newVersion;
    if (versionsEl.textContent !== versionText) versionsEl.textContent = versionText;
  }
  const channelEl = $('update-popup-channel');
  if (channelEl) {
    const chClass = `tag ${channel === 'stable' ? 'tag-good' : 'tag-accent'} update-popup-channel`;
    if (channelEl.className !== chClass) channelEl.className = chClass;
    if (channelEl.textContent !== channel) channelEl.textContent = channel;
  }
  popup.hidden = false;
}

function dismissUpdatePopupForVersion() {
  const key = buildUpdateNotificationKey(boardSupport);
  if (key) writeDismissedUpdateKey(key);
  renderUpdatePopup();
}

function bindUpdatePopup() {
  const gotoBtn = $('update-popup-goto');
  if (gotoBtn) {
    gotoBtn.addEventListener('click', () => {
      updatePopupSessionDismissedKey = buildUpdateNotificationKey(boardSupport);
      const popup = $('update-available-popup');
      if (popup) popup.hidden = true;
      switchUnaTab('updates');
    });
  }
  const dismissBtn = $('update-popup-dismiss');
  if (dismissBtn) dismissBtn.addEventListener('click', dismissUpdatePopupForVersion);
  const closeBtn = $('update-popup-close');
  if (closeBtn) closeBtn.addEventListener('click', dismissUpdatePopupForVersion);
}

function startBoardSupportBackgroundPolling() {
  if (typeof window.setTimeout === 'function' && !boardSupportInitialTimer) {
    boardSupportInitialTimer = window.setTimeout(() => {
      boardSupportInitialTimer = null;
      if (!document.hidden && authState === 'authenticated' && main.dataset.view !== 'components') {
        void loadBoardSupport(false);
      }
    }, boardSupportInitialPollDelayMs);
  }
  if (typeof window.setInterval === 'function' && !boardSupportBackgroundTimer) {
    boardSupportBackgroundTimer = window.setInterval(() => {
      if (!document.hidden && authState === 'authenticated') {
        void loadBoardSupport(false);
      }
    }, boardSupportBackgroundPollMs);
  }
}

function syncBoardSupportPolling() {
  const shouldPoll = Boolean(boardSupportReboot) || boardSupportActivePhases.has(boardSupport?.phase);
  if (shouldPoll && !boardSupportPollTimer && typeof window.setInterval === 'function') {
    boardSupportPollTimer = window.setInterval(() => {
      if (!document.hidden) void loadBoardSupport(false);
    }, 1500);
  } else if (!shouldPoll && boardSupportPollTimer && typeof window.clearInterval === 'function') {
    window.clearInterval(boardSupportPollTimer);
    boardSupportPollTimer = null;
  }
}

function renderOtaSteps(effectivePhase) {
  const list = $('os-update-steps');
  if (!list || !list.children) return;
  const order = ['download', 'verify', 'nand', 'reboot'];
  let activeIndex = -1;
  let doneCount = 0;
  let isError = false;
  if (boardSupportResult === 'updateBootConfirmed') {
    doneCount = 4;
  } else if (effectivePhase === 'downloading' || effectivePhase === 'unpacking') {
    activeIndex = 0;
  } else if (effectivePhase === 'verifying') {
    doneCount = 1;
    activeIndex = 1;
  } else if (effectivePhase === 'installing' || effectivePhase === 'readback') {
    doneCount = 2;
    activeIndex = 2;
  } else if (effectivePhase === 'reboot_required' || effectivePhase === 'stop_mining' || effectivePhase === 'rebooting') {
    doneCount = 3;
    activeIndex = 3;
  } else if (effectivePhase === 'failed') {
    isError = true;
    const pPhase = boardSupport?.progress?.phase;
    activeIndex = pPhase === 'verifying' ? 1 : (pPhase === 'installing' || pPhase === 'readback') ? 2 : 0;
    doneCount = activeIndex;
  }
  for (const node of list.children) {
    const step = node.dataset?.osStep;
    const idx = order.indexOf(step);
    if (idx < 0) continue;
    node.classList.toggle('is-done', idx < doneCount);
    node.classList.toggle('is-active', !isError && idx === activeIndex);
    node.classList.toggle('is-error', isError && idx === activeIndex);
  }
}

function renderNandStorageCard() {
  const card = $('nand-storage-card');
  const nand = boardSupport?.nand;
  const hasNand = Boolean(nand && typeof nand === 'object');
  if (card) card.hidden = !hasNand;

  const targetDev = hasNand ? (nand.target_device || '/dev/mtd1') : '';
  const bootKnown = hasNand && (typeof nand.nand_flashed === 'boolean' || Boolean(nand.boot_source));
  const isFlashed = hasNand && (nand.nand_flashed === true || String(nand.boot_source || '').toLowerCase() === 'nand');
  const badgeText = isFlashed
    ? t('nandBadgeFlashed', { device: targetDev || '/dev/mtd1' })
    : t('nandBadgeRamOnly');
  const badgeCls = isFlashed ? 'tag tag-good' : 'tag tag-warning';

  for (const id of ['una-hero-nand-badge', 'nand-boot-source-badge']) {
    const el = $(id);
    if (!el) continue;
    el.hidden = !bootKnown;
    if (bootKnown) {
      el.textContent = badgeText;
      el.className = badgeCls;
    }
  }
  const heroFlashBtn = $('una-hero-flash-nand-btn');
  if (heroFlashBtn) heroFlashBtn.hidden = !bootKnown || isFlashed;

  if (!card || !hasNand) return;

  const nandKey = JSON.stringify([uiLocale, boardSupport?.bootId || '', nand, nandCleanupBusy]);
  if (nandKey === lastNandRenderKey) return;
  lastNandRenderKey = nandKey;

  const targetPill = $('nand-target-pill');
  if (targetPill) {
    targetPill.hidden = !nand.target_device;
    targetPill.textContent = nand.target_device || '';
  }
  if ($('nand-summary-device')) text('nand-summary-device', nand.target_device || '—');
  if ($('nand-summary-boot-id')) text('nand-summary-boot-id', boardSupport?.bootId || '—');

  const stagedEl = $('nand-summary-staged');
  if (stagedEl) {
    stagedEl.replaceChildren();
    if (nand.staged_release) {
      const stagedText = nand.staged_verified
        ? t('nandStagedVerified', { release: String(nand.staged_release) })
        : t('nandStagedPending', { release: String(nand.staged_release) });
      stagedEl.append(element('span', `tag ${nand.staged_verified ? 'tag-good' : 'tag-accent'}`, stagedText));
    } else {
      stagedEl.append(element('span', 'muted', t('nandStagedIdle')));
    }
  }

  const tbody = $('nand-partitions-body');
  if (tbody) {
    tbody.replaceChildren();
    const parts = Array.isArray(nand.partitions) ? nand.partitions : [];
    for (const part of parts) {
      const isTarget = Boolean(part.is_ota_target || (targetDev && part.device === targetDev));
      const lowerName = String(part.name || '').toLowerCase();
      const isConfig = !isTarget && Boolean(
        part.is_config
        || part.device === '/dev/mtd2'
        || lowerName === 'configs'
        || lowerName === 'config'
      );
      const tr = element('tr', isTarget ? 'is-ota-target' : isConfig ? 'is-config-part' : '');
      const devTd = element('td');
      devTd.append(element('code', '', part.device || '—'));
      const nameTd = element('td', '', part.name || '—');
      const sizeTd = element('td', 'tabular-nums', formatByteSize(part.size_bytes));
      const eraseTd = element('td', 'tabular-nums', formatByteSize(part.erasesize_bytes));
      const roleTd = element('td');
      if (isTarget) {
        roleTd.append(element('span', 'tag tag-accent', t('nandRoleOtaTarget')));
      } else if (isConfig) {
        roleTd.append(element('span', 'tag tag-info', t('nandRoleConfigModules')));
      } else {
        roleTd.append(element('span', 'muted', t('nandRoleSystem')));
      }
      tr.append(devTd, nameTd, sizeTd, eraseTd, roleTd);
      tbody.append(tr);
    }
  }

  const configBox = $('nand-config-storage-box');
  if (configBox) {
    const cs = nand.config_storage;
    const hasConfigStorage = Boolean(cs && typeof cs === 'object');
    configBox.hidden = !hasConfigStorage;
    if (hasConfigStorage) {
      const mountPath = cs.mount_path || cs.path || '/config';
      const devPath = cs.device || '/dev/mtd2';
      const totalBytes = Number(cs.total_bytes ?? cs.capacity_bytes ?? 0);
      const usedBytes = Number(cs.used_bytes ?? 0);
      const freeBytes = Number(cs.free_bytes ?? cs.available_bytes ?? Math.max(0, totalBytes - usedBytes));
      const pct = totalBytes > 0
        ? Math.min(100, Math.max(usedBytes > 0 ? 2 : 0, Math.round((usedBytes / totalBytes) * 100)))
        : 0;
      if ($('nand-config-storage-title')) {
        text('nand-config-storage-title', t('nandConfigStorageTitle', { mount: mountPath, device: devPath }));
      }
      const unaUsageEl = $('nand-una-config-usage');
      if (unaUsageEl) {
        const unaBytes = cs.una_bytes;
        const hasUna = unaBytes !== null && unaBytes !== undefined && Number.isFinite(Number(unaBytes));
        unaUsageEl.hidden = !hasUna;
        if (hasUna) {
          unaUsageEl.textContent = t('nandUnaConfigUsage', { size: formatByteSize(Number(unaBytes)) });
        }
      }
      if ($('nand-config-storage-usage')) {
        text('nand-config-storage-usage', t('nandConfigUsageSummary', {
          used: formatByteSize(usedBytes),
          total: formatByteSize(totalBytes),
          free: formatByteSize(freeBytes)
        }));
      }
      const fill = $('nand-config-usage-fill');
      if (fill) {
        fill.style.width = `${pct}%`;
        fill.className = `nand-usage-fill${pct >= 92 ? ' is-danger' : pct >= 80 ? ' is-warn' : ''}`;
      }
      const filesWrap = $('nand-config-files-list');
      if (filesWrap) {
        filesWrap.replaceChildren();
        const rawFiles = Array.isArray(cs.files) ? cs.files
          : Array.isArray(cs.entries) ? cs.entries : [];
        if (rawFiles.length) {
          for (const entry of rawFiles) {
            const rawName = typeof entry === 'string' ? entry : (entry?.name || entry?.path || '');
            if (!rawName) continue;
            const baseName = rawName.split('/').pop() || rawName;
            const sizeBytes = typeof entry === 'object' ? (entry.size_bytes ?? entry.size ?? null) : null;
            const pill = element('span', 'nand-file-pill');
            pill.append(element('code', '', baseName));
            if (sizeBytes !== null && Number.isFinite(Number(sizeBytes))) {
              pill.append(element('span', 'muted tabular-nums', formatByteSize(Number(sizeBytes))));
            }
            filesWrap.append(pill);
          }
        } else {
          filesWrap.append(element('span', 'muted', t('nandConfigFilesEmpty')));
        }
      }
      const legacyBox = $('nand-legacy-cleanup-box');
      if (legacyBox) {
        const legacyFiles = Array.isArray(cs.legacy_files) ? cs.legacy_files : [];
        legacyBox.hidden = legacyFiles.length === 0;
        if (legacyFiles.length > 0) {
          const sumSize = legacyFiles.reduce((acc, f) => acc + (typeof f === 'object' ? Number(f?.size_bytes ?? f?.size ?? 0) : 0), 0);
          const legacyBytes = cs.legacy_bytes != null && Number.isFinite(Number(cs.legacy_bytes))
            ? Number(cs.legacy_bytes) : sumSize;
          if ($('nand-legacy-summary')) {
            text('nand-legacy-summary', t('nandLegacyFoundSummary', {
              count: displayValue(legacyFiles.length),
              size: formatByteSize(legacyBytes)
            }));
          }
          const legacyList = $('nand-legacy-files-list');
          if (legacyList) {
            legacyList.replaceChildren();
            for (const lf of legacyFiles) {
              const rawName = typeof lf === 'string' ? lf : (lf?.name || lf?.path || '');
              if (!rawName) continue;
              const baseName = rawName.split('/').pop() || rawName;
              const sz = typeof lf === 'object' ? (lf.size_bytes ?? lf.size ?? null) : null;
              const pill = element('span', 'nand-file-pill');
              pill.append(element('code', '', baseName));
              if (sz !== null && Number.isFinite(Number(sz))) {
                pill.append(element('span', 'muted tabular-nums', formatByteSize(Number(sz))));
              }
              legacyList.append(pill);
            }
          }
          const isAdmin = typeof authState === 'undefined' || authState !== 'authenticated' || authStatus?.role === 'admin';
          if ($('nand-cleanup-stock-btn')) $('nand-cleanup-stock-btn').disabled = nandCleanupBusy || !isAdmin;
          if ($('nand-cleanup-confirm-btn')) $('nand-cleanup-confirm-btn').disabled = nandCleanupBusy || !isAdmin;
        } else if ($('nand-cleanup-confirm-wrap')) {
          $('nand-cleanup-confirm-wrap').hidden = true;
        }
      }
    }
  }
}

async function cleanupStockNandConfig() {
  if (nandCleanupBusy) return;
  nandCleanupBusy = true;
  lastNandRenderKey = '';
  if ($('nand-cleanup-message')) text('nand-cleanup-message', '');
  renderNandStorageCard();
  try {
    const response = await fetch(boardSupportCleanupApi, {
      method: 'POST',
      cache: 'no-store',
      credentials: 'same-origin',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: '{}'
    });
    if (response.status === 401 || response.status === 403) {
      if ($('nand-cleanup-message')) text('nand-cleanup-message', t(boardSupportForbiddenKey()));
      return;
    }
    if (!response.ok) {
      if ($('nand-cleanup-message')) text('nand-cleanup-message', t('errorUnavailable'));
      return;
    }
    const res = await response.json().catch(() => ({}));
    if ($('nand-cleanup-confirm-wrap')) $('nand-cleanup-confirm-wrap').hidden = true;
    if ($('nand-cleanup-stock-btn')) $('nand-cleanup-stock-btn').hidden = false;
    const freed = Number(res?.freed_bytes ?? 0);
    if ($('nand-cleanup-message')) {
      text('nand-cleanup-message', freed > 0
        ? t('nandCleanupDoneFreed', { size: formatByteSize(freed) })
        : t('nandCleanupDone'));
    }
    lastNandRenderKey = '';
    await loadBoardSupport(false);
  } catch {
    if ($('nand-cleanup-message')) text('nand-cleanup-message', t('errorUnavailable'));
  } finally {
    nandCleanupBusy = false;
    lastNandRenderKey = '';
    renderNandStorageCard();
  }
}

function boardSupportForbiddenKey() {
  return typeof authState !== 'undefined'
    && authState === 'authenticated'
    && (authStatus?.initialPassword === true || authStatus?.initial_password === true)
    ? 'otaInitialPasswordRequired'
    : 'otaForbidden';
}

function renderBoardSupport() {
  $('board-support-catalog').hidden = !boardSupport;
  const update = boardSupport?.update;
  const latest = boardSupport?.latest;
  const target = update || latest;
  const installedDisplay = (boardSupport?.osVersion || canonicalOsVersion)
    ? resolvedOsVersion()
    : (boardSupport?.installed?.revision || resolvedOsVersion());
  const targetDisplay = target ? (target.version || target.revision || '') : '';
  const isChannelEmpty = Boolean(boardSupport?.channelEmpty && !target);
  const feedHost = boardSupport?.feedHost || 'hub.unahash.com';
  const activeChannel = String(boardSupport?.channel || latest?.channel || 'rc').toLowerCase();
  const isTransfer = boardSupportActivePhases.has(boardSupport?.phase);
  const effectivePhase = boardSupportReboot
    ? 'rebooting'
    : (boardSupportOffline ? 'unavailable' : (boardSupport?.phase || 'current'));

  $('board-support-target-line').hidden = !target && !isChannelEmpty;
  setTextIfChanged('board-support-installed', installedDisplay);
  const targetValEl = $('board-support-target');
  if (targetValEl) {
    targetValEl.hidden = isChannelEmpty;
    if (targetValEl.textContent !== targetDisplay) targetValEl.textContent = targetDisplay;
  }
  const latestEmptyEl = $('os-latest-empty');
  if (latestEmptyEl) {
    latestEmptyEl.hidden = !isChannelEmpty;
    if (isChannelEmpty) setTextIfChanged('os-latest-empty', t('otaChannelEmptyMessage'));
  }

  const subtitleEl = $('os-update-subtitle');
  if (subtitleEl) subtitleEl.textContent = t('otaHeroSubtitle', { host: feedHost });

  const lastCheckedEl = $('os-last-checked');
  if (lastCheckedEl) {
    const formatted = formatLastChecked(boardSupport?.lastCheckedUnix);
    lastCheckedEl.hidden = !formatted;
    if (formatted) {
      const label = t('otaLastChecked', { time: formatted });
      if (lastCheckedEl.textContent !== label) lastCheckedEl.textContent = label;
    }
  }

  const pillEl = $('os-phase-pill');
  if (pillEl) {
    const pillSpec = boardSupportPhasePills.get(effectivePhase) || { key: 'otaPhaseCurrent', tone: 'tag-good' };
    pillEl.textContent = t(pillSpec.key);
    pillEl.className = `tag os-phase-pill ${pillSpec.tone}`;
  }

  const channelDisabled = boardSupportBusy || boardSupportChannelBusy || boardSupportOffline
    || Boolean(boardSupportReboot) || isTransfer
    || boardSupport?.phase === 'authentication_required'
    || (typeof authState !== 'undefined' && authState === 'authenticated' && authStatus?.role !== 'admin');
  for (const ch of ['stable', 'rc']) {
    const btn = $(`os-channel-${ch}`);
    if (!btn) continue;
    const isSel = activeChannel === ch;
    btn.classList.toggle('active', isSel);
    btn.setAttribute('aria-pressed', String(isSel));
    btn.disabled = channelDisabled;
  }

  const instBoard = $('os-installed-board');
  if (instBoard) instBoard.textContent = boardSupport?.installed?.id || 'z15e-zynq7000';
  const instRev = $('os-installed-rev');
  if (instRev) {
    instRev.textContent = boardSupport?.installed?.revision
      ? t('otaReleaseNum', { release: String(boardSupport.installed.revision) }) : '';
  }
  const instDigest = $('os-installed-digest');
  if (instDigest) {
    const short = shortDigest(boardSupport?.installed?.digest);
    instDigest.hidden = !short;
    instDigest.textContent = short;
    if (boardSupport?.installed?.digest) instDigest.title = boardSupport.installed.digest;
  }

  const latestEyebrow = $('os-latest-eyebrow');
  if (latestEyebrow) latestEyebrow.textContent = `${t('otaAvailableInChannel')} · ${feedHost}`;
  const latestBadge = $('os-latest-badge');
  if (latestBadge) {
    latestBadge.hidden = !target;
    if (target) {
      const isNew = Boolean(update);
      latestBadge.textContent = t(isNew ? 'otaBadgeNewVersion' : 'otaBadgeSameVersion');
      latestBadge.className = `tag ${isNew ? 'tag-accent' : 'tag-good'}`;
    }
  }
  const latestRel = $('os-latest-release');
  if (latestRel) {
    latestRel.textContent = target?.release || target?.revision
      ? t('otaReleaseNum', { release: String(target.release || target.revision) }) : '';
  }
  const latestSize = $('os-latest-size');
  if (latestSize) {
    latestSize.textContent = target?.sizeBytes ? formatByteSize(target.sizeBytes) : '';
  }
  const latestSig = $('os-latest-sig');
  if (latestSig) latestSig.hidden = !target;

  renderOtaSteps(effectivePhase);

  const progWrap = $('os-update-progress-wrap');
  const prog = boardSupport?.progress;
  const downloaded = Number(prog?.downloadedBytes ?? 0);
  const total = Number(prog?.totalBytes ?? 0);
  const progError = typeof prog?.error === 'string' && prog.error.trim() ? prog.error.trim() : '';
  const showProg = isTransfer || Boolean(progError) || (downloaded > 0 && total > 0 && effectivePhase === 'downloading');
  if (progWrap) {
    progWrap.hidden = !showProg;
    if (showProg) {
      const pct = total > 0 ? Math.min(100, Math.round((downloaded / total) * 100)) : (isTransfer ? 100 : 0);
      const bar = $('os-update-progress-bar');
      if (bar && bar.style) bar.style.width = `${pct}%`;
      const track = $('os-update-progress-track');
      if (track) track.setAttribute('aria-valuenow', String(pct));
      const labelEl = $('os-update-progress-label');
      const phasePill = boardSupportPhasePills.get(effectivePhase);
      if (labelEl) labelEl.textContent = phasePill ? t(phasePill.key) : '';
      const metaEl = $('os-update-progress-meta');
      if (metaEl) {
        metaEl.textContent = total > 0
          ? `${pct}% · ${formatByteSize(downloaded)} / ${formatByteSize(total)}`
          : '';
      }
      const errEl = $('os-update-progress-error');
      if (errEl) {
        errEl.hidden = !progError;
        errEl.textContent = progError;
      }
    }
  }

  const miningGuard = $('os-mining-guard');
  if (miningGuard) miningGuard.hidden = !boardSupport?.mining;

  const phase = boardSupportPhases.get(boardSupport?.phase);
  const key = boardSupportReboot
    ? (Date.now() <= boardSupportReboot.deadline ? 'updateRebooting' : 'updateBootUnconfirmed')
    : boardSupportResult || (boardSupportOffline ? 'errorUnavailable' : phase);
  const message = key ? t(key, boardSupportResultVars) : '';
  const statusEl = $('board-support-status');
  if (statusEl.textContent !== message) text('board-support-status', message);
  if (statusEl.classList) {
    statusEl.classList.toggle('is-error', Boolean(key && boardSupportErrorKeys.has(key)));
    statusEl.classList.toggle('is-good', Boolean(key && boardSupportGoodKeys.has(key)));
  }

  const canReboot = Boolean(update?.canReboot || latest?.canReboot);
  const canApplyNew = Boolean(update?.canApply);
  const action = $('board-support-action');
  const kind = boardSupport?.phase === 'authentication_required' ? 'authenticate'
    : canReboot ? 'reboot' : canApplyNew ? 'apply' : '';
  action.dataset.action = kind;
  action.hidden = !kind;
  action.disabled = boardSupportBusy || boardSupportChannelBusy || boardSupportOffline || Boolean(boardSupportReboot);
  if (kind === 'authenticate') text('board-support-action', t('updateSignIn'));
  else if (kind === 'reboot') text('board-support-action', t('otaRebootApplyBtn'));
  else if (kind === 'apply') text('board-support-action', t('otaInstallVersionBtn', { version: update.version || update.revision }));
  else text('board-support-action', '');

  const reapplyBtn = $('board-support-reapply');
  if (reapplyBtn) {
    const showReapply = boardSupport?.phase === 'current' && Boolean(latest)
      && !boardSupportReboot && !canReboot && !canApplyNew;
    reapplyBtn.hidden = !showReapply;
    reapplyBtn.disabled = boardSupportBusy || boardSupportChannelBusy || boardSupportOffline
      || Boolean(boardSupport?.mining) || !latest?.canApply;
    reapplyBtn.title = boardSupport?.mining ? t('otaReapplyMiningHint') : '';
  }

  renderNandStorageCard();

  // Sync UNA Overview Hero & Rows
  syncOsVersionBadges();
  const heroCh = $('una-hero-channel');
  if (heroCh) {
    heroCh.hidden = !boardSupport;
    const chTxt = activeChannel === 'stable' ? t('otaChannelStable') : t('otaChannelRc');
    if (heroCh.textContent !== chTxt) heroCh.textContent = chTxt;
    const chCls = `tag ${activeChannel === 'stable' ? 'tag-good' : 'tag-accent'}`;
    if (heroCh.className !== chCls) heroCh.className = chCls;
  }
  const heroPlat = $('una-hero-platform');
  if (heroPlat && boardSupport?.installed?.id) setTextIfChanged('una-hero-platform', boardSupport.installed.id);
  const heroFeed = $('una-hero-feed-host');
  if (heroFeed) setTextIfChanged('una-hero-feed-host', feedHost);

  const ovFwVer = $('una-ov-fw-ver');
  if (ovFwVer && boardSupport?.installed?.revision) {
    setTextIfChanged('una-ov-fw-ver', t('otaReleaseNum', { release: String(boardSupport.installed.revision) }));
  }
  const ovOtaVer = $('una-ov-ota-ver');
  if (ovOtaVer) {
    setTextIfChanged('una-ov-ota-ver', activeChannel === 'stable' ? t('otaChannelStable') : t('otaChannelRc'));
  }
  const ovOtaStatus = $('una-ov-ota-status');
  if (ovOtaStatus) {
    const hasUpd = Boolean(update);
    const otaTxt = t(canReboot ? 'otaPhaseRebootRequired' : hasUpd ? 'unaStatusUpdateAvail' : 'unaStatusCurrent');
    if (ovOtaStatus.textContent !== otaTxt) ovOtaStatus.textContent = otaTxt;
    const otaCls = `tag tag-dot ${canReboot || hasUpd ? 'tag-accent' : 'tag-good'}`;
    if (ovOtaStatus.className !== otaCls) ovOtaStatus.className = otaCls;
  }
  const updateSummaryEl = $('una-overview-update-summary');
  if (updateSummaryEl) {
    const targetDev = boardSupport?.nand?.target_device;
    const chLabel = activeChannel === 'stable' ? t('otaChannelStable') : t('otaChannelRc');
    let nextSummary = t('unaUpdateUpToDate');
    if (update) {
      nextSummary = t('unaUpdateAvailableSummary', { version: update.version || update.revision });
    } else if (boardSupport?.installed?.revision && targetDev) {
      nextSummary = t('unaOtaAgentMetrics', {
        channel: chLabel,
        release: String(boardSupport.installed.revision),
        device: targetDev
      });
    } else if (boardSupport?.installed?.revision) {
      nextSummary = t('unaOtaAgentMetricsSimple', {
        channel: chLabel,
        release: String(boardSupport.installed.revision)
      });
    }
    if (updateSummaryEl.textContent !== nextSummary) updateSummaryEl.textContent = nextSummary;
  }

  syncBoardSupportPolling();
  renderComponentPresence();
  renderUpdatePopup();
  if (typeof renderCatalogSolutions === 'function') renderCatalogSolutions();
}

window.getBoardSupportSnapshot = () => boardSupport;

async function boardSupportRequest(suffix, body) {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 12000);
  try {
    const options = { cache: 'no-store', signal: controller.signal, credentials: 'same-origin',
      headers: { Accept: 'application/json' } };
    if (body) {
      options.method = 'POST';
      options.headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(body);
    }
    const response = await fetch(boardSupportPath + suffix, options);
    if (response.status === 404 && !body) return null;
    if (!response.ok) throw Object.assign(new Error(), { status: response.status });
    return response.json();
  } finally {
    window.clearTimeout(timer);
  }
}

async function loadBoardSupport(authenticate = false, notifyChecked = false) {
  if (boardSupportLoading || boardSupportBusy) return;
  boardSupportLoading = true;
  try {
    const query = authenticate ? '?authenticate=1' : (notifyChecked ? '?check=1' : '');
    const snapshot = await boardSupportRequest(query);
    if (boardSupportBusy) return;
    boardSupportOffline = false;
    if (snapshot || !boardSupportReboot) boardSupport = snapshot;
    if (notifyChecked && !boardSupportReboot) {
      boardSupportResult = 'otaCheckedNow';
      boardSupportResultVars = {};
    }
    if (boardSupportReboot && snapshot?.installed &&
        (snapshot.bootId !== boardSupportReboot.bootId || Date.now() > boardSupportReboot.deadline)) {
      if (snapshot.bootId === boardSupportReboot.bootId) boardSupportResult = 'updateBootUnconfirmed';
      else boardSupportResult = snapshot.installed.digest === boardSupportReboot.targetDigest
        ? 'updateBootConfirmed' : 'updateBootMismatch';
      boardSupportResultVars = {};
      boardSupportReboot = undefined;
      try { sessionStorage.removeItem(boardSupportRebootKey); } catch (_) {}
    }
  } catch {
    if (boardSupportBusy) return;
    boardSupportOffline = !authenticate;
    if (authenticate) {
      boardSupportResult = 'updateSignInFailed';
      boardSupportResultVars = {};
    }
  } finally {
    boardSupportLoading = false;
    renderBoardSupport();
    renderConnection();
  }
}

async function switchBoardSupportChannel(channel) {
  if (boardSupportBusy || boardSupportChannelBusy || boardSupportOffline || boardSupportReboot) return;
  if (!['stable', 'rc'].includes(channel)) return;
  if (String(boardSupport?.channel || '').toLowerCase() === channel) return;
  boardSupportChannelBusy = true;
  boardSupportResult = 'otaChannelSwitching';
  boardSupportResultVars = {};
  renderBoardSupport();
  try {
    const snapshot = await boardSupportRequest('/channel', { channel });
    if (snapshot) boardSupport = snapshot;
    boardSupportOffline = false;
    boardSupportResult = 'otaChannelSwitched';
    boardSupportResultVars = { channel: channel === 'stable' ? t('otaChannelStable') : t('otaChannelRc') };
  } catch (error) {
    boardSupportResult = error.status === 401
      ? 'updateSignInFailed' : error.status === 403
        ? boardSupportForbiddenKey() : error.status === 409
          ? 'updateConflict' : 'otaChannelFailed';
    boardSupportResultVars = {};
  } finally {
    boardSupportChannelBusy = false;
    renderBoardSupport();
  }
}

async function changeBoardSupport() {
  const action = $('board-support-action').dataset.action;
  const target = action === 'reboot'
    ? (boardSupport?.update || boardSupport?.latest)
    : boardSupport?.update;
  if (boardSupportBusy || boardSupportChannelBusy || boardSupportOffline || boardSupportReboot || !action) return;
  if (action === 'authenticate') {
    boardSupportResult = '';
    boardSupportResultVars = {};
    await loadAuthStatus(true);
    await loadBoardSupport(false);
    return;
  }
  const versionLabel = target?.version || target?.revision || '';
  if (!target || !window.confirm(t(action === 'apply' ? 'updateConfirmInstall' : 'updateConfirmReboot',
    { version: versionLabel }))) return;
  boardSupportBusy = true;
  boardSupportResult = '';
  boardSupportResultVars = {};
  renderBoardSupport();
  const selection = {
    bootId: boardSupport.bootId,
    installedDigest: boardSupport.installed.digest,
    release: target.release,
    targetDigest: target.digest
  };
  try {
    const accepted = await boardSupportRequest('/' + action, selection);
    if (accepted.phase === 'rebooting') {
      boardSupportReboot = { ...selection, deadline: Date.now() + 180000 };
      try { sessionStorage.setItem(boardSupportRebootKey, JSON.stringify(boardSupportReboot)); } catch (_) {}
    } else {
      boardSupport.phase = accepted.phase;
      if (boardSupport.update) boardSupport.update.canApply = false;
      if (boardSupport.latest) boardSupport.latest.canApply = false;
    }
  } catch (error) {
    boardSupportResult = error.status === 401
      ? 'updateSignInFailed' : error.status === 403
        ? boardSupportForbiddenKey() : error.status === 409
          ? 'updateConflict' : 'errorUnavailable';
    boardSupportResultVars = {};
  } finally {
    boardSupportBusy = false;
    renderBoardSupport();
    void loadBoardSupport();
  }
}

async function reapplyBoardSupport() {
  const latest = boardSupport?.latest;
  if (boardSupportBusy || boardSupportChannelBusy || boardSupportOffline || boardSupportReboot || !latest || boardSupport?.mining) return;
  const versionLabel = latest.version || latest.revision || '';
  const deviceLabel = boardSupport?.nand?.target_device || '/dev/mtd1';
  if (!window.confirm(t('otaReapplyConfirm', { version: versionLabel, device: deviceLabel }))) return;
  boardSupportBusy = true;
  boardSupportResult = '';
  boardSupportResultVars = {};
  renderBoardSupport();
  const selection = {
    bootId: boardSupport.bootId,
    installedDigest: boardSupport.installed.digest,
    release: latest.release,
    targetDigest: latest.digest,
    forceReapply: true
  };
  try {
    const accepted = await boardSupportRequest('/apply', selection);
    boardSupport.phase = accepted.phase;
    if (boardSupport.latest) boardSupport.latest.canApply = false;
  } catch (error) {
    boardSupportResult = error.status === 401
      ? 'updateSignInFailed' : error.status === 403
        ? boardSupportForbiddenKey() : error.status === 409
          ? 'updateConflict' : 'errorUnavailable';
    boardSupportResultVars = {};
  } finally {
    boardSupportBusy = false;
    renderBoardSupport();
    void loadBoardSupport();
  }
}

async function stopMiningForUpdate() {
  const btn = $('os-stop-mining-btn');
  if (btn) btn.disabled = true;
  try {
    if (typeof demoOperatingSnapshot === 'undefined' || !demoOperatingSnapshot?.selected) {
      if (typeof loadOperating === 'function') await loadOperating(false);
    }
    if (typeof sendOperating === 'function' && typeof demoOperatingSnapshot !== 'undefined' && demoOperatingSnapshot?.selected) {
      await sendOperating(demoOperatingSnapshot.selected, 'stop');
    }
    window.setTimeout(() => void loadBoardSupport(false), 1200);
  } finally {
    if (btn) btn.disabled = false;
  }
}

function renderOverviewPowerCard(readings, hashrateKsol) {
  const card = $('metric-power-card');
  const strip = $('overview-metrics-strip');
  if (!card) return;

  const widgetPower = readings?.get?.('power');
  const widgetVoltage = readings?.get?.('power-voltage') || readings?.get?.('voltage');
  const widgetCurrent = readings?.get?.('power-current') || readings?.get?.('current');
  const widgetToday = readings?.get?.('energy-today');
  const widgetEff = readings?.get?.('power-efficiency');
  const pm = latestPowerMeter && typeof latestPowerMeter === 'object' ? latestPowerMeter : null;

  const rawWatts = hasReading(widgetPower) ? Number(widgetPower.value)
    : (pm?.watts != null ? Number(pm.watts) : (pm?.power_w != null ? Number(pm.power_w) : NaN));
  const hasWatts = Number.isFinite(rawWatts);

  card.hidden = !hasWatts;
  if (strip) strip.classList.toggle('has-power', hasWatts);
  if (!hasWatts) return;

  if (typeof overviewHistory?.setPowerAvailable === 'function') {
    overviewHistory.setPowerAvailable(true);
  }

  const valEl = $('metric-power-value');
  const unitEl = $('metric-power-unit');
  if (valEl) valEl.textContent = displayValue(Math.round(rawWatts));
  if (unitEl) {
    unitEl.textContent = (hasReading(widgetPower) && widgetPower.unit?.trim()) ? widgetPower.unit.trim() : t('unitW');
    unitEl.hidden = false;
  }

  const sourceRaw = String(pm?.source || lastPowerWidgetSource || '').trim();
  const sourceLabel = /smartlife|tuya/i.test(sourceRaw) ? 'Smart Life'
    : /tapo|kasa/i.test(sourceRaw) ? 'Tapo'
      : sourceRaw;
  const srcEl = $('metric-power-source');
  if (srcEl) {
    srcEl.hidden = !sourceLabel;
    if (sourceLabel) srcEl.textContent = sourceLabel;
  }

  const notes = [];
  const computedEff = rawWatts > 0 && Number.isFinite(hashrateKsol) && hashrateKsol > 0
    ? rawWatts / hashrateKsol : NaN;
  const effVal = Number.isFinite(computedEff) ? computedEff
    : (hasReading(widgetEff) ? Number(widgetEff.value)
      : (pm?.efficiency_j_per_ksol != null ? Number(pm.efficiency_j_per_ksol) : NaN));
  if (Number.isFinite(effVal) && effVal > 0) {
    notes.push(`${displayValue(Number(effVal.toFixed(1)))} ${t('unitJPerKsol')}`);
  }
  const voltVal = hasReading(widgetVoltage) ? Number(widgetVoltage.value)
    : (pm?.voltage_v != null ? Number(pm.voltage_v) : NaN);
  if (Number.isFinite(voltVal) && voltVal > 0) {
    notes.push(`${displayValue(Math.round(voltVal))} ${t('unitV')}`);
  }
  const currVal = hasReading(widgetCurrent) ? Number(widgetCurrent.value)
    : (pm?.current_a != null ? Number(pm.current_a) : NaN);
  if (Number.isFinite(currVal) && currVal >= 0) {
    notes.push(`${displayValue(Number(currVal.toFixed(1)))} ${t('unitA')}`);
  }
  const pmKwh = pm?.kwh_today ?? pm?.today_kwh ?? pm?.energy_today_kwh
    ?? (pm?.wh_today != null ? Number(pm.wh_today) / 1000 : null);
  const todayVal = hasReading(widgetToday) ? Number(widgetToday.value)
    : (pmKwh != null ? Number(pmKwh) : NaN);
  if (Number.isFinite(todayVal) && todayVal >= 0) {
    notes.push(`${displayValue(Number(todayVal.toFixed(2)))} ${t('unitKwh')}`);
  }
  if ($('metric-power-note')) text('metric-power-note', notes.join(' · '));
}

window.updateOverviewPowerMeter = function updateOverviewPowerMeter(pm) {
  latestPowerMeter = pm && typeof pm === 'object' ? pm : null;
  renderOverviewPowerCard(lastSummaryReadings, lastHashrateKsol);
  if ($('energy-overview') && $('metric-power-card') && !$('metric-power-card').hidden) {
    $('energy-overview').hidden = true;
  }
};

function renderSummary({ widgets: contributions, observedAt }, unavailable = false) {
  const metrics = contributions.flatMap(widget => widget.metrics);
  const readings = uniqueReadings(metrics.filter(metric =>
    overviewMetrics.has(metric.id) || overviewCountMetrics.has(metric.id)
    || deviceTextMetrics.has(metric.id) || extraOverviewMetrics.has(metric.id)));
  const used = new Set();
  for (const [id, target] of overviewMetrics) {
    const metric = readings.get(id);
    if (metric) used.add(metric);
    const available = hasReading(metric);
    let shown = available ? displayValue(metric.value) : '—';
    let unit = available ? (metric.unit ?? '') : '';
    if (available && id === 'hashrate') {
      const formatted = formatHashrateDisplay(metric.value, unit);
      shown = formatted.text;
      unit = formatted.unit;
    } else if (available && id === 'uptime') {
      const formatted = formatUptimeDisplay(metric.value, unit);
      shown = formatted.text;
      unit = formatted.unit;
    }
    text(target, shown);
    text(`${target}-unit`, unit);
    $(`${target}-unit`).hidden = !unit;
    const emptyNote = $(`${target}-empty`);
    if (emptyNote) emptyNote.hidden = available;
  }

  // Consume PLL frequency into Hashrate subtitle so it does not spill into stray boxes.
  const freqMetric = readings.get('frequency') || readings.get('pll-frequency') || readings.get('chip-frequency');
  if (freqMetric) {
    used.add(freqMetric);
    const freqText = hasReading(freqMetric)
      ? [displayValue(freqMetric.value), freqMetric.unit || 'MHz'].filter(Boolean).join(' ')
      : '';
    if ($('rate-method')) text('rate-method', freqText);
  } else if ($('rate-method')) {
    text('rate-method', '');
  }

  // Consume pool difficulty & latency + shares into Pool cards so they do not spill into stray boxes.
  const diffMetric = readings.get('pool-difficulty');
  if (diffMetric) used.add(diffMetric);
  const latMsMetric = readings.get('pool-latency-ms');
  const latLegacyMetric = readings.get('pool-latency');
  if (latMsMetric) used.add(latMsMetric);
  if (latLegacyMetric) used.add(latLegacyMetric);
  const latMetric = hasReading(latMsMetric) ? latMsMetric : latLegacyMetric;
  const accMetric = readings.get('accepted-shares');
  const rejMetric = readings.get('rejected-shares');
  const latNum = hasReading(latMetric) ? Number(latMetric.value) : NaN;
  const latDisplay = hasReading(latMetric)
    ? [displayValue(Number.isFinite(latNum) ? Math.round(latNum) : latMetric.value), latMetric.unit || 'ms'].filter(Boolean).join(' ')
    : null;
  lastPoolStats = {
    accepted: hasReading(accMetric) ? accMetric.value : null,
    rejected: hasReading(rejMetric) ? rejMetric.value : null,
    latency: latDisplay,
    difficulty: hasReading(diffMetric) ? displayValue(diffMetric.value) : null
  };
  const overviewDiff = $('overview-pool-diff');
  if (overviewDiff) {
    overviewDiff.hidden = !lastPoolStats.difficulty;
    if (lastPoolStats.difficulty) overviewDiff.textContent = `Diff ${lastPoolStats.difficulty}`;
  }
  if ($('pools-stat-accepted')) text('pools-stat-accepted', lastPoolStats.accepted != null ? displayValue(lastPoolStats.accepted) : '—');
  if ($('pools-stat-rejected')) text('pools-stat-rejected', lastPoolStats.rejected != null ? displayValue(lastPoolStats.rejected) : '—');
  if ($('pools-stat-latency')) text('pools-stat-latency', lastPoolStats.latency || '—');

  const powerWidget = contributions.find(w => w?.id === 'power-meter' || w?.metrics?.some(m => m?.id === 'power'));
  lastPowerWidgetSource = powerWidget?.source?.name || '';
  for (const extraPowerId of ['power-voltage', 'power-current', 'power-source']) {
    const m = readings.get(extraPowerId);
    if (m) used.add(m);
  }
  const rateMetric = readings.get('hashrate');
  let hashrateKsol = null;
  if (hasReading(rateMetric) && Number(rateMetric.value) > 0) {
    const rUnit = String(rateMetric.unit ?? '').trim().toLowerCase();
    hashrateKsol = rUnit.startsWith('ksol') ? Number(rateMetric.value) : Number(rateMetric.value) / 1000;
  }
  lastSummaryReadings = new Map(readings);
  lastHashrateKsol = hashrateKsol;
  renderOverviewPowerCard(readings, hashrateKsol);

  const topPowerShown = Boolean($('metric-power-card') && !$('metric-power-card').hidden);
  $('energy-overview').hidden = topPowerShown
    || !(readings.get('power') || readings.get('energy-today') || readings.get('power-efficiency'));
  const effWrap = $('energy-eff-wrap');
  if (effWrap) effWrap.hidden = !hasReading(readings.get('power-efficiency'));
  const hasChipTemperature = hasReading(readings.get('max-chip-temperature'));
  text('temperature-caption', hasChipTemperature ? t('temperatureCurrentMax') : '');
  $('temperature-divider').hidden = !hasChipTemperature;
  renderSummaryBoardCounts(
    overviewCount(readings.get('hashboard-count'), used),
    overviewCount(readings.get('chip-count'), used)
  );
  overviewHistory.update(contributions, readings, observedAt, unavailable);
  const pools = renderPools(contributions, used, unavailable);
  const profiles = renderOperatingProfiles(contributions, used, unavailable);
  if (!unavailable) {
    installedViews.profiles = profiles;
    installedViews.pools = pools;
  }
  renderOperatingNavigation();
  deviceReadings = new Map(readings);
  for (const id of deviceTextMetrics) {
    const value = unitlessText(readings.get(id), used);
    deviceReadings.set(id, value === undefined ? null : { id, value });
  }
  const modelMetrics = metrics.filter(metric =>
    metric.id === 'device-model' && typeof metric.value === 'string' && metric.value.trim() && !metric.unit?.trim());
  for (const metric of modelMetrics) used.add(metric);
  const preferredModel = modelMetrics.find(metric => !/\bfamily\b/i.test(metric.value)) || modelMetrics[0];
  if (preferredModel) {
    deviceReadings.set('device-model', { id: 'device-model', value: preferredModel.value.trim() });
  }
  renderDeviceViews();
  renderSummarySources(contributions, unavailable);
  if (main.dataset.view === 'cooling' && typeof renderCoolingCard === 'function') renderCoolingCard();

  const widgets = $('summary-widgets');
  widgets.replaceChildren();
  $('summary-empty-note').hidden = contributions.length > 0;
  for (const widget of contributions) {
    const group = element('section');
    group.dataset.widget = widget.id;
    const heading = element('div', 'section-title');
    const kind = t(widget.source.kind === 'plugin' ? 'sourcePlugin' : 'sourceSolution');
    heading.append(element('h2', '', widget.title), element('span', 'tag source-name', `${kind} · ${widget.source.name}`));
    const metrics = element('div', 'metrics overview-secondary');
    for (const metric of widget.metrics) {
      if (used.has(metric) || metric.id === 'observed-at') continue;
      const card = element('article', 'metric');
      if (metric.id) card.dataset.metric = metric.id;
      const value = element('div', 'metric-value');
      const available = hasReading(metric);
      value.append(element('span', '', available ? displayValue(metric.value) : '—'));
      if (available && metric.unit) value.append(element('small', '', metric.unit));
      card.append(element('div', 'metric-label', metric.label), value);
      metrics.append(card);
    }
    group.append(heading);
    if (metrics.children.length) group.append(metrics);
    else if (widget.metrics.length === 0) group.append(element('p', 'board-connect-note', t('noReadings')));
    else continue;
    widgets.append(group);
  }
}

function renderConnection() {
  const name = main.dataset.view;
  const view = views[name];
  const feed = view.api ? view : views.summary;
  const state = feed.state && Object.hasOwn(installedViews, name)
    ? (installedViews[name] ? 'ready' : 'empty') : feed.state;
  const status = feed.error ? 'error' : state || 'loading';
  main.dataset.state = status;
  view.section.setAttribute('aria-busy', String(status === 'loading'));
  const badge = $('device-status');
  const opState = (typeof demoOperatingSnapshot !== 'undefined' && demoOperatingSnapshot?.state)
    || (typeof lastTelemetryState !== 'undefined' ? lastTelemetryState : '');
  let statusLabel = statusLabels[status];
  let isWarning = status === 'empty';
  if (status === 'ready') {
    if (opState === 'mining') {
      statusLabel = t('profileMining');
    } else if (opState === 'cooling') {
      statusLabel = t('profileCooling');
      isWarning = true;
    } else if (opState === 'stopped' || opState === 'finished' || opState === 'idle') {
      statusLabel = t('statusStopped');
      isWarning = true;
    }
  }
  badge.classList.toggle('offline', status === 'error');
  badge.classList.toggle('warning', isWarning);
  const statusText = badge.querySelector('span');
  if (statusText.textContent !== statusLabel) statusText.textContent = statusLabel;

  const boardError = name === 'summary' && views.hashboards.error;
  const message = feed.error || (boardError ? t('hashboardsError', { message: boardError }) : '');
  $('connection-notice').classList.toggle('hidden', !message);
  if ($('connection-message').textContent !== message) text('connection-message', message);
  $('refresh').disabled = Boolean(feed.pending || (boardError && views.hashboards.pending));
}

async function load(name) {
  const view = views[name];
  if (view.pending) return;
  view.pending = true;
  renderConnection();

  const url = new URL(view.api, location.origin);
  if (scenario) url.searchParams.set('scenario', scenario);
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(url, {
      cache: 'no-store',
      signal: controller.signal,
      headers: { Accept: 'application/json' }
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      const { code, message } = data?.error ?? {};
      const key = serviceErrorKeys.get(code);
      if (key) throw new Error(t(key));
      throw new Error(typeof message === 'string' && message.trim() ? message : t('errorUnavailable'));
    }
    const data = await response.json();
    if (!Array.isArray(data?.[view.list])) throw new Error(t('errorInvalidFormat'));

    view.render(data);
    if (name === 'hashboards') renderDeviceViews();
    view.state = data[view.list].length ? 'ready' : 'empty';
    view.error = '';
  } catch (error) {
    const message = {
      AbortError: t('errorTimeout'),
      TypeError: t('errorNetwork'),
      SyntaxError: t('errorInvalidFormat')
    };
    view.error = message[error.name] || error.message;
    view.render({ [view.list]: [] }, true);
    if (name === 'hashboards') renderDeviceViews();
    if (name === 'summary') {
      $('summary-empty-note').hidden = true;
    }
  } finally {
    window.clearTimeout(timeout);
    view.pending = false;
    renderConnection();
  }
}

let telemetryHistoryLoading = false;
let telemetryHistorySeq = 0;

async function loadTelemetryHistory(force = false) {
  if (typeof overviewHistory?.ingestTelemetryHistory !== 'function') return;
  if (telemetryHistoryLoading && !force) return;
  telemetryHistoryLoading = true;
  const seq = ++telemetryHistorySeq;
  const win = typeof overviewHistory?.getWindow === 'function' ? overviewHistory.getWindow() : '1h';
  try {
    const response = await fetch(`/api/v1/telemetry/history?window=${encodeURIComponent(win)}`, {
      cache: 'no-store',
      credentials: 'same-origin',
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
      headers: { Accept: 'application/json' }
    });
    if (seq !== telemetryHistorySeq) return;
    if (response.status === 503) {
      const err = await response.json().catch(() => null);
      if (err?.error === 'module_unavailable' || err?.error?.code === 'module_unavailable') {
        overviewHistory.setTelemetryModuleUnavailable(true);
      }
      return;
    }
    if (!response.ok) return;
    const data = await response.json().catch(() => null);
    if (seq !== telemetryHistorySeq) return;
    overviewHistory.setTelemetryModuleUnavailable(false);
    if (data) overviewHistory.ingestTelemetryHistory(data, win);
  } catch {
    // Keep live summary points if history endpoint is temporarily unreachable.
  } finally {
    if (seq === telemetryHistorySeq) telemetryHistoryLoading = false;
  }
}
window.loadTelemetryHistory = loadTelemetryHistory;

function refresh() {
  if (document.hidden) return;
  load('summary');
  load('hashboards');
  if (main.dataset.view === 'summary') {
    void loadTelemetryHistory();
  }
  if (main.dataset.view === 'profiles' || main.dataset.view === 'schedule' || main.dataset.view === 'summary' || main.dataset.demoOperating
      || (!operatingAvailable && !operatingAuthRequired)) {
    void loadOperating();
  }
  if ((main.dataset.view === 'profiles' || main.dataset.view === 'schedule') && !main.dataset.demoOperating && typeof loadOperatingSettings === 'function') {
    void loadOperatingSettings();
  }
  if (main.dataset.view === 'pools' || main.dataset.view === 'schedule' || main.dataset.view === 'summary'
      || (!poolConfigAvailable && !poolConfigAuthRequired)) {
    void loadPoolConfig();
  }
  if (main.dataset.view === 'scanner' && typeof loadScannerStatus === 'function') {
    void loadScannerStatus().then(() => {
      if (scannerAvailable && typeof loadScannerReports === 'function') void loadScannerReports();
    });
  }
  if (main.dataset.view === 'stabilization' && typeof loadStabilization === 'function') {
    void loadStabilization();
  }
  if (main.dataset.view === 'hardware' && typeof loadCooling === 'function') {
    void loadCooling();
  }
  if (main.dataset.view === 'debug' && typeof loadDebugPage === 'function') {
    void loadDebugPage();
  }
  if (main.dataset.view === 'users' && typeof loadUsers === 'function') {
    void loadUsers();
  }
  if (main.dataset.view === 'system' && typeof loadSshService === 'function') {
    void loadSshService();
  }
  if (main.dataset.view === 'components' && typeof loadCatalogSolutions === 'function') {
    void loadCatalogSolutions();
  }
  if (main.dataset.view === 'components' && typeof loadDevfee === 'function') {
    void loadDevfee();
  }
  if ((main.dataset.view === 'system' || main.dataset.view === 'components') && typeof loadSshService === 'function') {
    void loadSshService();
  }
  if ((main.dataset.view === 'hardware' || main.dataset.view === 'cooling' || main.dataset.view === 'hashboards') && typeof loadCooling === 'function') {
    void loadCooling();
  }
  if (main.dataset.view === 'components' || main.dataset.view === 'system' || main.dataset.view === 'users'
      || main.dataset.view === 'hardware' || main.dataset.view === 'cooling' || main.dataset.view === 'hashboards'
      || main.dataset.view === 'stabilization' || main.dataset.view === 'debug' || main.dataset.view === 'schedule'
      || main.dataset.view === 'summary' || authState === 'unknown') {
    void loadAuthStatus();
  }
  if (main.dataset.view === 'components') void loadBoardSupport();
}

function viewFromLocation() {
  const hash = location.hash.slice(1);
  if (Object.hasOwn(viewNames, hash)) return viewNames[hash];
  return Object.values(viewNames).find(view => location.pathname === `/overview/${view}`) ?? 'summary';
}

function restoreView() {
  const name = viewFromLocation();
  if (name === restoredView) {
    if (name === 'components') renderUnaTabs();
    return;
  }
  restoredView = name;
  const activeView = views[name];
  main.dataset.view = name;
  headerDevice.open = false;
  for (const view of Object.values(views)) view.section.classList.toggle('active', view === activeView);
  for (const link of document.querySelectorAll('a[data-view], a[data-shortcut], a[data-nav-route], a[data-subtab]')) {
    if (link.dataset.unaTab) continue;
    const tab = link.dataset.view !== undefined;
    const targetKey = link.dataset.view ?? link.dataset.subtab ?? link.dataset.goto;
    const active = viewNames[targetKey] === name;
    link.classList.toggle('active', active);
    if (tab) {
      link.setAttribute('aria-selected', String(active));
      link.tabIndex = active ? 0 : -1;
    } else if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  if (name === 'components') renderUnaTabs();
  else {
    for (const link of document.querySelectorAll('a[data-una-tab]')) {
      if (!link.dataset.unaTab) continue;
      link.classList.remove('active');
      link.removeAttribute('aria-current');
    }
  }
  const group = { summary: 'overview', hashboards: 'overview', pools: 'profiles', schedule: 'profiles', cooling: 'hardware', scanner: 'hardware', stabilization: 'hardware', debug: 'hardware', users: 'system' }[name] ?? name;
  $('overview-tabs').hidden = group !== 'overview';
  if ($('profiles-tabs')) $('profiles-tabs').hidden = group !== 'profiles';
  if ($('hardware-tabs')) $('hardware-tabs').hidden = group !== 'hardware';
  if ($('system-tabs')) $('system-tabs').hidden = group !== 'system';
  for (const [groupName, navigation] of Object.entries(navigationGroups)) {
    navigation.toggle.classList.toggle('active', groupName === group);
  }
  if (group !== 'overview') showNavigation(navigationGroups[group], true);
  if (name !== 'scanner' && typeof scheduleScannerFastPoll === 'function') scheduleScannerFastPoll(false);
  mobileToggle.classList.toggle('active', group === 'components');
  for (const btn of document.querySelectorAll('[data-mobile-group]')) {
    if (!btn.dataset?.mobileGroup) continue;
    btn.classList.toggle('active', btn.dataset.mobileGroup === group);
  }
  renderOperatingNavigation();
  text('page-title', activeView.title);
  text('page-description', activeView.description);
  if (name === 'summary') overviewHistory.render();
  if (name === 'pools' && typeof window.maybeAutoProbePools === 'function') window.maybeAutoProbePools();
  renderUpdatePopup();
  renderConnection();
  refresh();
}

function renderOperatingNavigation() {
  const profiles = Boolean(main.dataset.demoOperating) || operatingAvailable || operatingAuthRequired || installedViews.profiles || main.dataset.view === 'profiles' || main.dataset.view === 'schedule';
  const pools = poolConfigAvailable || poolConfigAuthRequired || installedViews.pools || main.dataset.view === 'pools';
  $('operating-navigation').hidden = !profiles && !pools;
  $('profiles-nav-link').hidden = !profiles;
  $('profiles-shortcut').hidden = !profiles && !pools;
  if ($('profiles-mobile-link')) $('profiles-mobile-link').hidden = !profiles;
  $('pools-nav-link').hidden = !pools;
  $('pools-shortcut').hidden = !pools;
  if ($('schedule-nav-link')) $('schedule-nav-link').hidden = !profiles;
  if ($('schedule-shortcut')) $('schedule-shortcut').hidden = !profiles;
  if ($('tab-profiles')) $('tab-profiles').hidden = !profiles;
  if ($('tab-freq-presets')) $('tab-freq-presets').hidden = !profiles;
  if ($('tab-pools')) $('tab-pools').hidden = !pools;
  if ($('tab-schedule')) $('tab-schedule').hidden = !profiles;
  if (typeof renderProfilesPanelTabs === 'function') renderProfilesPanelTabs();
}

function showNavigation({ toggle, links }, open) {
  links.hidden = !open;
  toggle.setAttribute('aria-expanded', String(open));
}

for (const navigation of Object.values(navigationGroups)) {
  navigation.toggle.addEventListener('click', () => showNavigation(navigation, navigation.links.hidden));
}
$('section-navigation').addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  const groups = Object.values(navigationGroups).filter(navigation => !navigation.links.hidden);
  const group = groups.find(({ toggle, links }) => toggle === event.target || links.contains(event.target)) ?? groups[0];
  if (!group) return;
  event.preventDefault();
  showNavigation(group, false);
  group.toggle.focus({ preventScroll: true });
});

const mobileNav = { toggle: mobileToggle, links: mobileMenu };
const mobileGroupTitles = {
  overview: 'overview',
  profiles: 'profiles',
  components: 'unaNavigation',
  hardware: 'hardware',
  system: 'system'
};
let activeMobileGroup = null;
let activeMobileTrigger = mobileToggle;

function closeMobileMenu(restoreFocus = false) {
  const trigger = activeMobileTrigger;
  activeMobileGroup = null;
  mobileMenu.hidden = true;
  mobileToggle.setAttribute('aria-expanded', 'false');
  for (const btn of document.querySelectorAll('[data-mobile-group]')) {
    if (!btn.dataset?.mobileGroup) continue;
    btn.setAttribute('aria-expanded', 'false');
  }
  if (restoreFocus && trigger?.focus) trigger.focus({ preventScroll: true });
}

function openMobileGroupMenu(groupName, trigger) {
  if (!groupName || (activeMobileGroup === groupName && !mobileMenu.hidden)) {
    closeMobileMenu(false);
    return;
  }
  activeMobileGroup = groupName;
  activeMobileTrigger = trigger || mobileToggle;
  const titleKey = mobileGroupTitles[groupName];
  if ($('una-menu-title') && titleKey) text('una-menu-title', t(titleKey));
  for (const section of document.querySelectorAll('[data-mobile-menu-group]')) {
    if (!section.dataset?.mobileMenuGroup) continue;
    section.hidden = section.dataset.mobileMenuGroup !== groupName;
  }
  for (const btn of document.querySelectorAll('[data-mobile-group]')) {
    if (!btn.dataset?.mobileGroup) continue;
    btn.setAttribute('aria-expanded', String(btn.dataset.mobileGroup === groupName));
  }
  mobileMenu.hidden = false;
  mobileMenu.dataset.activeGroup = groupName;
  const activeSection = $(`mobile-menu-${groupName}`);
  const firstLink = activeSection?.querySelector?.('a:not([hidden])') || mobileMenu.querySelector('a');
  firstLink?.focus?.({ preventScroll: true });
}

for (const btn of document.querySelectorAll('[data-mobile-group]')) {
  if (!btn.dataset?.mobileGroup) continue;
  btn.addEventListener('click', event => {
    event.stopPropagation?.();
    openMobileGroupMenu(btn.dataset.mobileGroup, btn);
  });
}
if (!mobileToggle.dataset?.mobileGroup) {
  mobileToggle.addEventListener('click', event => {
    event.stopPropagation?.();
    openMobileGroupMenu('components', mobileToggle);
  });
}
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || mobileMenu.hidden) return;
  event.preventDefault();
  closeMobileMenu(true);
});
document.addEventListener('click', event => {
  if (!headerDevice.contains(event.target)) headerDevice.open = false;
  if (!mobileMenu.hidden && !mobileToggle.contains(event.target) && !mobileMenu.contains(event.target)) {
    closeMobileMenu(false);
  }
  const link = event.target.closest('a[data-view], a[data-goto]');
  if (!link || event.defaultPrevented || event.button !== 0
      || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  const focused = document.activeElement;
  closeMobileMenu(false);
  if (link.dataset?.profilesPanel && typeof setProfilesPanel === 'function') {
    setProfilesPanel(link.dataset.profilesPanel);
  }
  if (link.dataset?.stabProfile && typeof window.openStabilizationForProfile === 'function') {
    window.openStabilizationForProfile(link.dataset.stabProfile);
  }
  if (link.href !== location.href) history.pushState(null, '', link.href);
  restoreView();
  if (focused?.closest('[hidden], .view:not(.active)')) $('page-title').focus({ preventScroll: true });
  if (mobileNavigation.matches) window.scrollTo(0, 0);
});
document.querySelector('[role="tablist"]').addEventListener('keydown', event => {
  if (event.key === ' ') {
    event.preventDefault();
    event.target.click();
  } else if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
    event.preventDefault();
    const overview = event.key === 'Home' || (event.key !== 'End' && event.target.id === 'tab-boards');
    const tab = $(overview ? 'tab-overview' : 'tab-boards');
    tab.focus();
    tab.click();
  }
});
headerDevice.addEventListener('keydown', event => {
  if (event.key === 'Escape' && headerDevice.open) {
    headerDevice.open = false;
    headerDevice.querySelector('summary').focus();
  }
});

$('locale-select').addEventListener('change', event => {
  const url = new URL(location.href);
  url.searchParams.set('lang', event.target.value);
  location.assign(url.href);
});
const authApiPath = '/api/v1/auth';
const systemRebootPath = '/api/v1/system/reboot';
let authState = 'unknown';
let authStatus;
let authLoading = false;
let authSaving = false;
let authPasswordUpdated = false;
let systemRebooting = false;
let systemRebootPoll = null;

function renderAuth() {
  const card = $('auth-card');
  const signInBox = $('auth-signin-box');
  const accountBox = $('auth-account-box');
  const badge = $('auth-initial-badge');
  const warning = $('auth-default-warning');
  const form = $('auth-password-form');
  const saveButton = $('auth-password-save');
  const catalogNotice = $('catalog-password-notice');
  const headerSignIn = $('header-sign-in');
  const headerUserPill = $('header-user-pill');
  const rebootCard = $('system-reboot-card');
  const rebootBtn = $('system-reboot-button');
  const isDefault = authState === 'authenticated'
    && (authStatus?.initialPassword === true || authStatus?.initial_password === true);
  const isAdmin = authState === 'authenticated' && authStatus?.role === 'admin';
  if (card) card.hidden = authState === 'unknown' || authState === 'unavailable';
  if (signInBox) signInBox.hidden = authState !== 'unauthenticated';
  if (accountBox) accountBox.hidden = authState !== 'authenticated';
  if (badge) badge.hidden = !isDefault;
  if (warning) warning.hidden = !isDefault;
  if (catalogNotice) catalogNotice.hidden = !isDefault;
  if (headerSignIn) headerSignIn.hidden = authState !== 'unauthenticated';
  if (headerUserPill) {
    headerUserPill.hidden = authState !== 'authenticated' || !authStatus?.username;
    if (authStatus?.username) {
      text('header-user-name', authStatus.username);
      headerUserPill.title = t('headerSignedInTitle', { username: authStatus.username });
    }
  }
  if (rebootCard) rebootCard.hidden = !isAdmin;
  if (rebootBtn) rebootBtn.disabled = systemRebooting;
  if (authState === 'authenticated' && authStatus) {
    text('auth-username', `${authStatus.username} (${authStatus.role})`);
    if (form) form.hidden = authStatus.role !== 'admin';
  }
  if (saveButton) saveButton.disabled = authSaving;
  if (typeof renderInitialPasswordBanner === 'function') renderInitialPasswordBanner();
  if (typeof renderOverviewQuickControls === 'function') renderOverviewQuickControls();
  if (typeof renderHeaderAlerts === 'function') renderHeaderAlerts();
  if (typeof renderBoardFansAndCooling === 'function') renderBoardFansAndCooling();
  renderUpdatePopup();
  renderDeviceViews();
}

function collectActiveAlerts() {
  const list = [];
  const seen = new Set();
  const pushAlert = item => {
    const key = `${item.id || ''}:${item.message || ''}`;
    if (seen.has(key) || !item.message) return;
    seen.add(key);
    list.push(item);
  };
  if (authState === 'authenticated' && (authStatus?.initial_password === true || authStatus?.initialPassword === true)) {
    pushAlert({
      id: 'initial-password',
      severity: 'warning',
      title: t('alertsDefaultPasswordTitle'),
      message: t('alertsDefaultPasswordBody'),
      action: 'password'
    });
  }
  if (authStatus?.last_error && typeof authStatus.last_error === 'string' && authStatus.last_error.trim()) {
    const localizedErr = localizeWarningReason(
      authStatus?.last_error_code ? [{ code: authStatus.last_error_code, params: authStatus.last_error_params }] : null,
      authStatus.last_error.trim()
    );
    if (localizedErr) {
      pushAlert({
        id: 'last-error',
        severity: 'danger',
        title: t('overviewErrorTitle'),
        message: localizedErr,
        href: '/overview/hardware',
        goto: 'hardware'
      });
    }
  }
  if (Array.isArray(authStatus?.alerts)) {
    for (const alert of authStatus.alerts) {
      const rawMsg = typeof alert === 'string' ? alert : (alert?.message || alert?.detail || alert?.title || '');
      const codes = typeof alert === 'object' && alert !== null
        ? (alert.warning_codes ?? (alert.code ? [alert] : null)) : null;
      const localizedMsg = localizeWarningReason(codes, rawMsg);
      if (!localizedMsg) continue;
      const rawTitle = typeof alert === 'object' && alert !== null ? alert.title : '';
      const localizedTitle = rawTitle ? localizeWarningReason(null, rawTitle) : t('alertsHardwareTitle');
      pushAlert({
        id: alert?.id || localizedMsg,
        severity: alert?.severity === 'error' || alert?.severity === 'critical' ? 'danger' : 'warning',
        title: localizedTitle || t('alertsHardwareTitle'),
        message: localizedMsg,
        href: '/overview/hashboards',
        goto: 'boards'
      });
    }
  }
  if (typeof getChipAnomalyAlerts === 'function') {
    for (const anomaly of getChipAnomalyAlerts()) {
      pushAlert(anomaly);
    }
  }
  if (typeof getDebugAlerts === 'function') {
    for (const dbgAlert of getDebugAlerts()) {
      pushAlert(dbgAlert);
    }
  }
  return list;
}

function renderHeaderAlerts() {
  const badge = $('header-alerts-badge');
  const listEl = $('header-alerts-list');
  const emptyEl = $('header-alerts-empty');
  if (!badge || !listEl) return;
  const alerts = collectActiveAlerts();
  badge.hidden = alerts.length === 0;
  badge.textContent = alerts.length > 99 ? '99+' : String(alerts.length);
  if (emptyEl) emptyEl.hidden = alerts.length > 0;
  listEl.replaceChildren();
  for (const alert of alerts) {
    const li = element('li', `alert-item alert-${alert.severity || 'warning'}`);
    const body = element('div', 'alert-item-body');
    if (alert.title) body.append(element('strong', '', alert.title));
    body.append(element('p', '', alert.message));
    li.append(body);
    if (alert.action === 'password') {
      const btn = element('button', 'secondary-button btn-sm', t('initialPasswordSetNow'));
      btn.type = 'button';
      btn.addEventListener('click', () => {
        const pop = $('header-alerts-popover');
        if (pop) pop.hidden = true;
        $('header-alerts-btn')?.setAttribute('aria-expanded', 'false');
        $('initial-password-open-btn')?.click();
      });
      li.append(btn);
    } else if (alert.goto) {
      const link = element('a', 'text-button btn-sm', t('alertsInspect'));
      link.href = alert.href || '/overview/hashboards';
      link.dataset.goto = alert.goto;
      link.addEventListener('click', () => {
        const pop = $('header-alerts-popover');
        if (pop) pop.hidden = true;
        $('header-alerts-btn')?.setAttribute('aria-expanded', 'false');
      });
      li.append(link);
    }
    listEl.append(li);
  }
}

function refreshAfterSignIn() {
  if (typeof loadOperating === 'function') void loadOperating(false);
  if (typeof loadOperatingSettings === 'function') void loadOperatingSettings(false);
  if (typeof loadPoolConfig === 'function') void loadPoolConfig(false);
  if (typeof loadScannerStatus === 'function') {
    void loadScannerStatus(false).then(() => {
      if (typeof loadScannerReports === 'function' && scannerAvailable) void loadScannerReports();
    });
  }
  if (typeof loadUsers === 'function' && main.dataset.view === 'users') void loadUsers(false);
  if (typeof loadCatalogSolutions === 'function') void loadCatalogSolutions(false);
  if (typeof loadDevfee === 'function') void loadDevfee(false);
  if (typeof loadSshService === 'function') void loadSshService(false);
  if (typeof loadCooling === 'function') void loadCooling(false);
  if (typeof loadStabilization === 'function' && main.dataset.view === 'stabilization') void loadStabilization(false);
  if (typeof loadDebugPage === 'function' && main.dataset.view === 'debug') void loadDebugPage(false);
  void loadTelemetryHistory();
  void loadBoardSupport(false);
}

async function triggerSignIn(messageTargetId = 'auth-signin-message') {
  if (messageTargetId && $(messageTargetId)) text(messageTargetId, '');
  await loadAuthStatus(true, messageTargetId);
}

async function loadAuthStatus(authenticate = false, messageTargetId = 'auth-signin-message') {
  if (authLoading || authSaving) return;
  authLoading = true;
  try {
    const suffix = authenticate ? '/status?authenticate=1' : '/status';
    const response = await fetch(authApiPath + suffix, {
      cache: 'no-store',
      credentials: 'same-origin',
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
      headers: { Accept: 'application/json' }
    });
    if (response.status === 401) {
      authState = 'unauthenticated';
      authStatus = undefined;
      if (authenticate && messageTargetId && $(messageTargetId)) {
        text(messageTargetId, t('updateSignInFailed'));
      }
      return;
    }
    if (response.status === 404 || response.status === 503 || !response.ok) {
      if (!authPasswordUpdated) authState = 'unavailable';
      return;
    }
    const data = await response.json();
    if (!data || data.authenticated !== true || typeof data.username !== 'string') return;
    const wasUnauth = authState !== 'authenticated';
    authState = 'authenticated';
    authStatus = data;
    authPasswordUpdated = false;
    syncHeaderDeviceIdentity();
    for (const id of ['auth-signin-message', 'op-auth-message', 'pools-auth-message', 'scanner-auth-message', 'stab-auth-message', 'users-auth-message', 'debug-auth-message']) {
      if ($(id)) text(id, '');
    }
    if (authenticate || wasUnauth) {
      refreshAfterSignIn();
    }
  } catch {
    if (!authPasswordUpdated) authState = 'unavailable';
  } finally {
    authLoading = false;
    renderAuth();
  }
}

async function triggerSystemReboot() {
  if (systemRebooting || authState !== 'authenticated') return;
  if (!window.confirm(t('systemRebootConfirm'))) return;
  systemRebooting = true;
  renderAuth();
  text('system-reboot-message', t('systemRebooting'));
  try {
    const response = await fetch(systemRebootPath, {
      method: 'POST',
      cache: 'no-store',
      credentials: 'same-origin',
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json'
      },
      body: '{}'
    });
    if (!response.ok) {
      systemRebooting = false;
      text('system-reboot-message', response.status === 401 || response.status === 403
        ? t('updateSignInFailed') : t('systemRebootFailed'));
      renderAuth();
      return;
    }
    text('system-reboot-message', t('systemRebooting'));
    if (systemRebootPoll) window.clearInterval(systemRebootPoll);
    const startedAt = Date.now();
    let sawOffline = false;
    systemRebootPoll = window.setInterval(async () => {
      const elapsed = Date.now() - startedAt;
      if (elapsed > 180000) {
        window.clearInterval(systemRebootPoll);
        systemRebootPoll = null;
        systemRebooting = false;
        renderAuth();
        return;
      }
      if (elapsed < 5000) return;
      try {
        const probe = await fetch(main.dataset.summaryApi, {
          cache: 'no-store',
          signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(4000) : undefined
        });
        if (probe.ok && (sawOffline || elapsed >= 25000)) {
          window.clearInterval(systemRebootPoll);
          systemRebootPoll = null;
          systemRebooting = false;
          text('system-reboot-message', t('systemRebootBackOnline'));
          renderAuth();
          void loadAuthStatus(false);
          refresh();
        }
      } catch {
        sawOffline = true;
      }
    }, 3000);
  } catch {
    systemRebooting = false;
    text('system-reboot-message', t('systemRebootFailed'));
    renderAuth();
  }
}

async function savePassword(event) {
  event.preventDefault();
  if (authSaving || authState !== 'authenticated') return;
  const password = $('auth-new-password')?.value ?? '';
  const confirm = $('auth-confirm-password')?.value ?? '';
  if (password.trim().length === 0 || password.length < 8 || password.length > 128) {
    text('auth-password-message', t('authPasswordTooShort'));
    return;
  }
  if (password === 'admin') {
    text('auth-password-message', t('authPasswordDefaultRejected'));
    return;
  }
  if (password !== confirm) {
    text('auth-password-message', t('authPasswordMismatch'));
    return;
  }
  authSaving = true;
  renderAuth();
  text('auth-password-message', '');
  try {
    const response = await fetch(authApiPath + '/password', {
      method: 'POST',
      cache: 'no-store',
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ password })
    });
    if (response.status === 400) {
      text('auth-password-message', t('authPasswordTooShort'));
      return;
    }
    if (response.status === 401 || response.status === 403) {
      text('auth-password-message', t('updateSignInFailed'));
      return;
    }
    if (!response.ok) {
      text('auth-password-message', t('errorUnavailable'));
      return;
    }
    if ($('auth-new-password')) $('auth-new-password').value = '';
    if ($('auth-confirm-password')) $('auth-confirm-password').value = '';
    authPasswordUpdated = true;
    if (authStatus) authStatus = { ...authStatus, initialPassword: false, initial_password: false };
    text('auth-password-message', t('authPasswordUpdated'));
    renderAuth();
  } catch {
    text('auth-password-message', t('errorUnavailable'));
  } finally {
    authSaving = false;
    renderAuth();
  }
}

function bindAuth() {
  const signIn = $('auth-sign-in-button');
  if (signIn) {
    signIn.addEventListener('click', () => {
      void triggerSignIn('auth-signin-message');
    });
  }
  const headerSignIn = $('header-sign-in');
  if (headerSignIn) {
    headerSignIn.addEventListener('click', () => {
      void triggerSignIn();
    });
  }
  const overviewSignIn = $('overview-sign-in');
  if (overviewSignIn) {
    overviewSignIn.addEventListener('click', () => {
      void triggerSignIn('overview-quick-message');
    });
  }
  const form = $('auth-password-form');
  if (form) form.addEventListener('submit', event => void savePassword(event));
  const rebootBtn = $('system-reboot-button');
  if (rebootBtn) rebootBtn.addEventListener('click', () => void triggerSystemReboot());
  const changePwLink = $('catalog-change-password-link');
  if (changePwLink) {
    changePwLink.addEventListener('click', () => {
      window.setTimeout(() => {
        const input = $('auth-new-password');
        if (input && !input.closest('[hidden]')) input.focus();
      }, 60);
    });
  }
  const alertsBtn = $('header-alerts-btn');
  const alertsPopover = $('header-alerts-popover');
  if (alertsBtn && alertsPopover) {
    alertsBtn.addEventListener('click', event => {
      event.stopPropagation();
      const open = alertsPopover.hidden;
      alertsPopover.hidden = !open;
      alertsBtn.setAttribute('aria-expanded', String(open));
      if (open) renderHeaderAlerts();
    });
    document.addEventListener('click', event => {
      if (!alertsPopover.hidden && !alertsPopover.contains(event.target) && !alertsBtn.contains(event.target)) {
        alertsPopover.hidden = true;
        alertsBtn.setAttribute('aria-expanded', 'false');
      }
    });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && !alertsPopover.hidden) {
        alertsPopover.hidden = true;
        alertsBtn.setAttribute('aria-expanded', 'false');
      }
    });
  }
  for (const btn of document.querySelectorAll('[data-una-tab-switch]')) {
    if (!btn.dataset?.unaTabSwitch) continue;
    btn.addEventListener('click', () => switchUnaTab(btn.dataset.unaTabSwitch));
  }
  const heroCheckBtn = $('una-hero-check-updates');
  if (heroCheckBtn) {
    heroCheckBtn.addEventListener('click', () => {
      switchUnaTab('updates');
      void loadBoardSupport(false, true);
    });
  }
  for (const ch of ['stable', 'rc']) {
    const btn = $(`os-channel-${ch}`);
    if (btn) btn.addEventListener('click', () => void switchBoardSupportChannel(ch));
  }
  const reapplyBtn = $('board-support-reapply');
  if (reapplyBtn) reapplyBtn.addEventListener('click', () => void reapplyBoardSupport());
  const stopMiningBtn = $('os-stop-mining-btn');
  if (stopMiningBtn) stopMiningBtn.addEventListener('click', () => void stopMiningForUpdate());
  const cleanupBtn = $('nand-cleanup-stock-btn');
  const cleanupConfirmWrap = $('nand-cleanup-confirm-wrap');
  const cleanupConfirmBtn = $('nand-cleanup-confirm-btn');
  const cleanupCancelBtn = $('nand-cleanup-cancel-btn');
  if (cleanupBtn && cleanupConfirmWrap) {
    cleanupBtn.addEventListener('click', () => {
      cleanupBtn.hidden = true;
      cleanupConfirmWrap.hidden = false;
      if ($('nand-cleanup-message')) text('nand-cleanup-message', '');
    });
  }
  if (cleanupCancelBtn && cleanupConfirmWrap && cleanupBtn) {
    cleanupCancelBtn.addEventListener('click', () => {
      cleanupConfirmWrap.hidden = true;
      cleanupBtn.hidden = false;
    });
  }
  if (cleanupConfirmBtn) {
    cleanupConfirmBtn.addEventListener('click', () => void cleanupStockNandConfig());
  }
  bindUpdatePopup();
  startBoardSupportBackgroundPolling();
}

$('refresh').addEventListener('click', refresh);
$('board-support-action').addEventListener('click', changeBoardSupport);
document.addEventListener('visibilitychange', refresh);
window.addEventListener('popstate', restoreView);
window.addEventListener('hashchange', restoreView);
bindOperating();
bindPoolConfig();
bindAuth();
if (typeof bindScanner === 'function') bindScanner();
if (typeof bindStabilization === 'function') bindStabilization();
if (typeof bindServices === 'function') bindServices();
if (typeof bindDebug === 'function') bindDebug();
restoreView();
window.setInterval(refresh, 5000);
