// Read-only projections of the web-r100 Profiles and Pools views.
const operatingStateLabels = new Map([
  ['mining', 'profileMining'],
  ['cooling', 'profileCooling'],
  ['stopped', 'profileStopped'],
  ['finished', 'profileFinished'],
  ['stale', 'profileStale'],
  ['api_unavailable', 'profileApiUnavailable']
]);
const poolStateLabels = new Map([
  ['connected', 'poolConnected'], ['connecting', 'poolConnecting'], ['reconnecting', 'poolReconnecting']
]);
const profileReadings = [['frequency', 'profileFrequency'], ['power', 'profilePower'], ['temperature', 'profileTemperature']];
const profileMetricIds = new Set(['current', 'next'].flatMap(role =>
  profileReadings.map(([name]) => `operating-profile-${role}-${name}`)));

function widgetReadings(widgets, id) {
  const matches = widgets.filter(widget => widget.id === id);
  return uniqueReadings(matches.length === 1 ? matches[0].metrics : []);
}

function unitlessText(metric, used) {
  if (typeof metric?.value !== 'string' || !metric.value.trim() || metric.unit?.trim()) return;
  used.add(metric);
  return metric.value;
}

function profileDetailRows(readings, prefix, used) {
  const details = element('dl', 'profile-readings');
  for (const [metricId, label] of profileReadings) {
    const metric = readings.get(`operating-profile-${prefix}-${metricId}`);
    if (!metric) continue;
    used.add(metric);
    const value = Number.isFinite(metric.value) && metric.unit?.trim()
      ? `${displayValue(metric.value)} ${metric.unit}` : '—';
    const reading = element('dd');
    reading.append(element('bdi', '', value));
    details.append(element('dt', '', t(label)), reading);
  }
  return details;
}

let lastTelemetryState = '';
let lastTelemetryProfile = '';
let lastTelemetryPool = '';

function renderOperatingProfiles(widgets, used, unavailable) {
  const readings = widgetReadings(widgets, 'operating-profile');
  if (main.dataset.demoOperating || demoOperatingSnapshot) {
    for (const metric of readings.values()) used.add(metric);
    renderDemoOperating();
    return true;
  }
  const hasReadings = renderProfileReadings(readings, used, unavailable || operatingAuthRequired);
  const authCard = $('op-auth-card');
  if (authCard) authCard.hidden = !operatingAuthRequired;
  if (operatingAuthRequired) $('profiles-empty').hidden = true;
  renderOverviewQuickControls();
  if (typeof renderConnection === 'function') renderConnection();
  return hasReadings || operatingAuthRequired;
}

function renderProfileReadings(readings, used, unavailable, controls = false) {
  const read = key => unitlessText(readings.get(key), used);
  const state = read('operating-state');
  const mode = read('operating-mode');
  const current = read('operating-profile-current');
  const next = read('operating-profile-next');
  const seed = read('operating-profile-seed');
  const tick = overviewCount(readings.get('operating-profile-tick'), used);
  const stateKey = operatingStateLabels.get(state);
  if (!controls) {
    lastTelemetryState = state || '';
    lastTelemetryProfile = current || next || '';
  }
  const available = Boolean(state || mode || current || next || seed || tick !== undefined);

  $('profiles-empty').hidden = controls || available || unavailable;
  $('profile-status').hidden = !controls && !available;
  text('op-running', stateKey ? t(stateKey) : state || '—');
  text('op-running-details', [current, mode].filter(Boolean).join(' · '));
  text('op-active', next || '—');
  $('op-scenario').hidden = !seed && tick === undefined;
  text('op-scenario-seed', seed ? t('profileSeed', { seed }) : '');
  text('op-scenario-tick', tick === undefined ? '' : t('profileStep', { step: displayValue(tick) }));

  const profiles = [];
  for (const [name, prefix, label] of [[current, 'current', 'profileCurrent'], [next, 'next', 'profileSelected']]) {
    if (!name) continue;
    const row = element('li', 'profile-list-row');
    const description = element('div', 'profile-list-description');
    description.append(element('bdi', 'profile-list-name', name), element('span', 'profile-card-selected', t(label)));
    row.append(description);
    const details = profileDetailRows(readings, prefix, used);
    if (details.children.length) row.append(details);
    profiles.push(row);
  }
  $('op-profile-workspace').hidden = !profiles.length;
  $('op-profile-list').replaceChildren(...profiles);
  const select = $('op-next-profile');
  if (select) select.hidden = !controls;
  const active = $('op-active');
  if (active) active.hidden = controls;
  if (!controls) {
    const apply = $('op-apply-profile');
    if (apply) apply.hidden = true;
    if ($('op-profile-change-status')) text('op-profile-change-status', '');
  }
  return controls || available;
}

const operatingApiPath = () => main.dataset.demoOperating ? '/api/demo/operating' : '/api/v1/operating';
let demoOperatingSnapshot;
let operatingAuthRequired = false;
let operatingAvailable = false;
let demoReading = false;
let demoSending = false;
let demoChange = 0;
let demoApply;

function demoAction() {
  if (demoOperatingSnapshot?.canStart) return 'start';
  if (demoOperatingSnapshot?.canStop) return 'stop';
}

