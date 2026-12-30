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

function renderOperatingProfiles(widgets, used, unavailable) {
  const readings = widgetReadings(widgets, 'operating-profile');
  if (main.dataset.demoOperating) {
    for (const metric of readings.values()) used.add(metric);
    renderDemoOperating();
    return true;
  }
  return renderProfileReadings(readings, used, unavailable);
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
  return controls || available;
}

const demoOperatingPath = '/api/demo/operating';
let demoOperatingSnapshot;
let demoReading = false;
let demoSending = false;
let demoChange = 0;
let demoApply;

function demoAction() {
  if (demoOperatingSnapshot?.canStart) return 'start';
  if (demoOperatingSnapshot?.canStop) return 'stop';
}

function renderDemoOperating() {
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
    if (select.dataset.profiles !== ids) {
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
  select.value = snapshot?.selected ?? '';
  select.disabled = demoSending || Boolean(demoApply) || !snapshot?.canSelect || !snapshot.profiles.length;
  const button = $('op-apply-profile');
  const action = demoAction();
  button.hidden = !action;
  button.disabled = demoSending || Boolean(demoApply);
  if (action) text('op-apply-profile', t(action === 'start' ? 'profileStart' : 'profileStop'));
  const state = snapshot?.selected ? snapshot.applied === snapshot.selected ? 'profileApplied' : 'profilePending' : '';
  const message = state ? t(state) : '';
  if ($('op-profile-change-status').textContent !== message) text('op-profile-change-status', message);
  renderProfileReadings(readings, new Set(), !snapshot, true);
}

async function demoOperatingRequest(path, body) {
  const options = { cache: 'no-store', signal: AbortSignal.timeout(8000), headers: { Accept: 'application/json' } };
  if (body) {
    options.method = 'POST';
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  const response = await fetch(demoOperatingPath + path, options);
  if (response.status === 409) throw new Error(t('profileConflict'));
  if (!response.ok) throw new Error(t('errorUnavailable'));
  return response.json();
}

async function loadDemoOperating() {
  if (demoReading || demoSending) return;
  demoReading = true;
  const change = demoChange;
  try {
    const snapshot = await demoOperatingRequest('');
    if (change !== demoChange) return;
    demoOperatingSnapshot = snapshot;
    if (demoApply) {
      const confirmed = demoApply.action === 'start'
        ? snapshot.applied === demoApply.profile : snapshot.canStart;
      if (confirmed || Date.now() >= demoApply.deadline) {
        demoApply = undefined;
        text('op-profile-message', confirmed ? '' : t('profileUnconfirmed'));
      }
    }
  } catch {
    if (change !== demoChange) return;
    demoOperatingSnapshot = undefined;
    text('op-profile-message', t('errorUnavailable'));
  } finally {
    demoReading = false;
    if (change === demoChange) renderDemoOperating();
  }
}

async function sendDemoOperating(profile, action) {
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
      await demoOperatingRequest('/apply', body);
      demoApply = { action, profile, deadline: Date.now() + 30000 };
      text('op-profile-message', t('profileAwaitingDevice'));
    } else {
      demoOperatingSnapshot = await demoOperatingRequest('/select', body);
    }
  } catch (error) {
    demoOperatingSnapshot = undefined;
    text('op-profile-message', error.name === 'Error' ? error.message : t('errorUnavailable'));
  } finally {
    demoSending = false;
    renderDemoOperating();
    void loadDemoOperating();
  }
}

function bindDemoOperating() {
  $('op-next-profile').addEventListener('change', event => {
    void sendDemoOperating(event.currentTarget.value);
  });
  $('op-apply-profile').addEventListener('click', () => {
    const action = demoAction();
    if (action) void sendDemoOperating(demoOperatingSnapshot.selected, action);
  });
}

function readPoolRoute(readings, prefix, used) {
  const read = key => unitlessText(readings.get(`${prefix}-${key}`), used);
  return { method: read('method'), endpoint: read('endpoint'), worker: read('worker') };
}

