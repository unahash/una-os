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
  hardware: 'hardware', scanner: 'scanner', debug: 'debug', system: 'system', users: 'users', components: 'components' };
const overviewMetrics = new Map([
  ['hashrate', 'rate'],
  ['max-chip-temperature', 'temperature'],
  ['peak-chip-temperature', 'peak-temperature'],
  ['accepted-shares', 'accepted'],
  ['rejected-shares', 'rejected'],
  ['share-acceptance-rate', 'acceptance-rate'],
  ['power', 'energy-watts'],
  ['energy-today', 'energy-today'],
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
const extraOverviewMetrics = new Set(['frequency', 'pll-frequency', 'chip-frequency', 'pool-difficulty', 'pool-latency', 'pool-latency-ms']);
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
const installedViews = { profiles: false, pools: false, hardware: false, scanner: false, debug: false, system: false, users: false, components: false };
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
  hardware: {
    section: $('view-hardware'),
    title: t('hardware'),
    description: t('hardwareDescription')
  },
  scanner: {
    section: $('view-scanner'),
    title: t('scannerTitle'),
    description: t('scannerDescription')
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

  $('device-placeholder').hidden = device;
  headerDevice.hidden = !device;
  text('device-model', model || adapter || t('device'));
  text('header-board-adapter', adapter || '—');
  text('header-board-count', boards == null ? '—' : displayValue(boards));
  if (typeof renderBoardFansAndCooling === 'function') renderBoardFansAndCooling();
  const fwVersion = metricValue('firmware-version') || boardSupport?.installed?.revision || '';
  const fwEl = $('una-overview-firmware-version');
  if (fwEl) fwEl.textContent = fwVersion || '—';
  const sideFwEl = $('sidebar-firmware-version');
  if (sideFwEl) sideFwEl.textContent = fwVersion ? ` · ${fwVersion}` : '';
}

let boardSupport;
let summarySourcesUnavailable = false;
let lastPoolStats = { accepted: null, rejected: null, latency: null, difficulty: null };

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
}

function renderSummarySources(widgets, unavailable) {
  const sources = new Map();
  for (const { source } of widgets) sources.set(JSON.stringify([source.kind, source.id]), source);
  const grid = $('component-grid');
  grid.replaceChildren();
  for (const source of sources.values()) {
    const card = element('article', 'market-card');
    card.dataset.source = source.id;
    const kind = t(source.kind === 'plugin' ? 'sourcePlugin' : 'sourceSolution');
    card.append(element('span', 'market-category', kind), element('h3', '', source.name),
      element('bdi', 'market-version', source.id));
    grid.append(card);
  }
  summarySourcesUnavailable = unavailable;
  renderComponentPresence();
}

const boardSupportPath = '/api/v1/catalog/board-support';
const boardSupportRebootKey = 'una-board-support-reboot';
const boardSupportPhases = new Map([
  ['downloading', 'updateDownloading'], ['verifying', 'updateVerifying'],
  ['installing', 'updateInstalling'], ['readback', 'updateReadback'],
  ['failed', 'updateFailed'], ['unavailable', 'errorUnavailable'],
  ['stop_mining', 'updateStopMining'], ['reboot_required', 'updateReady']
]);
let boardSupportBusy = false;
let boardSupportLoading = false;
let boardSupportOffline = false;
let boardSupportResult = '';
let boardSupportReboot;
try { boardSupportReboot = JSON.parse(sessionStorage.getItem(boardSupportRebootKey)); } catch (_) {}

function renderBoardSupport() {
  $('board-support-catalog').hidden = !boardSupport;
  const update = boardSupport?.update;
  $('board-support-target-line').hidden = !update;
  text('board-support-installed', boardSupport?.installed.revision ?? '—');
  text('board-support-target', update?.revision ?? '');
  const phase = boardSupportPhases.get(boardSupport?.phase);
  const key = boardSupportReboot
    ? (Date.now() <= boardSupportReboot.deadline ? 'updateRebooting' : 'updateBootUnconfirmed')
    : boardSupportResult || (boardSupportOffline ? 'errorUnavailable' : phase);
  const message = key ? t(key) : '';
  if ($('board-support-status').textContent !== message) text('board-support-status', message);
  const action = $('board-support-action');
  const kind = boardSupport?.phase === 'authentication_required' ? 'authenticate'
    : update?.canReboot ? 'reboot' : update?.canApply ? 'apply' : '';
  const labels = {authenticate: 'updateSignIn', reboot: 'updateReboot', apply: 'updateInstall'};
  action.dataset.action = kind;
  action.hidden = !kind;
  action.disabled = boardSupportBusy || boardSupportOffline || Boolean(boardSupportReboot);
  text('board-support-action', kind ? t(labels[kind]) : '');
  const updateSummaryEl = $('una-overview-update-summary');
  if (updateSummaryEl) {
    updateSummaryEl.textContent = update?.revision
      ? t('unaUpdateAvailableSummary', { version: update.revision })
      : (boardSupport?.installed?.revision ? `${t('installedVersion')} ${boardSupport.installed.revision}` : t('unaUpdateUpToDate'));
  }
  const sideFwEl = $('sidebar-firmware-version');
  if (sideFwEl && !sideFwEl.textContent && boardSupport?.installed?.revision) {
    sideFwEl.textContent = ` · ${boardSupport.installed.revision}`;
  }
  renderComponentPresence();
}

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

async function loadBoardSupport(authenticate = false) {
  if (boardSupportLoading || boardSupportBusy) return;
  boardSupportLoading = true;
  try {
    const snapshot = await boardSupportRequest(authenticate ? '?authenticate=1' : '');
    if (boardSupportBusy) return;
    boardSupportOffline = false;
    if (snapshot || !boardSupportReboot) boardSupport = snapshot;
    if (boardSupportReboot && snapshot?.installed &&
        (snapshot.bootId !== boardSupportReboot.bootId || Date.now() > boardSupportReboot.deadline)) {
      if (snapshot.bootId === boardSupportReboot.bootId) boardSupportResult = 'updateBootUnconfirmed';
      else boardSupportResult = snapshot.installed.digest === boardSupportReboot.targetDigest
        ? 'updateBootConfirmed' : 'updateBootMismatch';
      boardSupportReboot = undefined;
      try { sessionStorage.removeItem(boardSupportRebootKey); } catch (_) {}
    }
  } catch {
    if (boardSupportBusy) return;
    boardSupportOffline = !authenticate;
    if (authenticate) boardSupportResult = 'updateSignInFailed';
  } finally {
    boardSupportLoading = false;
    renderBoardSupport();
    renderConnection();
  }
}

async function changeBoardSupport() {
  const action = $('board-support-action').dataset.action;
  const update = boardSupport?.update;
  if (boardSupportBusy || boardSupportOffline || boardSupportReboot || !action) return;
  if (action === 'authenticate') {
    boardSupportResult = '';
    await loadAuthStatus(true);
    await loadBoardSupport(false);
    return;
  }
  if (!update || !window.confirm(t(action === 'apply' ? 'updateConfirmInstall' : 'updateConfirmReboot',
    {version: update.revision}))) return;
  boardSupportBusy = true;
  boardSupportResult = '';
  renderBoardSupport();
  const selection = { bootId: boardSupport.bootId, installedDigest: boardSupport.installed.digest,
    release: update.release, targetDigest: update.digest };
  try {
    const accepted = await boardSupportRequest('/' + action, selection);
    if (accepted.phase === 'rebooting') {
      boardSupportReboot = { ...selection, deadline: Date.now() + 180000 };
      try { sessionStorage.setItem(boardSupportRebootKey, JSON.stringify(boardSupportReboot)); } catch (_) {}
    } else {
      boardSupport.phase = accepted.phase;
      boardSupport.update.canApply = false;
    }
  } catch (error) {
    boardSupportResult = error.status === 409 ? 'updateConflict' : error.status === 401
      ? 'updateSignInFailed' : 'errorUnavailable';
  } finally {
    boardSupportBusy = false;
    renderBoardSupport();
    void loadBoardSupport();
  }
}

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

  $('energy-overview').hidden = !(readings.get('power') || readings.get('energy-today'));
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

async function loadTelemetryHistory() {
  if (telemetryHistoryLoading || typeof overviewHistory?.ingestTelemetryHistory !== 'function') return;
  telemetryHistoryLoading = true;
  try {
    const response = await fetch('/api/v1/telemetry/history', {
      cache: 'no-store',
      credentials: 'same-origin',
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
      headers: { Accept: 'application/json' }
    });
    if (response.status === 503) {
      const err = await response.json().catch(() => null);
      if (err?.error === 'module_unavailable' || err?.error?.code === 'module_unavailable') {
        overviewHistory.setTelemetryModuleUnavailable(true);
      }
      return;
    }
    if (!response.ok) return;
    const data = await response.json().catch(() => null);
    overviewHistory.setTelemetryModuleUnavailable(false);
    if (data) overviewHistory.ingestTelemetryHistory(data);
  } catch {
    // Keep live summary points if history endpoint is temporarily unreachable.
  } finally {
    telemetryHistoryLoading = false;
  }
}

function refresh() {
  if (document.hidden) return;
  load('summary');
  load('hashboards');
  if (main.dataset.view === 'summary') {
    void loadTelemetryHistory();
  }
  if (main.dataset.view === 'profiles' || main.dataset.view === 'summary' || main.dataset.demoOperating
      || (!operatingAvailable && !operatingAuthRequired)) {
    void loadOperating();
  }
  if (main.dataset.view === 'profiles' && !main.dataset.demoOperating && typeof loadOperatingSettings === 'function') {
    void loadOperatingSettings();
  }
  if (main.dataset.view === 'pools' || main.dataset.view === 'summary'
      || (!poolConfigAvailable && !poolConfigAuthRequired)) {
    void loadPoolConfig();
  }
  if (main.dataset.view === 'scanner' && typeof loadScannerStatus === 'function') {
    void loadScannerStatus().then(() => {
      if (scannerAvailable && typeof loadScannerReports === 'function') void loadScannerReports();
    });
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
  if ((main.dataset.view === 'system' || main.dataset.view === 'components') && typeof loadSshService === 'function') {
    void loadSshService();
  }
  if ((main.dataset.view === 'hardware' || main.dataset.view === 'hashboards') && typeof loadCooling === 'function') {
    void loadCooling();
  }
  if (main.dataset.view === 'components' || main.dataset.view === 'system' || main.dataset.view === 'users'
      || main.dataset.view === 'hardware' || main.dataset.view === 'hashboards' || main.dataset.view === 'debug'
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
  const group = { summary: 'overview', hashboards: 'overview', pools: 'profiles', scanner: 'hardware', debug: 'hardware', users: 'system' }[name] ?? name;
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
  renderConnection();
  refresh();
}

function renderOperatingNavigation() {
  const profiles = Boolean(main.dataset.demoOperating) || operatingAvailable || operatingAuthRequired || installedViews.profiles || main.dataset.view === 'profiles';
  const pools = poolConfigAvailable || poolConfigAuthRequired || installedViews.pools || main.dataset.view === 'pools';
  $('operating-navigation').hidden = !profiles && !pools;
  $('profiles-nav-link').hidden = !profiles;
  $('profiles-shortcut').hidden = !profiles && !pools;
  if ($('profiles-mobile-link')) $('profiles-mobile-link').hidden = !profiles;
  $('pools-nav-link').hidden = !pools;
  $('pools-shortcut').hidden = !pools;
  if ($('tab-profiles')) $('tab-profiles').hidden = !profiles;
  if ($('tab-pools')) $('tab-pools').hidden = !pools;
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
  if (typeof loadSshService === 'function') void loadSshService(false);
  if (typeof loadCooling === 'function') void loadCooling(false);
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
    for (const id of ['auth-signin-message', 'op-auth-message', 'pools-auth-message', 'scanner-auth-message', 'users-auth-message', 'debug-auth-message']) {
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
    if (!btn.dataset.unaTabSwitch) continue;
    btn.addEventListener('click', () => {
      const targetTab = btn.dataset.unaTabSwitch;
      const url = new URL(location.href);
      url.pathname = '/overview/components';
      if (targetTab === 'overview') url.searchParams.delete('tab');
      else url.searchParams.set('tab', targetTab);
      history.pushState(null, '', url.href);
      restoreView();
      renderUnaTabs();
    });
  }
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
if (typeof bindServices === 'function') bindServices();
if (typeof bindDebug === 'function') bindDebug();
restoreView();
window.setInterval(refresh, 5000);