function renderDemoOperating() {
  const authCard = $('op-auth-card');
  if (authCard) authCard.hidden = !operatingAuthRequired;
  const readings = new Map();
  const snapshot = demoOperatingSnapshot;
  const select = $('op-next-profile');
  if (snapshot) {
    const profileName = id => snapshot.profiles.find(profile => profile.id === id)?.name;
    readings.set('operating-state', { value: snapshot.state });
    readings.set('operating-profile-next', { value: profileName(snapshot.selected) });
    const hasMeasurement = [snapshot.frequencyMhz, snapshot.temperatureCelsius].some(Number.isFinite);
    readings.set('operating-profile-current', { value: profileName(snapshot.applied) ?? (hasMeasurement ? '—' : '') });
    for (const [name, value, unit] of [
      ['frequency', snapshot.frequencyMhz, 'MHz'],
      ['power', undefined, ''],
      ['temperature', snapshot.temperatureCelsius, '°C']
    ]) {
      readings.set(`operating-profile-current-${name}`, { value, unit });
    }
    const ids = JSON.stringify(snapshot.profiles);
    if (select && select.dataset.profiles !== ids) {
      const options = snapshot.profiles.map(profile => {
        const option = element('option', '', profile.name);
        option.value = profile.id;
        return option;
      });
      const empty = element('option', '', '—');
      empty.value = '';
      empty.disabled = true;
      select.replaceChildren(empty, ...options);
      select.dataset.profiles = ids;
    }
  }
  const controlsActive = Boolean(main.dataset.demoOperating || snapshot);
  if (select) {
    select.hidden = !controlsActive;
    select.value = snapshot?.selected ?? '';
    select.disabled = demoSending || Boolean(demoApply) || !snapshot?.canSelect || !snapshot.profiles.length;
  }
  const button = $('op-apply-profile');
  const action = demoAction();
  if (button) {
    button.hidden = !action;
    button.disabled = demoSending || Boolean(demoApply);
    if (action) text('op-apply-profile', t(action === 'start' ? 'profileStart' : 'profileStop'));
  }
  const state = snapshot?.selected ? snapshot.applied === snapshot.selected ? 'profileApplied' : 'profilePending' : '';
  const message = state ? t(state) : '';
  if ($('op-profile-change-status') && $('op-profile-change-status').textContent !== message) text('op-profile-change-status', message);
  renderProfileReadings(readings, new Set(), !snapshot, controlsActive);
  if (operatingAuthRequired && !snapshot) {
    $('profile-status').hidden = true;
    $('profiles-empty').hidden = true;
  }
  renderOverviewQuickControls();
  if (typeof renderConnection === 'function') renderConnection();
}