function renderPoolRoute(id, { method, endpoint, worker }, status) {
  const target = $(id);
  target.replaceChildren();
  const title = [status, method].filter(Boolean).join(' · ');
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
  const liveVisible = renderPoolRoute('overview-pool-live', current, status);
  const nextVisible = renderPoolRoute('overview-pool-next', next);
  const available = liveVisible || nextVisible;
  $('overview-pool').hidden = !available;
  $('pools-session').hidden = !liveVisible;
  $('pools-state').hidden = !status;
  $('pools-empty').hidden = available || poolConfigAvailable || unavailable;
  text('pool-endpoint', current.endpoint || '—');
  text('pools-state', status);

  const tbody = $('pools-table');
  tbody.replaceChildren();
  for (const [label, route] of [['poolNow', current], ['poolNextStart', next]]) {
    const fields = Object.values(route);
    if (!fields.some(Boolean)) continue;
    const row = element('tr');
    const title = element('th', '', t(label));
    title.scope = 'row';
    row.append(title);
    for (const field of fields) {
      const cell = element('td');
      cell.append(element('bdi', '', field || '—'));
      row.append(cell);
    }
    tbody.append(row);
  }
  $('pools-details').hidden = !tbody.children.length;
  return available || poolConfigAvailable;
}

const poolsApiPath = '/api/v1/pools';
let poolConfigAvailable = false;
let poolConfigAuthRequired = false;
let poolConfigSnapshot;
let poolConfigReading = false;
let poolConfigSaving = false;
let poolConfigDirty = false;

function renderPoolConfig() {
  const card = $('pools-config-card');
  if (!card) return;
  card.hidden = !poolConfigAvailable;
  if (poolConfigAvailable) $('pools-empty').hidden = true;
  const button = $('pools-save-button');
  if (button) button.disabled = poolConfigSaving || !poolConfigAvailable;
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
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
      headers: { Accept: 'application/json' }
    });
    if (response.status === 401) {
      poolConfigAuthRequired = true;
      return;
    }
    if (!response.ok) return;
    const data = await response.json();
    if (!data || !Number.isSafeInteger(data.revision) || !Array.isArray(data.pools)) return;
    poolConfigAuthRequired = false;
    poolConfigAvailable = true;
    poolConfigSnapshot = data;
    renderPoolConfig();
    if (typeof renderOperatingNavigation === 'function') renderOperatingNavigation();
  } catch {
    // Pool config endpoint is absent in read-only or preview deployments.
  } finally {
    poolConfigReading = false;
  }
}

async function savePoolConfig() {
  if (!poolConfigAvailable || !poolConfigSnapshot || poolConfigSaving) return;
  const existing = Array.isArray(poolConfigSnapshot.pools) ? poolConfigSnapshot.pools : [];
  const pools = [];
  for (let i = 0; i < 3; i++) {
    const url = ($(`pool-url-${i}`)?.value ?? '').trim();
    const worker = ($(`pool-worker-${i}`)?.value ?? '').trim();
    const password = $(`pool-password-${i}`)?.value ?? '';
    if (!url && !worker && !password) continue;
    if (!url || !worker) {
      text('pools-save-message', t('poolsValidationError'));
      return;
    }
    const targetIndex = pools.length;
    const entry = { url, worker };
    if (password !== '') {
      entry.password = password;
    } else if (existing[i]?.password_set && targetIndex === i) {
      // Preserve the stored password only when the pool stays in its original slot.
    } else if (existing[i]?.password_set) {
      // Slot shifted (e.g. an earlier slot was cleared); require an explicit password
      // instead of silently inheriting another slot's stored password.
      text('pools-save-message', t('poolsValidationError'));
      $(`pool-password-${i}`)?.focus();
      return;
    } else {
      entry.password = 'x';
    }
    pools.push(entry);
  }
  if (!pools.length) {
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

function bindPoolConfig() {
  const form = $('pools-config-form');
  if (form) {
    form.addEventListener('submit', event => {
      event.preventDefault();
      void savePoolConfig();
    });
  }
  const button = $('pools-save-button');
  if (button) {
    button.addEventListener('click', () => {
      void savePoolConfig();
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
