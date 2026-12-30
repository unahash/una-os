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
  hardware: 'hardware', system: 'system', components: 'components' };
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
const installedViews = { profiles: false, pools: false, hardware: false, system: false, components: false };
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
  system: {
    section: $('view-system'),
    title: t('system'),
    description: t('systemDescription')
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
  const model = metricValue('device-model');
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
}

let boardSupport;
let summarySourcesUnavailable = false;

function renderComponentPresence() {
  const hasSources = $('component-grid').children.length > 0;
  installedViews.components = hasSources || Boolean(boardSupport);
  $('component-empty').hidden = installedViews.components || summarySourcesUnavailable;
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
    await loadBoardSupport(true);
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
    overviewMetrics.has(metric.id) || overviewCountMetrics.has(metric.id) || deviceTextMetrics.has(metric.id)));
  const used = new Set();
  for (const [id, target] of overviewMetrics) {
    const metric = readings.get(id);
    if (metric) used.add(metric);
    const available = hasReading(metric);
    const unit = available ? (metric.unit ?? '') : '';
    text(target, available ? displayValue(metric.value) : '—');
    text(`${target}-unit`, unit);
    $(`${target}-unit`).hidden = !unit;
    const emptyNote = $(`${target}-empty`);
    if (emptyNote) emptyNote.hidden = available;
  }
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
  badge.classList.toggle('offline', status === 'error');
  badge.classList.toggle('warning', status === 'empty');
  const statusText = badge.querySelector('span');
  if (statusText.textContent !== statusLabels[status]) statusText.textContent = statusLabels[status];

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

function refresh() {
  if (document.hidden) return;
  load('summary');
  load('hashboards');
  if (main.dataset.view === 'profiles' || main.dataset.demoOperating || (!operatingAvailable && !operatingAuthRequired)) {
    void loadOperating();
  }
  if (main.dataset.view === 'pools' || (!poolConfigAvailable && !poolConfigAuthRequired)) void loadPoolConfig();
  if (main.dataset.view === 'components' || main.dataset.view === 'system' || authState === 'unknown') {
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
  if (name === restoredView) return;
  restoredView = name;
  const activeView = views[name];
  main.dataset.view = name;
  headerDevice.open = false;
  for (const view of Object.values(views)) view.section.classList.toggle('active', view === activeView);
  for (const link of document.querySelectorAll('a[data-view], a[data-shortcut], a[data-nav-route]')) {
    const tab = link.dataset.view !== undefined;
    const active = viewNames[link.dataset.view ?? link.dataset.goto] === name;
    link.classList.toggle('active', active);
    if (tab) {
      link.setAttribute('aria-selected', String(active));
      link.tabIndex = active ? 0 : -1;
    } else if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  const group = { summary: 'overview', hashboards: 'overview', pools: 'profiles' }[name] ?? name;
  $('overview-tabs').hidden = group !== 'overview';
  for (const [groupName, navigation] of Object.entries(navigationGroups)) {
    navigation.toggle.classList.toggle('active', groupName === group);
  }
  if (group !== 'overview') showNavigation(navigationGroups[group], true);
  mobileToggle.classList.toggle('active', name === 'components');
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
  $('profiles-shortcut').hidden = !profiles;
  $('pools-nav-link').hidden = !pools;
  $('pools-shortcut').hidden = !pools;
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
mobileToggle.addEventListener('click', () => {
  const open = mobileMenu.hidden;
  showNavigation(mobileNav, open);
  if (open) mobileMenu.querySelector('a').focus({ preventScroll: true });
});
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || mobileMenu.hidden) return;
  event.preventDefault();
  showNavigation(mobileNav, false);
  mobileToggle.focus({ preventScroll: true });
});
document.addEventListener('click', event => {
  if (!headerDevice.contains(event.target)) headerDevice.open = false;
  if (!mobileToggle.contains(event.target) && !mobileMenu.contains(event.target)) showNavigation(mobileNav, false);
  const link = event.target.closest('a[data-view], a[data-goto]');
  if (!link || event.defaultPrevented || event.button !== 0
      || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  const focused = document.activeElement;
  showNavigation(mobileNav, false);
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
let authState = 'unknown';
let authStatus;
let authLoading = false;
let authSaving = false;
let authPasswordUpdated = false;

function renderAuth() {
  const card = $('auth-card');
  const signInBox = $('auth-signin-box');
  const accountBox = $('auth-account-box');
  const badge = $('auth-initial-badge');
  const warning = $('auth-default-warning');
  const form = $('auth-password-form');
  const saveButton = $('auth-password-save');
  const catalogNotice = $('catalog-password-notice');
  const isDefault = authState === 'authenticated' && authStatus?.initialPassword === true;
  if (card) card.hidden = authState === 'unknown' || authState === 'unavailable';
  if (signInBox) signInBox.hidden = authState !== 'unauthenticated';
  if (accountBox) accountBox.hidden = authState !== 'authenticated';
  if (badge) badge.hidden = !isDefault;
  if (warning) warning.hidden = !isDefault;
  if (catalogNotice) catalogNotice.hidden = !isDefault;
  if (authState === 'authenticated' && authStatus) {
    text('auth-username', `${authStatus.username} (${authStatus.role})`);
    if (form) form.hidden = authStatus.role !== 'admin';
  }
  if (saveButton) saveButton.disabled = authSaving;
}

async function loadAuthStatus(authenticate = false) {
  if (authLoading || authSaving) return;
  authLoading = true;
  try {
    const suffix = authenticate ? '/status?authenticate=1' : '/status';
    const response = await fetch(authApiPath + suffix, {
      cache: 'no-store',
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
      headers: { Accept: 'application/json' }
    });
    if (response.status === 401) {
      authState = 'unauthenticated';
      authStatus = undefined;
      if (authenticate) text('auth-signin-message', t('updateSignInFailed'));
      return;
    }
    if (response.status === 404 || response.status === 503 || !response.ok) {
      if (!authPasswordUpdated) authState = 'unavailable';
      return;
    }
    const data = await response.json();
    if (!data || data.authenticated !== true || typeof data.username !== 'string') return;
    authState = 'authenticated';
    authStatus = data;
    authPasswordUpdated = false;
    text('auth-signin-message', '');
    if (authenticate) {
      if (typeof loadOperating === 'function') void loadOperating(false);
      if (typeof loadPoolConfig === 'function') void loadPoolConfig(false);
      void loadBoardSupport(false);
    }
  } catch {
    if (!authPasswordUpdated) authState = 'unavailable';
  } finally {
    authLoading = false;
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
    if (authStatus) authStatus = { ...authStatus, initialPassword: false };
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
      text('auth-signin-message', '');
      void loadAuthStatus(true);
    });
  }
  const form = $('auth-password-form');
  if (form) form.addEventListener('submit', event => void savePassword(event));
}

$('refresh').addEventListener('click', refresh);
$('board-support-action').addEventListener('click', changeBoardSupport);
document.addEventListener('visibilitychange', refresh);
window.addEventListener('popstate', restoreView);
window.addEventListener('hashchange', restoreView);
bindOperating();
bindPoolConfig();
bindAuth();
restoreView();
window.setInterval(refresh, 5000);