function closeStopChoices() {
  const menu = $('stop-choices');
  const btn = $('stop-options');
  if (menu) menu.hidden = true;
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

function renderOverviewQuickControls() {
  const action = demoAction();
  const busy = demoSending || Boolean(demoApply);
  const controlsWrap = $('header-mining-controls');
  const startBtn = $('header-start-btn');
  const stopControls = $('header-stop-controls');
  const stopBtn = $('stop-miner');
  const stopOptions = $('stop-options');
  const stopCooldown = $('stop-miner-cooldown');
  if (controlsWrap) controlsWrap.hidden = !action;
  if (startBtn) {
    startBtn.hidden = action !== 'start';
    startBtn.disabled = busy;
  }
  if (stopControls) {
    stopControls.hidden = action !== 'stop';
  }
  if (stopBtn) stopBtn.disabled = busy;
  if (stopOptions) stopOptions.disabled = busy;
  if (stopCooldown) stopCooldown.disabled = busy;
  if (action !== 'stop' || busy) closeStopChoices();
  const strip = $('overview-quick-controls');
  if (!strip) return;
  const snapshot = demoOperatingSnapshot;
  const rawState = snapshot?.state || lastTelemetryState;
  const stateKey = operatingStateLabels.get(rawState);
  const profileName = id => snapshot?.profiles?.find(profile => profile.id === id)?.name;
  const activeProfile = profileName(snapshot?.applied) || profileName(snapshot?.selected) || lastTelemetryProfile || '—';

  let activePool = lastTelemetryPool || '—';
  if (poolConfigSnapshot) {
    const activePreset = Array.isArray(poolConfigSnapshot.presets) && poolConfigSnapshot.active_preset_id
      ? poolConfigSnapshot.presets.find(p => p.id === poolConfigSnapshot.active_preset_id)
      : null;
    if (activePreset?.name) {
      activePool = activePreset.name;
    } else if (Array.isArray(poolConfigSnapshot.pools) && poolConfigSnapshot.pools[0]?.url) {
      activePool = poolConfigSnapshot.pools[0].url.replace(/^stratum\+(?:tcp|ssl):\/\//i, '');
    }
  }

  const coolingMode = (typeof authStatus !== 'undefined' && authStatus?.cooling_mode)
    || (typeof getCoolingSnapshot === 'function' ? getCoolingSnapshot()?.mode : undefined);
  const lastErrorRaw = (typeof authStatus !== 'undefined' && authStatus?.last_error)
    || snapshot?.lastError || snapshot?.last_error || '';
  const lastError = typeof lastErrorRaw === 'string' ? lastErrorRaw.trim() : '';
  const errorBanner = $('overview-error-banner');
  if (errorBanner) {
    errorBanner.hidden = !lastError;
    if (lastError) text('overview-error-text', lastError);
  }

  // Keep Overview clean like v1: Start/Stop lives in .top-actions; only show quick strip if unauthenticated sign-in prompt is needed.
  const hasAuthPrompt = !snapshot && (operatingAuthRequired || (typeof authState !== 'undefined' && authState === 'unauthenticated'));
  strip.hidden = !hasAuthPrompt;
  if (!hasAuthPrompt) return;

  text('quick-mining-state', stateKey ? t(stateKey) : rawState || '—');
  text('quick-profile-name', activeProfile);
  text('quick-pool-summary', activePool);

  const coolingItem = $('quick-cooling-item');
  const coolingBadge = $('quick-cooling-mode');
  if (coolingItem && coolingBadge) {
    coolingItem.hidden = !coolingMode;
    if (coolingMode) {
      const external = coolingMode === 'external_air_no_tach';
      coolingBadge.textContent = t(external ? 'coolingModeExternalShort' : 'coolingModeStandardShort');
      coolingBadge.className = `tag ${external ? 'tag-warning' : 'tag-good'}`;
    }
  }

  const toggleBtn = $('overview-mining-toggle');
  const signInBtn = $('overview-sign-in');
  if (toggleBtn) {
    toggleBtn.hidden = !action;
    toggleBtn.disabled = demoSending || Boolean(demoApply);
    if (action) text('overview-mining-toggle', t(action === 'start' ? 'profileStart' : 'profileStop'));
  }
  if (signInBtn) {
    signInBtn.hidden = Boolean(action) || !hasAuthPrompt;
  }
}

async function operatingRequest(path, body) {
  const options = {
    cache: 'no-store',
    signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
    headers: { Accept: 'application/json' }
  };
  if (body) {
    options.method = 'POST';
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  const response = await fetch(operatingApiPath() + path, options);
  if (response.status === 401) throw Object.assign(new Error(t('updateSignInFailed')), { status: 401 });
  if (response.status === 404 || response.status === 503) throw Object.assign(new Error(t('errorUnavailable')), { status: response.status });
  if (response.status === 409) throw Object.assign(new Error(t('profileConflict')), { status: 409 });
  if (!response.ok) throw Object.assign(new Error(t('errorUnavailable')), { status: response.status });
  return response.json();
}

async function loadOperating(authenticate = false) {
  if (demoReading || demoSending) return;
  demoReading = true;
  const change = demoChange;
  try {
    const snapshot = await operatingRequest(authenticate ? '?authenticate=1' : '');
    if (change !== demoChange) return;
    operatingAuthRequired = false;
    operatingAvailable = true;
    demoOperatingSnapshot = snapshot;
    text('op-auth-message', '');
    text('op-profile-message', '');
    if ($('overview-quick-message')) text('overview-quick-message', '');
    if (demoApply) {
      const confirmed = demoApply.action === 'start'
        ? snapshot.applied === demoApply.profile : snapshot.canStart;
      if (confirmed || Date.now() >= demoApply.deadline) {
        demoApply = undefined;
        const msg = confirmed ? '' : t('profileUnconfirmed');
        text('op-profile-message', msg);
        if ($('overview-quick-message')) text('overview-quick-message', msg);
      }
    }
    if (typeof renderOperatingNavigation === 'function') renderOperatingNavigation();
    if (authenticate && typeof refreshAfterSignIn === 'function') {
      refreshAfterSignIn();
    } else if (authenticate) {
      if (typeof loadPoolConfig === 'function') void loadPoolConfig(false);
      if (typeof loadAuthStatus === 'function') void loadAuthStatus(false);
    }
  } catch (error) {
    if (change !== demoChange) return;
    if (error?.status === 401 && !main.dataset.demoOperating) {
      operatingAuthRequired = true;
      operatingAvailable = false;
      demoOperatingSnapshot = undefined;
      text('op-profile-message', '');
      if ($('overview-quick-message')) text('overview-quick-message', '');
      if (authenticate) text('op-auth-message', t('updateSignInFailed'));
      if (typeof renderOperatingNavigation === 'function') renderOperatingNavigation();
    } else if ((error?.status === 404 || error?.status === 503) && !main.dataset.demoOperating) {
      operatingAuthRequired = false;
      operatingAvailable = false;
      demoOperatingSnapshot = undefined;
      text('op-profile-message', '');
    } else {
      demoOperatingSnapshot = undefined;
      text('op-profile-message', t('errorUnavailable'));
    }
  } finally {
    demoReading = false;
    if (change === demoChange) {
      if (main.dataset.demoOperating || demoOperatingSnapshot || operatingAuthRequired) renderDemoOperating();
    }
  }
}

async function sendOperating(profile, action, cooldownSecs) {
  const snapshot = demoOperatingSnapshot;
  if (!snapshot || !profile || demoSending || demoApply) return;
  if (action ? action !== demoAction() : !snapshot.canSelect || profile === snapshot.selected) return;
  demoSending = true;
  demoChange++;
  renderDemoOperating();
  text('op-profile-message', '');
  try {
    const body = { expected_revision: snapshot.revision, profile };
    if (action) {
      body.action = action;
      body.id = Array.from(crypto.getRandomValues(new Uint8Array(12)), byte => byte.toString(16).padStart(2, '0')).join('');
      if (action === 'stop' && Number.isInteger(cooldownSecs) && cooldownSecs > 0) {
        body.cooldown_secs = cooldownSecs;
      }
      await operatingRequest('/apply', body);
      demoApply = { action, profile, deadline: Date.now() + 30000 };
      text('op-profile-message', t('profileAwaitingDevice'));
      if ($('overview-quick-message')) text('overview-quick-message', t('profileAwaitingDevice'));
    } else {
      demoOperatingSnapshot = await operatingRequest('/select', body);
    }
  } catch (error) {
    if (error?.status === 401) {
      operatingAuthRequired = true;
      demoOperatingSnapshot = undefined;
    } else {
      demoOperatingSnapshot = undefined;
    }
    const errText = error.name === 'Error' ? error.message : t('errorUnavailable');
    text('op-profile-message', errText);
    if ($('overview-quick-message')) text('overview-quick-message', errText);
  } finally {
    demoSending = false;
    renderDemoOperating();
    void loadOperating();
  }
}

function bindOperating() {
  const select = $('op-next-profile');
  if (select) {
    select.addEventListener('change', event => {
      void sendOperating(event.currentTarget.value);
    });
  }
  const apply = $('op-apply-profile');
  if (apply) {
    apply.addEventListener('click', () => {
      const action = demoAction();
      if (action && demoOperatingSnapshot?.selected) void sendOperating(demoOperatingSnapshot.selected, action);
    });
  }
  const startBtn = $('header-start-btn');
  if (startBtn) {
    startBtn.addEventListener('click', () => {
      if (demoAction() === 'start' && demoOperatingSnapshot?.selected) {
        void sendOperating(demoOperatingSnapshot.selected, 'start');
      }
    });
  }
  const stopBtn = $('stop-miner');
  if (stopBtn) {
    stopBtn.addEventListener('click', () => {
      closeStopChoices();
      if (demoAction() === 'stop' && demoOperatingSnapshot?.selected) {
        void sendOperating(demoOperatingSnapshot.selected, 'stop');
      }
    });
  }
  const stopOptions = $('stop-options');
  const stopChoices = $('stop-choices');
  if (stopOptions && stopChoices) {
    stopOptions.addEventListener('click', event => {
      event.stopPropagation();
      const open = stopChoices.hidden;
      stopChoices.hidden = !open;
      stopOptions.setAttribute('aria-expanded', String(open));
    });
    document.addEventListener('click', event => {
      if (!stopChoices.hidden && !stopChoices.contains(event.target) && !stopOptions.contains(event.target)) {
        closeStopChoices();
      }
    });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && !stopChoices.hidden) {
        closeStopChoices();
        stopOptions.focus({ preventScroll: true });
      }
    });
  }
  const stopCooldownBtn = $('stop-miner-cooldown');
  if (stopCooldownBtn) {
    stopCooldownBtn.addEventListener('click', () => {
      closeStopChoices();
      if (demoAction() === 'stop' && demoOperatingSnapshot?.selected) {
        void sendOperating(demoOperatingSnapshot.selected, 'stop', 300);
      }
    });
  }
  const overviewToggle = $('overview-mining-toggle');
  if (overviewToggle) {
    overviewToggle.addEventListener('click', () => {
      const action = demoAction();
      if (action && demoOperatingSnapshot?.selected) void sendOperating(demoOperatingSnapshot.selected, action);
    });
  }
  const signIn = $('op-sign-in-button');
  if (signIn) {
    signIn.addEventListener('click', () => {
      if (typeof triggerSignIn === 'function') void triggerSignIn('op-auth-message');
      else {
        text('op-auth-message', '');
        void loadOperating(true);
      }
    });
  }
}

function readPoolRoute(readings, prefix, used) {
  const read = key => unitlessText(readings.get(`${prefix}-${key}`), used);
  return { method: read('method'), endpoint: read('endpoint'), worker: read('worker') };
}

function renderPoolRoute(id, { method, endpoint, worker }, status, latency) {
  const target = $(id);
  target.replaceChildren();
  const title = [status, method, latency].filter(Boolean).join(' · ');
  if (title) target.append(element('p', 'connection-title', title));
  if (endpoint) target.append(element('p', 'connection-detail', endpoint));
  if (worker) target.append(element('p', 'connection-detail', t('poolWorker', { worker })));
  const visible = target.children.length > 0;
  $(`${id}-section`).hidden = !visible;
  return visible;
}

function renderPools(widgets, used, unavailable) {
  const readings = widgetReadings(widgets, 'pool-connection');
  const state = readings.get('pool-state');
  const stateKey = poolStateLabels.get(state?.value);
  const status = stateKey && unitlessText(state, used) ? t(stateKey) : '';
  const current = readPoolRoute(readings, 'pool-current', used);
  const next = readPoolRoute(readings, 'pool-next', used);
  lastTelemetryPool = current.endpoint || next.endpoint || '';
  const stats = typeof lastPoolStats !== 'undefined' ? lastPoolStats : {};
  const liveVisible = renderPoolRoute('overview-pool-live', current, status, stats.latency);
  const nextVisible = renderPoolRoute('overview-pool-next', next);
  const available = liveVisible || nextVisible;
  $('overview-pool').hidden = !available;
  $('pools-session').hidden = !liveVisible;
  $('pools-state').hidden = !status;
  $('pools-empty').hidden = available || poolConfigAvailable || poolConfigAuthRequired || unavailable;
  const cleanEndpoint = current.endpoint ? current.endpoint.replace(/^stratum\+(?:tcp|ssl):\/\//i, '') : '—';
  text('pool-endpoint', cleanEndpoint);
  text('pools-state', status);
  if ($('pools-state')) {
    $('pools-state').className = state?.value === 'connected' ? 'tag tag-good' : 'tag tag-warning';
  }

  const tbody = $('pools-table');
  tbody.replaceChildren();
  const configuredPools = Array.isArray(poolConfigSnapshot?.pools) ? poolConfigSnapshot.pools : [];
  if (liveVisible || nextVisible) {
    const rows = [
      { route: current, statusText: status || '—', priority: t('poolPriorityPrimary'), live: true },
      { route: next, statusText: t('poolNextStart'), priority: t('poolPriorityBackup1'), live: false }
    ];
    for (const item of rows) {
      if (!Object.values(item.route).some(Boolean)) continue;
      const row = element('tr');
      const urlCell = element('th');
      urlCell.scope = 'row';
      urlCell.append(element('bdi', '', item.route.endpoint || '—'));
      const workerCell = element('td');
      workerCell.append(element('bdi', '', item.route.worker || '—'));
      const statusCell = element('td');
      statusCell.append(element('span', `tag ${item.live && state?.value === 'connected' ? 'tag-good' : ''}`.trim(), item.statusText));
      const prioCell = element('td', '', item.priority);
      const accCell = element('td', 'num-cell', item.live && stats.accepted != null ? displayValue(stats.accepted) : '—');
      const rejCell = element('td', 'num-cell', item.live && stats.rejected != null ? displayValue(stats.rejected) : '—');
      const diffCell = element('td', 'num-cell', item.live && stats.difficulty ? stats.difficulty : '—');
      row.append(urlCell, workerCell, statusCell, prioCell, accCell, rejCell, diffCell);
      tbody.append(row);
    }
  } else if (configuredPools.length) {
    const labels = [t('poolPriorityPrimary'), t('poolPriorityBackup1'), t('poolPriorityBackup2')];
    configuredPools.forEach((p, idx) => {
      const row = element('tr');
      const urlCell = element('th');
      urlCell.scope = 'row';
      urlCell.append(element('bdi', '', p.url || '—'));
      const workerCell = element('td');
      workerCell.append(element('bdi', '', p.worker || '—'));
      row.append(
        urlCell,
        workerCell,
        element('td', 'muted', t('poolConfigured')),
        element('td', '', labels[idx] || `#${idx + 1}`),
        element('td', 'num-cell', '—'),
        element('td', 'num-cell', '—'),
        element('td', 'num-cell', '—')
      );
      tbody.append(row);
    });
  }
  $('pools-details').hidden = !tbody.children.length;
  renderOverviewQuickControls();
  return available || poolConfigAvailable;
}

const poolsApiPath = '/api/v1/pools';
const POOL_TEMPLATES = {
  una: [
    'stratum+tcp://zec-ru.unapools.com:3333',
    'stratum+tcp://zec-eu.unapools.com:3333',
    'stratum+tcp://zec-us.unapools.com:3333'
  ],
  kryptex: [
    'stratum+tcp://zec-ru.kryptex.network:7042',
    'stratum+tcp://zec-eu.kryptex.network:7042',
    'stratum+tcp://zec.kryptex.network:7042'
  ],
  viabtc: [
    'stratum+tcp://zec.viabtc.io:3333',
    'stratum+tcp://zec.viabtc.io:25',
    'stratum+tcp://zec.viabtc.io:443'
  ],
  f2pool: [
    'stratum+tcp://zec.f2pool.com:3357',
    'stratum+tcp://zec-eu.f2pool.com:3357',
    'stratum+tcp://zec-na.f2pool.com:3357'
  ],
  '2miners': [
    'stratum+tcp://zec.2miners.com:1010',
    'stratum+tcp://eu-zec.2miners.com:1010',
    'stratum+tcp://us-zec.2miners.com:1010'
  ]
};
let poolConfigAvailable = false;
let poolConfigAuthRequired = false;
let poolConfigSnapshot;
let poolConfigReading = false;
let poolConfigSaving = false;
let poolConfigDirty = false;
let editingPresetId = null;
let editingPresetPools = null;

function applyPoolTemplate() {
  const select = $('pool-template-select');
  if (!select) return;
  const urls = POOL_TEMPLATES[select.value];
  if (!urls) {
    text('pool-template-message', '');
    return;
  }
  const primaryWorker = ($('pool-worker-0')?.value ?? '').trim();
  for (let i = 0; i < 3; i++) {
    const urlInput = $(`pool-url-${i}`);
    const workerInput = $(`pool-worker-${i}`);
    if (urlInput) urlInput.value = urls[i] ?? '';
    if (workerInput && !workerInput.value.trim() && primaryWorker) {
      workerInput.value = primaryWorker;
    }
  }
  poolConfigDirty = true;
  text('pool-template-message', t('poolTemplateApplied'));
}

function renderPoolPresets() {
  const card = $('pools-presets-card');
  const list = $('pools-presets-list');
  const empty = $('pools-presets-empty');
  const resetBtn = $('pools-reset-preset-button');
  if (resetBtn) resetBtn.hidden = !editingPresetId;
  if (!card || !list) return;
  card.hidden = !poolConfigAvailable;
  if (!poolConfigAvailable || !poolConfigSnapshot) return;

  const presets = Array.isArray(poolConfigSnapshot.presets) ? poolConfigSnapshot.presets : [];
  const activeId = poolConfigSnapshot.active_preset_id ?? null;

  // Populate active preset selector dropdown & quick 3-slot summary
  const presetSelect = $('pool-active-preset-select');
  const presetApplyBtn = $('pool-active-preset-apply');
  if (presetSelect) {
    presetSelect.replaceChildren();
    const emptyOpt = new Option(t('poolSelectPresetPlaceholder'), '');
    presetSelect.append(emptyOpt);
    for (const preset of presets) {
      presetSelect.append(new Option(preset.name || preset.id, preset.id));
    }
    presetSelect.value = activeId || '';
    presetSelect.disabled = poolConfigSaving || presets.length === 0;
  }
  if (presetApplyBtn) {
    presetApplyBtn.disabled = poolConfigSaving || presets.length === 0;
  }
  const slotSummary = $('pool-slots-summary');
  if (slotSummary) {
    slotSummary.replaceChildren();
    const curPools = Array.isArray(poolConfigSnapshot.pools) ? poolConfigSnapshot.pools : [];
    const slotNames = [t('poolPrimary'), t('poolBackup1'), t('poolBackup2')];
    for (let i = 0; i < 3; i++) {
      const entry = curPools[i];
      const item = element('div', 'pool-slot-pill');
      item.append(
        element('span', 'muted', slotNames[i]),
        element('strong', '', entry?.url ? entry.url.replace(/^stratum\+(?:tcp|ssl):\/\//i, '') : '—')
      );
      slotSummary.append(item);
    }
  }

  if (empty) empty.hidden = presets.length > 0;
  list.replaceChildren();

  for (const preset of presets) {
    const isActive = Boolean(activeId && preset.id === activeId);
    const li = element('li', isActive ? 'preset-row is-active' : 'preset-row');

    const meta = element('div', 'preset-meta');
    const titleLine = element('div', 'preset-title-line');
    titleLine.append(element('strong', '', preset.name || preset.id));
    if (isActive) titleLine.append(element('span', 'mini-badge', t('poolPresetActive')));
    meta.append(titleLine);

    const firstPool = Array.isArray(preset.pools) ? preset.pools[0] : null;
    if (firstPool) {
      const detailParts = [firstPool.url, firstPool.worker].filter(Boolean);
      if (preset.pools.length > 1) detailParts.push(`+${preset.pools.length - 1}`);
      meta.append(element('span', 'preset-detail', detailParts.join(' · ')));
    }

    const actions = element('div', 'preset-actions');
    const activateBtn = element('button', 'secondary-button', t('poolPresetActivate'));
    activateBtn.type = 'button';
    activateBtn.disabled = poolConfigSaving || isActive;
    activateBtn.addEventListener('click', () => void activatePoolPreset(preset.id));

    const loadBtn = element('button', 'secondary-button', t('poolPresetLoad'));
    loadBtn.type = 'button';
    loadBtn.disabled = poolConfigSaving;
    loadBtn.addEventListener('click', () => loadPresetIntoEditor(preset));

    const delBtn = element('button', 'secondary-button danger-button', t('poolPresetDelete'));
    delBtn.type = 'button';
    delBtn.disabled = poolConfigSaving;
    delBtn.addEventListener('click', () => void deletePoolPreset(preset));

    actions.append(activateBtn, loadBtn, delBtn);
    li.append(meta, actions);
    list.append(li);
  }
}

function loadPresetIntoEditor(preset) {
  if (!preset || !Array.isArray(preset.pools)) return;
  editingPresetId = preset.id ?? null;
  editingPresetPools = preset.pools;
  for (let i = 0; i < 3; i++) {
    const entry = preset.pools[i];
    const urlInput = $(`pool-url-${i}`);
    const workerInput = $(`pool-worker-${i}`);
    const passwordInput = $(`pool-password-${i}`);
    if (urlInput) urlInput.value = entry?.url ?? '';
    if (workerInput) workerInput.value = entry?.worker ?? '';
    if (passwordInput) {
      passwordInput.value = '';
      passwordInput.placeholder = entry?.password_set ? '••••••••' : 'x';
    }
  }
  const nameInput = $('pool-preset-name');
  if (nameInput) nameInput.value = preset.name ?? '';
  poolConfigDirty = true;
  text('pools-save-message', t('poolPresetLoaded', { name: preset.name || preset.id }));
  renderPoolPresets();
}

function collectPoolEntries(existingList) {
  const existing = Array.isArray(existingList) ? existingList : [];
  const pools = [];
  for (let i = 0; i < 3; i++) {
    const url = ($(`pool-url-${i}`)?.value ?? '').trim();
    const worker = ($(`pool-worker-${i}`)?.value ?? '').trim();
    const password = $(`pool-password-${i}`)?.value ?? '';
    if (!url && !worker && !password) continue;
    if (!url || !worker) return null;
    const targetIndex = pools.length;
    const entry = { url, worker };
    if (password !== '') {
      entry.password = password;
    } else if (existing[i]?.password_set && targetIndex === i) {
      // Preserve stored password when staying in same slot.
    } else if (existing[i]?.password_set) {
      $(`pool-password-${i}`)?.focus();
      return null;
    } else {
      entry.password = 'x';
    }
    pools.push(entry);
  }
  return pools.length ? pools : null;
}

function renderPoolConfig() {
  const authCard = $('pools-auth-card');
  if (authCard) authCard.hidden = !poolConfigAuthRequired;
  const card = $('pools-config-card');
  if (!card) return;
  card.hidden = !poolConfigAvailable;
  if (poolConfigAvailable || poolConfigAuthRequired) $('pools-empty').hidden = true;
  const button = $('pools-save-button');
  if (button) button.disabled = poolConfigSaving || !poolConfigAvailable;
  const presetBtn = $('pools-save-preset-button');
  if (presetBtn) presetBtn.disabled = poolConfigSaving || !poolConfigAvailable;
  renderPoolPresets();
  renderOverviewQuickControls();
  if (!poolConfigAvailable || !poolConfigSnapshot || poolConfigDirty) return;
  const pools = Array.isArray(poolConfigSnapshot.pools) ? poolConfigSnapshot.pools : [];
  for (let i = 0; i < 3; i++) {
    const entry = pools[i];
    const urlInput = $(`pool-url-${i}`);
    const workerInput = $(`pool-worker-${i}`);
    const passwordInput = $(`pool-password-${i}`);
    if (urlInput) urlInput.value = entry?.url ?? '';
    if (workerInput) workerInput.value = entry?.worker ?? '';
    if (passwordInput) {
      passwordInput.value = '';
      passwordInput.placeholder = entry?.password_set ? '••••••••' : 'x';
    }
  }
}

async function loadPoolConfig(authenticate = false) {
  if (poolConfigReading || poolConfigSaving) return;
  poolConfigReading = true;
  try {
    const path = authenticate ? `${poolsApiPath}?authenticate=1` : poolsApiPath;
    const response = await fetch(path, {
      cache: 'no-store',
      credentials: 'same-origin',
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
      headers: { Accept: 'application/json' }
    });
    if (response.status === 401) {
      poolConfigAuthRequired = true;
      poolConfigAvailable = false;
      if (authenticate) text('pools-auth-message', t('updateSignInFailed'));
      renderPoolConfig();
      if (typeof renderOperatingNavigation === 'function') renderOperatingNavigation();
      return;
    }
    if (!response.ok) return;
    const data = await response.json();
    if (!data || !Number.isSafeInteger(data.revision) || !Array.isArray(data.pools)) return;
    poolConfigAuthRequired = false;
    poolConfigAvailable = true;
    poolConfigSnapshot = data;
    text('pools-auth-message', '');
    renderPoolConfig();
    if (typeof renderOperatingNavigation === 'function') renderOperatingNavigation();
    if (authenticate && typeof refreshAfterSignIn === 'function') {
      refreshAfterSignIn();
    } else if (authenticate) {
      if (typeof loadOperating === 'function') void loadOperating(false);
      if (typeof loadAuthStatus === 'function') void loadAuthStatus(false);
    }
  } catch {
    // Pool config endpoint is absent in read-only or preview deployments.
  } finally {
    poolConfigReading = false;
  }
}

async function savePoolConfig() {
  if (!poolConfigAvailable || !poolConfigSnapshot || poolConfigSaving) return;
  const pools = collectPoolEntries(editingPresetPools ?? poolConfigSnapshot.pools);
  if (!pools) {
    text('pools-save-message', t('poolsValidationError'));
    return;
  }

  poolConfigSaving = true;
  renderPoolConfig();
  text('pools-save-message', '');
  try {
    const response = await fetch(poolsApiPath, {
      method: 'POST',
      cache: 'no-store',
      credentials: 'same-origin',
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        expected_revision: poolConfigSnapshot.revision,
        pools
      })
    });
    if (response.status === 409) {
      text('pools-save-message', t('poolsConflict'));
      poolConfigDirty = false;
      return;
    }
    if (response.status === 400) {
      text('pools-save-message', t('poolsValidationError'));
      return;
    }
    if (!response.ok) {
      text('pools-save-message', t('errorUnavailable'));
      return;
    }
    const saved = await response.json();
    if (saved && Number.isSafeInteger(saved.revision) && Array.isArray(saved.pools)) {
      poolConfigSnapshot = saved;
      poolConfigDirty = false;
      editingPresetId = null;
      editingPresetPools = null;
      text('pools-save-message', t('poolsSaved'));
    }
  } catch {
    text('pools-save-message', t('errorUnavailable'));
  } finally {
    poolConfigSaving = false;
    renderPoolConfig();
    if (!poolConfigDirty) void loadPoolConfig();
  }
}

async function savePoolPreset() {
  if (!poolConfigAvailable || !poolConfigSnapshot || poolConfigSaving) return;
  const name = ($('pool-preset-name')?.value ?? '').trim();
  const pools = collectPoolEntries(editingPresetPools ?? poolConfigSnapshot.pools);
  if (!name || name.length > 64 || !pools) {
    text('pools-save-message', t('poolPresetNameRequired'));
    return;
  }

  poolConfigSaving = true;
  renderPoolConfig();
  text('pools-save-message', '');
  text('pools-presets-message', '');
  try {
    const response = await fetch(`${poolsApiPath}/presets`, {
      method: 'POST',
      cache: 'no-store',
      credentials: 'same-origin',
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        expected_revision: poolConfigSnapshot.revision,
        id: editingPresetId,
        name,
        pools
      })
    });
    if (response.status === 409) {
      text('pools-save-message', t('poolsConflict'));
      return;
    }
    if (response.status === 400) {
      text('pools-save-message', t('poolPresetNameRequired'));
      return;
    }
    if (!response.ok) {
      text('pools-save-message', t('errorUnavailable'));
      return;
    }
    const saved = await response.json();
    if (saved && Number.isSafeInteger(saved.revision) && Array.isArray(saved.pools)) {
      poolConfigSnapshot = saved;
      editingPresetId = null;
      editingPresetPools = null;
      poolConfigDirty = false;
      if ($('pool-preset-name')) $('pool-preset-name').value = '';
      text('pools-save-message', t('poolPresetSaved'));
    }
  } catch {
    text('pools-save-message', t('errorUnavailable'));
  } finally {
    poolConfigSaving = false;
    renderPoolConfig();
  }
}

async function activatePoolPreset(id) {
  if (!poolConfigAvailable || !poolConfigSnapshot || poolConfigSaving || !id) return;
  poolConfigSaving = true;
  renderPoolConfig();
  text('pools-presets-message', '');
  try {
    const response = await fetch(`${poolsApiPath}/presets/activate`, {
      method: 'POST',
      cache: 'no-store',
      credentials: 'same-origin',
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        expected_revision: poolConfigSnapshot.revision,
        id
      })
    });
    if (response.status === 409) {
      text('pools-presets-message', t('poolsConflict'));
      return;
    }
    if (!response.ok) {
      text('pools-presets-message', t('errorUnavailable'));
      return;
    }
    const saved = await response.json();
    if (saved && Number.isSafeInteger(saved.revision) && Array.isArray(saved.pools)) {
      poolConfigSnapshot = saved;
      poolConfigDirty = false;
      editingPresetId = null;
      editingPresetPools = null;
      text('pools-presets-message', t('poolPresetActivated'));
    }
  } catch {
    text('pools-presets-message', t('errorUnavailable'));
  } finally {
    poolConfigSaving = false;
    renderPoolConfig();
  }
}

async function deletePoolPreset(preset) {
  if (!poolConfigAvailable || !poolConfigSnapshot || poolConfigSaving || !preset?.id) return;
  if (!window.confirm(t('poolPresetConfirmDelete', { name: preset.name || preset.id }))) return;
  poolConfigSaving = true;
  renderPoolConfig();
  text('pools-presets-message', '');
  try {
    const response = await fetch(`${poolsApiPath}/presets`, {
      method: 'POST',
      cache: 'no-store',
      credentials: 'same-origin',
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        expected_revision: poolConfigSnapshot.revision,
        delete_id: preset.id
      })
    });
    if (response.status === 409) {
      text('pools-presets-message', t('poolsConflict'));
      return;
    }
    if (!response.ok) {
      text('pools-presets-message', t('errorUnavailable'));
      return;
    }
    const saved = await response.json();
    if (saved && Number.isSafeInteger(saved.revision) && Array.isArray(saved.pools)) {
      poolConfigSnapshot = saved;
      if (editingPresetId === preset.id) {
        editingPresetId = null;
        editingPresetPools = null;
      }
      text('pools-presets-message', t('poolPresetDeleted'));
    }
  } catch {
    text('pools-presets-message', t('errorUnavailable'));
  } finally {
    poolConfigSaving = false;
    renderPoolConfig();
  }
}

function bindPoolConfig() {
  const form = $('pools-config-form');
  if (form) {
    form.addEventListener('submit', event => {
      event.preventDefault();
      void savePoolConfig();
    });
  }
  const signIn = $('pools-sign-in-button');
  if (signIn) {
    signIn.addEventListener('click', () => {
      if (typeof triggerSignIn === 'function') void triggerSignIn('pools-auth-message');
      else {
        text('pools-auth-message', '');
        void loadPoolConfig(true);
      }
    });
  }
  const button = $('pools-save-button');
  if (button) {
    button.addEventListener('click', () => {
      void savePoolConfig();
    });
  }
  const presetSaveBtn = $('pools-save-preset-button');
  if (presetSaveBtn) {
    presetSaveBtn.addEventListener('click', () => {
      void savePoolPreset();
    });
  }
  const resetPresetBtn = $('pools-reset-preset-button');
  if (resetPresetBtn) {
    resetPresetBtn.addEventListener('click', () => {
      editingPresetId = null;
      editingPresetPools = null;
      if ($('pool-preset-name')) $('pool-preset-name').value = '';
      renderPoolPresets();
    });
  }
  const templateSelect = $('pool-template-select');
  if (templateSelect) {
    templateSelect.addEventListener('change', () => {
      if (templateSelect.value !== 'custom') applyPoolTemplate();
      else text('pool-template-message', '');
    });
  }
  const templateApply = $('pool-template-apply');
  if (templateApply) {
    templateApply.addEventListener('click', applyPoolTemplate);
  }
  const reconnectBtn = $('pools-reconnect-btn');
  if (reconnectBtn) {
    reconnectBtn.addEventListener('click', () => void reconnectPool());
  }
  const presetApplyBtn = $('pool-active-preset-apply');
  if (presetApplyBtn) {
    presetApplyBtn.addEventListener('click', () => {
      const id = $('pool-active-preset-select')?.value;
      if (id) void activatePoolPreset(id);
    });
  }
  for (let i = 0; i < 3; i++) {
    for (const prefix of ['pool-url', 'pool-worker', 'pool-password']) {
      const input = $(`${prefix}-${i}`);
      if (input) {
        input.addEventListener('input', () => {
          poolConfigDirty = true;
        });
      }
    }
  }
}

let poolReconnecting = false;

async function reconnectPool() {
  if (poolReconnecting) return;
  poolReconnecting = true;
  const btn = $('pools-reconnect-btn');
  if (btn) btn.disabled = true;
  text('pools-reconnect-message', t('poolReconnectingNow'));
  try {
    const response = await fetch(`${poolsApiPath}/reconnect`, {
      method: 'POST',
      cache: 'no-store',
      credentials: 'same-origin',
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: '{}'
    });
    if (response.status === 401 || response.status === 403) {
      text('pools-reconnect-message', t('updateSignInFailed'));
    } else if (!response.ok) {
      text('pools-reconnect-message', t('errorUnavailable'));
    } else {
      text('pools-reconnect-message', t('poolReconnectSent'));
    }
  } catch {
    text('pools-reconnect-message', t('errorUnavailable'));
  } finally {
    poolReconnecting = false;
    if (btn) btn.disabled = false;
  }
}
