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
const operatingSettingsApiPath = '/api/v1/operating/settings';
let demoOperatingSnapshot;
let operatingAuthRequired = false;
let operatingAvailable = false;
let demoReading = false;
let demoSending = false;
let demoChange = 0;
let demoApply;
let operatingSettingsSnapshot = null;
let operatingSettingsReading = false;
let operatingSettingsSaving = false;
let editingProfileOriginalName = null;
let profileEditorOpen = false;
let activeProfilesPanel = 'list';
let editingFreqPresetId = null;
let freqPresetEditorOpen = false;
let powerEventsDraft = null;
let powerEventsDirty = false;
const SCHEDULE_MAX_RULES = 16;
let scheduleDraft = null;
let scheduleDirty = false;

function getFrequencyPresets() {
  const fromSettings = operatingSettingsSnapshot?.settings?.frequency_presets;
  if (Array.isArray(fromSettings)) return fromSettings;
  const fromRoot = operatingSettingsSnapshot?.frequency_presets;
  return Array.isArray(fromRoot) ? fromRoot : [];
}

function getStabilizationPresets() {
  const fromSettings = operatingSettingsSnapshot?.settings?.stabilization_presets;
  if (Array.isArray(fromSettings)) return fromSettings;
  const fromRoot = operatingSettingsSnapshot?.stabilization_presets;
  return Array.isArray(fromRoot) ? fromRoot : [];
}

function getPoolPresetsForProfiles() {
  const fromOp = operatingSettingsSnapshot?.pool_presets;
  if (Array.isArray(fromOp) && fromOp.length > 0) return fromOp;
  const fromPools = poolConfigSnapshot?.presets;
  if (Array.isArray(fromPools)) {
    return fromPools.map(p => ({
      id: p.id,
      name: p.name || p.id,
      primary_url: Array.isArray(p.pools) && p.pools[0]?.url ? p.pools[0].url : '',
      active: Boolean(poolConfigSnapshot?.active_preset_id && poolConfigSnapshot.active_preset_id === p.id)
    }));
  }
  return Array.isArray(fromOp) ? fromOp : [];
}

function makeComposablePresetId(prefix, name, existingIds) {
  const slug = String(name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28) || 'preset';
  const taken = new Set(existingIds || []);
  let candidate = `${prefix}-${slug}`;
  if (!taken.has(candidate)) return candidate;
  for (let i = 2; i < 1000; i++) {
    candidate = `${prefix}-${slug}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${prefix}-${Date.now()}`;
}

function formatStabConfigSummary(cfg) {
  if (!cfg || typeof cfg !== 'object') return t('profileCardStabDefault');
  if (cfg.enabled === false) return t('profileCardStabDisabled');
  const rec = Number.isFinite(Number(cfg.recover_below_c)) ? Math.round(Number(cfg.recover_below_c)) : 80;
  const thr = Number.isFinite(Number(cfg.throttle_from_c)) ? Math.round(Number(cfg.throttle_from_c)) : 85;
  const fast = Number.isFinite(Number(cfg.fast_throttle_from_c)) ? Math.round(Number(cfg.fast_throttle_from_c)) : 90;
  const hasBoardLadders = cfg.board_overrides && typeof cfg.board_overrides === 'object'
    && Object.keys(cfg.board_overrides).length > 0;
  const hasGlobalLadder = Array.isArray(cfg.safe_frequencies_mhz) && cfg.safe_frequencies_mhz.length > 0;
  const base = `${displayValue(rec)}/${displayValue(thr)}/${displayValue(fast)} °C`;
  if (hasBoardLadders) return `${base} · ${t('profileCardStabBoardLadder')}`;
  if (hasGlobalLadder) return `${base} · ${t('profileCardStabTemplateLadder')}`;
  return base;
}

function setProfilesPanel(panel) {
  activeProfilesPanel = panel === 'freq-presets' ? 'freq-presets' : 'list';
  renderProfilesPanelTabs();
}

function renderProfilesPanelTabs() {
  const listPanel = $('profiles-tab-list');
  const fpPanel = $('profiles-tab-freq-presets');
  const isProfilesView = main?.dataset?.view === 'profiles';
  const showFreqPresets = activeProfilesPanel === 'freq-presets';
  if (listPanel) listPanel.hidden = showFreqPresets;
  if (fpPanel) fpPanel.hidden = !showFreqPresets;
  const tabProfiles = $('tab-profiles');
  const tabFreq = $('tab-freq-presets');
  if (tabProfiles && tabFreq && isProfilesView) {
    tabProfiles.classList.toggle('active', !showFreqPresets);
    tabFreq.classList.toggle('active', showFreqPresets);
    if (showFreqPresets) {
      tabProfiles.removeAttribute('aria-current');
      tabFreq.setAttribute('aria-current', 'page');
    } else {
      tabProfiles.setAttribute('aria-current', 'page');
      tabFreq.removeAttribute('aria-current');
    }
  }
}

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
  renderOperatingSettings();
  renderOverviewQuickControls();
  if (typeof renderConnection === 'function') renderConnection();
}

function summarizeTemplateOverrides(template, voltageAvailable) {
  const chips = [];
  if (Number.isFinite(Number(template.frequency_mhz))) {
    chips.push(`${displayValue(Number(template.frequency_mhz))} MHz`);
  }
  const boardMhz = Array.isArray(template.board_mhz) ? template.board_mhz : [];
  const chipMhz = Array.isArray(template.chip_mhz) ? template.chip_mhz : [];
  for (let b = 0; b < 3; b++) {
    const bVal = boardMhz[b];
    if (bVal != null && Number.isFinite(Number(bVal)) && Number(bVal) !== Number(template.frequency_mhz)) {
      chips.push(t('profileBoardOverrideChip', { board: String(b + 1), mhz: displayValue(Number(bVal)) }));
    }
    const row = Array.isArray(chipMhz[b]) ? chipMhz[b] : [];
    for (let c = 0; c < 3; c++) {
      const cVal = row[c];
      if (cVal != null && Number.isFinite(Number(cVal))) {
        chips.push(t('profileChipOverrideChip', {
          board: String(b + 1),
          chip: String(c + 1),
          mhz: displayValue(Number(cVal))
        }));
      }
    }
  }
  if (template.fan_percent != null && Number.isFinite(Number(template.fan_percent))) {
    chips.push(t('profileFanOverrideChip', { percent: displayValue(Number(template.fan_percent)) }));
  }
  if (voltageAvailable && template.voltage_mv != null && Number.isFinite(Number(template.voltage_mv))) {
    chips.push(`${displayValue(Number(template.voltage_mv))} mV`);
  }
  return chips;
}

function updateProfileEditorPlaceholders() {
  const baseVal = ($('profile-edit-freq')?.value ?? '').trim() || '700';
  for (let b = 0; b < 3; b++) {
    const boardInput = $(`profile-edit-board-${b}`);
    if (boardInput) boardInput.placeholder = baseVal;
    const effectiveBoard = (boardInput?.value ?? '').trim() || baseVal;
    for (let c = 0; c < 3; c++) {
      const chipInput = $(`profile-edit-chip-${b}-${c}`);
      if (chipInput) chipInput.placeholder = effectiveBoard;
    }
  }
}

function populateProfileEditorEntitySelects(template = null) {
  const freqSelect = $('profile-edit-freq-preset');
  if (freqSelect) {
    const freqPresets = getFrequencyPresets();
    freqSelect.replaceChildren(new Option(t('profileEntityFreqCustomOpt'), ''));
    for (const fp of freqPresets) {
      freqSelect.append(new Option(`${fp.name} (${displayValue(Number(fp.frequency_mhz ?? 0))} MHz)`, fp.id));
    }
    const chosenFp = template?.frequency_preset_id || '';
    if (chosenFp && !freqPresets.some(fp => fp.id === chosenFp)) {
      freqSelect.append(new Option(chosenFp, chosenFp));
    }
    freqSelect.value = chosenFp;
  }

  const poolSelect = $('profile-edit-pool-preset');
  if (poolSelect) {
    const poolPresets = getPoolPresetsForProfiles();
    poolSelect.replaceChildren(new Option(t('profileEntityPoolCurrentOpt'), ''));
    for (const pp of poolPresets) {
      const urlClean = pp.primary_url ? ` — ${String(pp.primary_url).replace(/^(?:stratum\+(?:tcp|ssl)|wss?):\/\//i, '')}` : '';
      poolSelect.append(new Option(`${pp.name}${urlClean}`, pp.id));
    }
    const chosenPp = template?.pool_preset_id || '';
    if (chosenPp && !poolPresets.some(pp => pp.id === chosenPp)) {
      poolSelect.append(new Option(chosenPp, chosenPp));
    }
    poolSelect.value = chosenPp;
  }

  const stabSelect = $('profile-edit-stab-preset');
  if (stabSelect) {
    const stabPresets = getStabilizationPresets();
    stabSelect.replaceChildren(new Option(t('profileEntityStabCustomOpt'), ''));
    for (const sp of stabPresets) {
      stabSelect.append(new Option(`${sp.name} (${formatStabConfigSummary(sp.config)})`, sp.id));
    }
    const chosenSp = template?.stabilization_preset_id || '';
    if (chosenSp && !stabPresets.some(sp => sp.id === chosenSp)) {
      stabSelect.append(new Option(chosenSp, chosenSp));
    }
    stabSelect.value = chosenSp;
  }
  updateProfileEditorEntityPreviews(template);
}

function updateProfileEditorEntityPreviews(template = null) {
  const freqSelect = $('profile-edit-freq-preset');
  const freqPreview = $('profile-edit-freq-preview');
  const freqPreviewChips = $('profile-edit-freq-preview-chips');
  const customFreqWrap = $('profile-edit-custom-freq-fields');
  const freqId = freqSelect?.value || '';
  const selectedFp = freqId ? getFrequencyPresets().find(fp => fp.id === freqId) : null;

  if (freqPreview) freqPreview.hidden = !selectedFp;
  if (customFreqWrap) customFreqWrap.hidden = Boolean(selectedFp);
  if (selectedFp && freqPreviewChips) {
    freqPreviewChips.replaceChildren();
    const chips = summarizeTemplateOverrides(selectedFp, operatingSettingsSnapshot?.voltage_available === true);
    for (const label of chips) {
      freqPreviewChips.append(element('span', 'profile-meta-chip tabular-nums', label));
    }
  }

  const stabSelect = $('profile-edit-stab-preset');
  const stabSummary = $('profile-edit-stab-summary');
  if (stabSummary) {
    const stabId = stabSelect?.value || '';
    const selectedSp = stabId ? getStabilizationPresets().find(sp => sp.id === stabId) : null;
    if (selectedSp) {
      stabSummary.textContent = `${selectedSp.name}: ${formatStabConfigSummary(selectedSp.config)}`;
    } else if (template?.stabilization) {
      stabSummary.textContent = `${t('profileEntityStabCustomOpt')}: ${formatStabConfigSummary(template.stabilization)}`;
    } else {
      stabSummary.textContent = t('profileEntityStabCustomHint');
    }
  }
}

function copyFreqSourceToProfileInputs(src) {
  const baseFreq = src && Number.isFinite(Number(src.frequency_mhz)) ? Number(src.frequency_mhz) : 700;
  if ($('profile-edit-freq')) $('profile-edit-freq').value = String(baseFreq);
  if ($('profile-edit-freq-range')) $('profile-edit-freq-range').value = String(Math.max(400, Math.min(894, baseFreq)));

  const boardMhz = Array.isArray(src?.board_mhz) ? src.board_mhz : [null, null, null];
  const chipMhz = Array.isArray(src?.chip_mhz) ? src.chip_mhz : [];
  for (let b = 0; b < 3; b++) {
    const bInput = $(`profile-edit-board-${b}`);
    if (bInput) bInput.value = boardMhz[b] != null ? String(boardMhz[b]) : '';
    const row = Array.isArray(chipMhz[b]) ? chipMhz[b] : [];
    for (let c = 0; c < 3; c++) {
      const cInput = $(`profile-edit-chip-${b}-${c}`);
      if (cInput) cInput.value = row[c] != null ? String(row[c]) : '';
    }
  }
  updateProfileEditorPlaceholders();

  const fanAuto = $('profile-edit-fan-auto');
  const fanPct = $('profile-edit-fan-percent');
  const hasFan = src?.fan_percent != null && Number.isFinite(Number(src.fan_percent));
  if (fanAuto) fanAuto.checked = !hasFan;
  if (fanPct) {
    fanPct.value = hasFan ? String(src.fan_percent) : '80';
    fanPct.disabled = !hasFan;
  }

  const voltRow = $('profile-edit-voltage-row');
  const voltAuto = $('profile-edit-voltage-auto');
  const voltMv = $('profile-edit-voltage-mv');
  const voltAvail = operatingSettingsSnapshot?.voltage_available === true;
  if (voltRow) voltRow.hidden = !voltAvail;
  const hasVolt = voltAvail && src?.voltage_mv != null && Number.isFinite(Number(src.voltage_mv));
  if (voltAuto) voltAuto.checked = !hasVolt;
  if (voltMv) {
    voltMv.value = hasVolt ? String(src.voltage_mv) : '750';
    voltMv.disabled = !hasVolt;
  }
}

function openProfileEditor(template = null, isCopy = false) {
  const card = $('profile-editor-card');
  if (!card || !operatingSettingsSnapshot) return;
  profileEditorOpen = true;
  editingProfileOriginalName = template && !isCopy ? template.name : null;

  const titleKey = !template
    ? 'profileEditorNewTitle'
    : isCopy ? 'profileEditorCopyTitle' : 'profileEditorEditTitle';
  if ($('profile-editor-title')) text('profile-editor-title', t(titleKey));

  const nameInput = $('profile-edit-name');
  if (nameInput) {
    if (!template) nameInput.value = '';
    else if (isCopy) nameInput.value = `${template.name} (${t('profileCopySuffix')})`.slice(0, 64);
    else nameInput.value = template.name;
  }
  if ($('profile-edit-save-preset-name')) $('profile-edit-save-preset-name').value = '';

  copyFreqSourceToProfileInputs(template);
  populateProfileEditorEntitySelects(template);

  if ($('profile-editor-message')) text('profile-editor-message', '');
  card.hidden = false;
  card.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  nameInput?.focus?.({ preventScroll: true });
}

function closeProfileEditor() {
  profileEditorOpen = false;
  editingProfileOriginalName = null;
  const card = $('profile-editor-card');
  if (card) card.hidden = true;
  if ($('profile-editor-message')) text('profile-editor-message', '');
}

function buildPowerEventsDraft(settings) {
  const stopped = settings?.on_mining_stopped && typeof settings.on_mining_stopped === 'object'
    ? settings.on_mining_stopped : {};
  return {
    boot_autostart: Boolean(settings?.boot_autostart),
    stop_enabled: Boolean(stopped.enabled),
    stop_profile: typeof stopped.profile === 'string' ? stopped.profile : ''
  };
}

function renderPowerEventsCard() {
  const card = $('profiles-power-events-card');
  const snapshot = operatingSettingsSnapshot;
  if (!card) return;
  if (!snapshot || main.dataset.demoOperating) {
    card.hidden = true;
    return;
  }
  const settings = snapshot.settings || {};
  const templates = Array.isArray(settings.templates) ? settings.templates : [];
  const busy = operatingSettingsSaving || demoSending || Boolean(demoApply);
  if (!powerEventsDraft || !powerEventsDirty) {
    powerEventsDraft = buildPowerEventsDraft(settings);
  }
  card.hidden = false;

  const autostartInput = $('op-boot-autostart');
  if (autostartInput) {
    autostartInput.checked = Boolean(powerEventsDraft.boot_autostart);
    autostartInput.disabled = busy;
  }
  const stopEnabled = $('profiles-stop-enabled');
  const stopProfile = $('profiles-stop-profile');
  if (stopEnabled) {
    stopEnabled.checked = Boolean(powerEventsDraft.stop_enabled);
    stopEnabled.disabled = busy;
  }
  if (stopProfile) {
    stopProfile.replaceChildren();
    for (const tpl of templates) {
      stopProfile.append(new Option(tpl.name, tpl.name));
    }
    const chosen = powerEventsDraft.stop_profile || settings.selected || templates[0]?.name || '';
    if (chosen && !templates.some(tpl => tpl.name === chosen)) {
      stopProfile.append(new Option(chosen, chosen));
    }
    stopProfile.value = chosen;
    powerEventsDraft.stop_profile = stopProfile.value;
    stopProfile.disabled = busy || !powerEventsDraft.stop_enabled || templates.length === 0;
  }
  const saveBtn = $('profiles-power-save-btn');
  if (saveBtn) saveBtn.disabled = busy;
}

async function savePowerEvents() {
  if (!operatingSettingsSnapshot || operatingSettingsSaving) return;
  if (!powerEventsDraft) powerEventsDraft = buildPowerEventsDraft(operatingSettingsSnapshot.settings);
  const templates = Array.isArray(operatingSettingsSnapshot.settings?.templates)
    ? operatingSettingsSnapshot.settings.templates : [];
  const names = new Set(templates.map(tpl => tpl.name));
  if (powerEventsDraft.stop_enabled && (!powerEventsDraft.stop_profile || !names.has(powerEventsDraft.stop_profile))) {
    text('profiles-power-message', t('scheduleErrStopProfile'));
    return;
  }
  const nextSettings = {
    ...operatingSettingsSnapshot.settings,
    boot_autostart: Boolean(powerEventsDraft.boot_autostart),
    on_mining_stopped: {
      enabled: Boolean(powerEventsDraft.stop_enabled),
      profile: powerEventsDraft.stop_profile || null
    }
  };
  const ok = await saveOperatingSettings(nextSettings, 'profiles-power-message', 'profilesPowerSaved', false);
  if (ok) {
    powerEventsDirty = false;
    powerEventsDraft = buildPowerEventsDraft(operatingSettingsSnapshot.settings);
    renderPowerEventsCard();
  }
}

function updateFreqPresetEditorPlaceholders() {
  const baseVal = ($('freq-preset-edit-freq')?.value ?? '').trim() || '700';
  for (let b = 0; b < 3; b++) {
    const boardInput = $(`freq-preset-board-${b}`);
    if (boardInput) boardInput.placeholder = baseVal;
    const effectiveBoard = (boardInput?.value ?? '').trim() || baseVal;
    for (let c = 0; c < 3; c++) {
      const chipInput = $(`freq-preset-chip-${b}-${c}`);
      if (chipInput) chipInput.placeholder = effectiveBoard;
    }
  }
}

function openFreqPresetEditor(preset = null, isCopy = false) {
  const card = $('freq-preset-editor-card');
  if (!card || !operatingSettingsSnapshot) return;
  freqPresetEditorOpen = true;
  editingFreqPresetId = preset && !isCopy ? preset.id : null;

  const titleKey = !preset
    ? 'freqPresetEditorNewTitle'
    : isCopy ? 'freqPresetEditorCopyTitle' : 'freqPresetEditorEditTitle';
  if ($('freq-preset-editor-title')) text('freq-preset-editor-title', t(titleKey));

  const nameInput = $('freq-preset-edit-name');
  if (nameInput) {
    if (!preset) nameInput.value = '';
    else if (isCopy) nameInput.value = `${preset.name} (${t('profileCopySuffix')})`.slice(0, 64);
    else nameInput.value = preset.name;
  }

  const baseFreq = preset && Number.isFinite(Number(preset.frequency_mhz)) ? Number(preset.frequency_mhz) : 700;
  if ($('freq-preset-edit-freq')) $('freq-preset-edit-freq').value = String(baseFreq);
  if ($('freq-preset-edit-freq-range')) $('freq-preset-edit-freq-range').value = String(Math.max(400, Math.min(894, baseFreq)));

  const boardMhz = Array.isArray(preset?.board_mhz) ? preset.board_mhz : [null, null, null];
  const chipMhz = Array.isArray(preset?.chip_mhz) ? preset.chip_mhz : [];
  for (let b = 0; b < 3; b++) {
    const bInput = $(`freq-preset-board-${b}`);
    if (bInput) bInput.value = boardMhz[b] != null ? String(boardMhz[b]) : '';
    const row = Array.isArray(chipMhz[b]) ? chipMhz[b] : [];
    for (let c = 0; c < 3; c++) {
      const cInput = $(`freq-preset-chip-${b}-${c}`);
      if (cInput) cInput.value = row[c] != null ? String(row[c]) : '';
    }
  }
  updateFreqPresetEditorPlaceholders();

  const fanAuto = $('freq-preset-fan-auto');
  const fanPct = $('freq-preset-fan-percent');
  const hasFan = preset?.fan_percent != null && Number.isFinite(Number(preset.fan_percent));
  if (fanAuto) fanAuto.checked = !hasFan;
  if (fanPct) {
    fanPct.value = hasFan ? String(preset.fan_percent) : '80';
    fanPct.disabled = !hasFan;
  }

  const voltRow = $('freq-preset-voltage-row');
  const voltAuto = $('freq-preset-voltage-auto');
  const voltMv = $('freq-preset-voltage-mv');
  const voltAvail = operatingSettingsSnapshot.voltage_available === true;
  if (voltRow) voltRow.hidden = !voltAvail;
  const hasVolt = voltAvail && preset?.voltage_mv != null && Number.isFinite(Number(preset.voltage_mv));
  if (voltAuto) voltAuto.checked = !hasVolt;
  if (voltMv) {
    voltMv.value = hasVolt ? String(preset.voltage_mv) : '750';
    voltMv.disabled = !hasVolt;
  }

  if ($('freq-preset-editor-message')) text('freq-preset-editor-message', '');
  card.hidden = false;
  card.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  nameInput?.focus?.({ preventScroll: true });
}

function closeFreqPresetEditor() {
  freqPresetEditorOpen = false;
  editingFreqPresetId = null;
  const card = $('freq-preset-editor-card');
  if (card) card.hidden = true;
  if ($('freq-preset-editor-message')) text('freq-preset-editor-message', '');
}

function renderFrequencyPresets() {
  const list = $('freq-presets-list');
  const empty = $('freq-presets-empty');
  const newBtn = $('freq-preset-new-btn');
  const editorCard = $('freq-preset-editor-card');
  const snapshot = operatingSettingsSnapshot;
  if (!list) return;
  if (!snapshot || main.dataset.demoOperating) {
    list.replaceChildren();
    if (empty) empty.hidden = false;
    if (editorCard && !freqPresetEditorOpen) editorCard.hidden = true;
    return;
  }

  const busy = operatingSettingsSaving || demoSending || Boolean(demoApply);
  const presets = getFrequencyPresets();
  const templates = Array.isArray(snapshot.settings?.templates) ? snapshot.settings.templates : [];
  if (newBtn) newBtn.disabled = busy;
  if (editorCard) {
    editorCard.hidden = !freqPresetEditorOpen;
    const saveBtn = $('freq-preset-save');
    if (saveBtn) saveBtn.disabled = busy;
  }
  if (empty) empty.hidden = presets.length > 0;
  list.replaceChildren();

  for (const fp of presets) {
    const usedBy = templates.filter(tpl => tpl.frequency_preset_id === fp.id).map(tpl => tpl.name);
    const row = element('li', 'profile-list-row profile-editor-row');
    const head = element('div', 'profile-list-description');
    head.append(element('bdi', 'profile-list-name', fp.name));
    if (usedBy.length > 0) {
      head.append(element('span', 'tag tag-accent', t('freqPresetUsedBy', { profiles: usedBy.join(', ') })));
    } else {
      head.append(element('span', 'tag', t('freqPresetUnused')));
    }
    row.append(head);

    const chips = summarizeTemplateOverrides(fp, snapshot.voltage_available === true);
    if (chips.length) {
      const chipWrap = element('div', 'profile-meta-chips');
      for (const label of chips) {
        chipWrap.append(element('span', 'profile-meta-chip tabular-nums', label));
      }
      row.append(chipWrap);
    }

    const actions = element('div', 'profile-card-actions');
    const editBtn = element('button', 'secondary-button btn-sm', t('profileEditAction'));
    editBtn.type = 'button';
    editBtn.disabled = busy;
    editBtn.addEventListener('click', () => openFreqPresetEditor(fp, false));

    const copyBtn = element('button', 'secondary-button btn-sm', t('profileCopyAction'));
    copyBtn.type = 'button';
    copyBtn.disabled = busy;
    copyBtn.addEventListener('click', () => openFreqPresetEditor(fp, true));

    const delBtn = element('button', 'secondary-button btn-sm danger-button', t('profileDeleteAction'));
    delBtn.type = 'button';
    delBtn.disabled = busy;
    delBtn.addEventListener('click', () => void deleteFrequencyPreset(fp));

    actions.append(editBtn, copyBtn, delBtn);
    row.append(actions);
    list.append(row);
  }
}

function readFreqInputs(prefix, msgId) {
  const freqEl = $(prefix === 'freq-preset' ? 'freq-preset-edit-freq' : `${prefix}-freq`);
  const freqRaw = Number(freqEl?.value);
  if (!Number.isInteger(freqRaw) || freqRaw < 400 || freqRaw > 894) {
    text(msgId, t('profileEditorFreqRange'));
    return null;
  }
  const boardMhz = [null, null, null];
  const chipMhz = [[null, null, null], [null, null, null], [null, null, null]];
  for (let b = 0; b < 3; b++) {
    const bStr = ($(`${prefix}-board-${b}`)?.value ?? '').trim();
    if (bStr !== '') {
      const val = Number(bStr);
      if (!Number.isInteger(val) || val < 400 || val > 894) {
        text(msgId, t('profileEditorFreqRange'));
        return null;
      }
      boardMhz[b] = val;
    }
    for (let c = 0; c < 3; c++) {
      const cStr = ($(`${prefix}-chip-${b}-${c}`)?.value ?? '').trim();
      if (cStr !== '') {
        const val = Number(cStr);
        if (!Number.isInteger(val) || val < 400 || val > 894) {
          text(msgId, t('profileEditorFreqRange'));
          return null;
        }
        chipMhz[b][c] = val;
      }
    }
  }
  let fanPercent = null;
  if ($(`${prefix}-fan-auto`) && !$(`${prefix}-fan-auto`).checked) {
    const fanVal = Number($(`${prefix}-fan-percent`)?.value);
    if (!Number.isInteger(fanVal) || fanVal < 30 || fanVal > 100) {
      text(msgId, t('profileEditorFanRange'));
      return null;
    }
    fanPercent = fanVal;
  }
  let voltageMv = null;
  if (operatingSettingsSnapshot?.voltage_available === true
      && $(`${prefix}-voltage-auto`) && !$(`${prefix}-voltage-auto`).checked) {
    const voltVal = Number($(`${prefix}-voltage-mv`)?.value);
    if (!Number.isInteger(voltVal) || voltVal < 400 || voltVal > 1500) {
      text(msgId, t('profileEditorVoltageRange'));
      return null;
    }
    voltageMv = voltVal;
  }
  return {
    frequency_mhz: freqRaw,
    board_mhz: boardMhz,
    chip_mhz: chipMhz,
    fan_percent: fanPercent,
    voltage_mv: voltageMv
  };
}

async function saveFreqPresetFromEditor() {
  if (!operatingSettingsSnapshot || operatingSettingsSaving) return;
  const name = ($('freq-preset-edit-name')?.value ?? '').trim();
  if (!name || name.length > 64) {
    text('freq-preset-editor-message', t('freqPresetNameRequired'));
    return;
  }
  const freqFields = readFreqInputs('freq-preset', 'freq-preset-editor-message');
  if (!freqFields) return;

  const existing = getFrequencyPresets();
  const duplicate = existing.some(item => item.name === name && item.id !== editingFreqPresetId);
  if (duplicate) {
    text('freq-preset-editor-message', t('freqPresetDuplicateName'));
    return;
  }
  const id = editingFreqPresetId || makeComposablePresetId('freq', name, existing.map(item => item.id));
  const nextPreset = {
    id,
    name,
    frequency_mhz: freqFields.frequency_mhz,
    board_mhz: freqFields.board_mhz,
    chip_mhz: freqFields.chip_mhz,
    fan_percent: freqFields.fan_percent,
    voltage_mv: operatingSettingsSnapshot.voltage_available === true ? freqFields.voltage_mv : null
  };
  const nextPresets = editingFreqPresetId
    ? existing.map(item => item.id === editingFreqPresetId ? nextPreset : item)
    : [...existing, nextPreset];
  const templates = Array.isArray(operatingSettingsSnapshot.settings?.templates)
    ? operatingSettingsSnapshot.settings.templates : [];
  const nextTemplates = templates.map(tpl => {
    if (tpl.frequency_preset_id !== id) return tpl;
    const updated = {
      ...tpl,
      frequency_mhz: nextPreset.frequency_mhz,
      board_mhz: nextPreset.board_mhz,
      chip_mhz: nextPreset.chip_mhz,
      fan_percent: nextPreset.fan_percent
    };
    if (operatingSettingsSnapshot.voltage_available === true) {
      updated.voltage_mv = nextPreset.voltage_mv;
    }
    return updated;
  });

  const nextSettings = {
    ...operatingSettingsSnapshot.settings,
    frequency_presets: nextPresets,
    templates: nextTemplates
  };
  const ok = await saveOperatingSettings(nextSettings, 'freq-preset-editor-message', 'freqPresetSaved', false);
  if (ok) {
    closeFreqPresetEditor();
    if ($('freq-presets-message')) text('freq-presets-message', t('freqPresetSaved'));
  }
}

async function deleteFrequencyPreset(preset) {
  if (!operatingSettingsSnapshot || operatingSettingsSaving || !preset) return;
  if (!window.confirm(t('freqPresetConfirmDelete', { name: preset.name }))) return;
  const nextPresets = getFrequencyPresets().filter(item => item.id !== preset.id);
  const templates = Array.isArray(operatingSettingsSnapshot.settings?.templates)
    ? operatingSettingsSnapshot.settings.templates : [];
  const nextTemplates = templates.map(tpl => (
    tpl.frequency_preset_id === preset.id ? { ...tpl, frequency_preset_id: null } : tpl
  ));
  if (editingFreqPresetId === preset.id) closeFreqPresetEditor();
  const nextSettings = {
    ...operatingSettingsSnapshot.settings,
    frequency_presets: nextPresets,
    templates: nextTemplates
  };
  await saveOperatingSettings(nextSettings, 'freq-presets-message', 'freqPresetDeleted', false);
}

async function saveCurrentProfileFreqsAsPreset() {
  if (!operatingSettingsSnapshot || operatingSettingsSaving) return;
  const freqFields = readFreqInputs('profile-edit', 'profile-editor-message');
  if (!freqFields) return;
  const rawName = ($('profile-edit-save-preset-name')?.value ?? '').trim()
    || `${($('profile-edit-name')?.value ?? '').trim() || 'Preset'} ${freqFields.frequency_mhz} MHz`.slice(0, 64);
  const existing = getFrequencyPresets();
  if (existing.some(item => item.name === rawName)) {
    text('profile-editor-message', t('freqPresetDuplicateName'));
    return;
  }
  const id = makeComposablePresetId('freq', rawName, existing.map(item => item.id));
  const nextPreset = {
    id,
    name: rawName,
    frequency_mhz: freqFields.frequency_mhz,
    board_mhz: freqFields.board_mhz,
    chip_mhz: freqFields.chip_mhz,
    fan_percent: freqFields.fan_percent,
    voltage_mv: operatingSettingsSnapshot.voltage_available === true ? freqFields.voltage_mv : null
  };
  const nextSettings = {
    ...operatingSettingsSnapshot.settings,
    frequency_presets: [...existing, nextPreset]
  };
  const ok = await saveOperatingSettings(nextSettings, 'profile-editor-message', 'freqPresetSaved', false);
  if (ok) {
    if ($('profile-edit-save-preset-name')) $('profile-edit-save-preset-name').value = '';
    const existingTpl = editingProfileOriginalName
      ? (operatingSettingsSnapshot.settings?.templates || []).find(item => item.name === editingProfileOriginalName)
      : null;
    populateProfileEditorEntitySelects({ ...(existingTpl || {}), frequency_preset_id: id });
    if ($('profile-edit-freq-preset')) $('profile-edit-freq-preset').value = id;
    updateProfileEditorEntityPreviews(existingTpl);
  }
}

function renderOperatingSettings() {
  const newBtn = $('op-new-profile-btn');
  const miningHint = $('op-mining-hint');
  const editorCard = $('profile-editor-card');
  const snapshot = operatingSettingsSnapshot;

  renderProfilesPanelTabs();

  if (!snapshot || main.dataset.demoOperating) {
    if (newBtn) newBtn.hidden = true;
    if (miningHint) miningHint.hidden = true;
    if (editorCard && !profileEditorOpen) editorCard.hidden = true;
    renderPowerEventsCard();
    renderFrequencyPresets();
    return;
  }

  const settings = snapshot.settings || {};
  const templates = Array.isArray(settings.templates) ? settings.templates : [];
  const freqPresets = getFrequencyPresets();
  const poolPresets = getPoolPresetsForProfiles();
  const stabPresets = getStabilizationPresets();
  const selectedName = settings.selected ?? null;
  const liveState = demoOperatingSnapshot?.state || snapshot.state || lastTelemetryState;
  const busy = operatingSettingsSaving || demoSending || Boolean(demoApply);

  if (miningHint) miningHint.hidden = liveState !== 'mining';
  if (newBtn) {
    newBtn.hidden = false;
    newBtn.disabled = busy;
  }
  if (editorCard) {
    editorCard.hidden = !profileEditorOpen;
    const saveBtn = $('profile-edit-save');
    if (saveBtn) saveBtn.disabled = busy;
  }

  const list = $('op-profile-list');
  const workspace = $('op-profile-workspace');
  if (!list || !workspace) return;
  workspace.hidden = templates.length === 0;
  list.replaceChildren();

  for (const tpl of templates) {
    const isSelected = Boolean(selectedName && tpl.name === selectedName);
    const tplId = snapshot.profile_ids?.[tpl.name];
    const isApplied = Boolean(tplId && demoOperatingSnapshot?.applied && demoOperatingSnapshot.applied === tplId);

    const row = element('li', isSelected ? 'profile-list-row profile-editor-row is-selected' : 'profile-list-row profile-editor-row');
    const head = element('div', 'profile-list-description');
    head.append(element('bdi', 'profile-list-name', tpl.name));
    if (isApplied) head.append(element('span', 'tag tag-good', t('profileActiveBadge')));
    if (isSelected) head.append(element('span', 'tag tag-accent', t('profileSelected')));
    row.append(head);

    // Explicit 3-entity links strip: Frequencies, Pool, Thermal Protection
    const entityWrap = element('div', 'profile-entity-links');

    // 1. Frequencies entity chip
    const boundFp = tpl.frequency_preset_id
      ? freqPresets.find(fp => fp.id === tpl.frequency_preset_id) : null;
    const freqChips = summarizeTemplateOverrides(boundFp || tpl, snapshot.voltage_available === true);
    const freqText = boundFp
      ? `⚡ ${t('profileCardFreqPreset', { name: boundFp.name })}${freqChips.length ? ` · ${freqChips.join(' · ')}` : ''}`
      : `⚡ ${t('profileCardFreqCustom')}${freqChips.length ? ` · ${freqChips.join(' · ')}` : ''}`;
    if (boundFp) {
      const fpBtn = element('button', 'profile-entity-chip is-linked tabular-nums', freqText);
      fpBtn.type = 'button';
      fpBtn.addEventListener('click', () => {
        setProfilesPanel('freq-presets');
        openFreqPresetEditor(boundFp, false);
      });
      entityWrap.append(fpBtn);
    } else {
      entityWrap.append(element('span', 'profile-entity-chip tabular-nums', freqText));
    }

    // 2. Pool entity chip
    const boundPp = tpl.pool_preset_id
      ? poolPresets.find(pp => pp.id === tpl.pool_preset_id) : null;
    const poolLink = element('a', boundPp ? 'profile-entity-chip is-linked' : 'profile-entity-chip is-muted',
      boundPp ? `🌐 ${t('profileCardPoolBound', { name: boundPp.name })}` : `🌐 ${t('profileCardPoolCurrent')}`);
    poolLink.href = '/overview/pools';
    poolLink.dataset.goto = 'pools';
    entityWrap.append(poolLink);

    // 3. Thermal Protection entity chip
    const boundSp = tpl.stabilization_preset_id
      ? stabPresets.find(sp => sp.id === tpl.stabilization_preset_id) : null;
    const stabText = boundSp
      ? `🛡️ ${t('profileCardStabBound', { name: boundSp.name })} · ${formatStabConfigSummary(boundSp.config)}`
      : `🛡️ ${t('profileCardStabCustom', { summary: formatStabConfigSummary(tpl.stabilization) })}`;
    const stabDisabled = !boundSp && tpl.stabilization?.enabled === false;
    const stabLink = element('a', boundSp ? 'profile-entity-chip is-linked' : stabDisabled ? 'profile-entity-chip is-muted' : 'profile-entity-chip', stabText);
    stabLink.href = '/overview/stabilization';
    stabLink.dataset.goto = 'stabilization';
    stabLink.dataset.stabProfile = tpl.name;
    entityWrap.append(stabLink);

    row.append(entityWrap);

    const actions = element('div', 'profile-card-actions');
    if (isSelected) {
      const selectedPill = element('span', 'tag tag-good profile-selected-pill', t('profileSelected'));
      actions.append(selectedPill);
    } else {
      const selectBtn = element('button', 'secondary-button btn-sm', t('profileSelectAction'));
      selectBtn.type = 'button';
      selectBtn.disabled = busy;
      selectBtn.addEventListener('click', () => void selectProfileTemplate(tpl.name));
      actions.append(selectBtn);
    }

    const editBtn = element('button', 'secondary-button btn-sm', t('profileEditAction'));
    editBtn.type = 'button';
    editBtn.disabled = busy;
    editBtn.addEventListener('click', () => openProfileEditor(tpl, false));

    const copyBtn = element('button', 'secondary-button btn-sm', t('profileCopyAction'));
    copyBtn.type = 'button';
    copyBtn.disabled = busy;
    copyBtn.addEventListener('click', () => openProfileEditor(tpl, true));

    const delBtn = element('button', 'secondary-button btn-sm danger-button', t('profileDeleteAction'));
    delBtn.type = 'button';
    delBtn.disabled = busy || templates.length <= 1;
    if (templates.length <= 1) delBtn.title = t('profileDeleteLastHint');
    delBtn.addEventListener('click', () => void deleteProfileTemplate(tpl.name));

    actions.append(editBtn, copyBtn, delBtn);

    row.append(actions);
    list.append(row);
  }

  renderPowerEventsCard();
  renderFrequencyPresets();
}

async function loadOperatingSettings(authenticate = false) {
  if (main.dataset.demoOperating || operatingSettingsReading || operatingSettingsSaving) return;
  operatingSettingsReading = true;
  try {
    const path = authenticate ? `${operatingSettingsApiPath}?authenticate=1` : operatingSettingsApiPath;
    const response = await fetch(path, {
      cache: 'no-store',
      credentials: 'same-origin',
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
      headers: { Accept: 'application/json' }
    });
    if (response.status === 401) {
      operatingAuthRequired = true;
      if (authenticate && $('schedule-auth-message')) text('schedule-auth-message', t('updateSignInFailed'));
      renderScheduleView();
      if (typeof renderOperatingNavigation === 'function') renderOperatingNavigation();
      return;
    }
    if (!response.ok) return;
    const data = await response.json();
    if (!data || !Number.isSafeInteger(data.revision) || !data.settings || !Array.isArray(data.settings.templates)) {
      return;
    }
    operatingAuthRequired = false;
    operatingSettingsSnapshot = data;
    if (!scheduleDirty) scheduleDraft = buildScheduleDraft(data.settings);
    if ($('schedule-auth-message')) text('schedule-auth-message', '');
    renderOperatingSettings();
    renderScheduleView();
    if (typeof renderOperatingNavigation === 'function') renderOperatingNavigation();
  } catch {
    // Full settings endpoint is absent in preview/demo builds.
  } finally {
    operatingSettingsReading = false;
  }
}

async function saveOperatingSettings(nextSettings, messageId, successKey, closeEditorOnSuccess = false) {
  if (!operatingSettingsSnapshot || operatingSettingsSaving) return false;
  operatingSettingsSaving = true;
  renderOperatingSettings();
  if (messageId && $(messageId)) text(messageId, '');
  try {
    const response = await fetch(operatingSettingsApiPath, {
      method: 'POST',
      cache: 'no-store',
      credentials: 'same-origin',
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expected_revision: operatingSettingsSnapshot.revision,
        settings: nextSettings
      })
    });
    if (response.status === 401) {
      if (messageId && $(messageId)) text(messageId, t('updateSignInFailed'));
      return false;
    }
    if (response.status === 409) {
      if (messageId && $(messageId)) text(messageId, t('profileConflict'));
      void loadOperatingSettings();
      void loadOperating();
      return false;
    }
    if (response.status === 400) {
      if (messageId && $(messageId)) text(messageId, t('profileEditorValidationError'));
      return false;
    }
    if (!response.ok) {
      if (messageId && $(messageId)) text(messageId, t('errorUnavailable'));
      return false;
    }
    const saved = await response.json();
    if (saved && Number.isSafeInteger(saved.revision) && saved.settings) {
      operatingSettingsSnapshot = saved;
      if (!scheduleDirty) scheduleDraft = buildScheduleDraft(saved.settings);
      if (closeEditorOnSuccess) closeProfileEditor();
      if (successKey && $('op-settings-message')) text('op-settings-message', t(successKey));
      if (!closeEditorOnSuccess && successKey && messageId && messageId !== 'op-settings-message' && $(messageId)) {
        text(messageId, t(successKey));
      }
      renderOperatingSettings();
      renderScheduleView();
      void loadOperating();
      return true;
    }
    return false;
  } catch {
    if (messageId && $(messageId)) text(messageId, t('errorUnavailable'));
    return false;
  } finally {
    operatingSettingsSaving = false;
    renderOperatingSettings();
    renderScheduleView();
  }
}

async function selectProfileTemplate(name) {
  if (!operatingSettingsSnapshot || !name) return;
  const profileId = operatingSettingsSnapshot.profile_ids?.[name];
  if (profileId && demoOperatingSnapshot && demoOperatingSnapshot.canSelect) {
    await sendOperating(profileId);
    await loadOperatingSettings();
    return;
  }
  const nextSettings = { ...operatingSettingsSnapshot.settings, selected: name };
  await saveOperatingSettings(nextSettings, 'op-settings-message', 'profileSelectedSaved', false);
}

async function toggleBootAutostart(enabled) {
  if (!operatingSettingsSnapshot) return;
  const nextSettings = { ...operatingSettingsSnapshot.settings, boot_autostart: Boolean(enabled) };
  await saveOperatingSettings(nextSettings, 'op-settings-message', 'profileAutostartSaved', false);
}

async function deleteProfileTemplate(name) {
  if (!operatingSettingsSnapshot) return;
  const templates = Array.isArray(operatingSettingsSnapshot.settings?.templates)
    ? operatingSettingsSnapshot.settings.templates : [];
  if (templates.length <= 1) return;
  if (!window.confirm(t('profileConfirmDelete', { name }))) return;
  const remaining = templates.filter(item => item.name !== name);
  const nextSelected = operatingSettingsSnapshot.settings.selected === name
    ? remaining[0]?.name ?? null : operatingSettingsSnapshot.settings.selected;
  const nextSettings = {
    ...operatingSettingsSnapshot.settings,
    templates: remaining,
    selected: nextSelected
  };
  if (editingProfileOriginalName === name) closeProfileEditor();
  await saveOperatingSettings(nextSettings, 'op-settings-message', 'profileDeleted', false);
}

async function saveProfileFromEditor() {
  if (!operatingSettingsSnapshot || operatingSettingsSaving) return;
  const name = ($('profile-edit-name')?.value ?? '').trim();
  if (!name || name.length > 64) {
    text('profile-editor-message', t('profileEditorNameRequired'));
    return;
  }

  const freqPresetId = ($('profile-edit-freq-preset')?.value ?? '').trim() || null;
  const poolPresetId = ($('profile-edit-pool-preset')?.value ?? '').trim() || null;
  const stabPresetId = ($('profile-edit-stab-preset')?.value ?? '').trim() || null;

  let freqFields;
  const boundFp = freqPresetId ? getFrequencyPresets().find(fp => fp.id === freqPresetId) : null;
  if (boundFp) {
    freqFields = {
      frequency_mhz: Number(boundFp.frequency_mhz),
      board_mhz: Array.isArray(boundFp.board_mhz) ? boundFp.board_mhz : [null, null, null],
      chip_mhz: Array.isArray(boundFp.chip_mhz)
        ? boundFp.chip_mhz : [[null, null, null], [null, null, null], [null, null, null]],
      fan_percent: boundFp.fan_percent ?? null,
      voltage_mv: boundFp.voltage_mv ?? null
    };
  } else {
    freqFields = readFreqInputs('profile-edit', 'profile-editor-message');
    if (!freqFields) return;
  }

  const existing = Array.isArray(operatingSettingsSnapshot.settings?.templates)
    ? operatingSettingsSnapshot.settings.templates : [];
  const duplicate = existing.some(item => item.name === name && item.name !== editingProfileOriginalName);
  if (duplicate) {
    text('profile-editor-message', t('profileEditorDuplicateName'));
    return;
  }

  const existingTemplate = editingProfileOriginalName
    ? existing.find(item => item.name === editingProfileOriginalName) : null;
  const boundSp = stabPresetId ? getStabilizationPresets().find(sp => sp.id === stabPresetId) : null;
  const nextTemplate = {
    ...(existingTemplate || {}),
    name,
    frequency_preset_id: freqPresetId,
    pool_preset_id: poolPresetId,
    stabilization_preset_id: stabPresetId,
    frequency_mhz: freqFields.frequency_mhz,
    board_mhz: freqFields.board_mhz,
    chip_mhz: freqFields.chip_mhz,
    fan_percent: freqFields.fan_percent
  };
  if (boundSp?.config && typeof boundSp.config === 'object') {
    nextTemplate.stabilization = boundSp.config;
  }
  if (operatingSettingsSnapshot.voltage_available === true) {
    nextTemplate.voltage_mv = freqFields.voltage_mv;
  }

  let nextTemplates;
  if (editingProfileOriginalName) {
    nextTemplates = existing.map(item => item.name === editingProfileOriginalName ? nextTemplate : item);
  } else {
    nextTemplates = [...existing, nextTemplate];
  }
  let nextSelected = operatingSettingsSnapshot.settings.selected ?? name;
  if (editingProfileOriginalName && nextSelected === editingProfileOriginalName) {
    nextSelected = name;
  }
  const nextSettings = {
    ...operatingSettingsSnapshot.settings,
    templates: nextTemplates,
    selected: nextSelected
  };
  await saveOperatingSettings(nextSettings, 'profile-editor-message', 'profileSaved', true);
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
  const lastError = typeof lastErrorRaw === 'string' && lastErrorRaw.trim()
    ? (typeof localizeWarningReason === 'function'
      ? localizeWarningReason(null, lastErrorRaw.trim()) : lastErrorRaw.trim())
    : '';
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
      if (typeof loadOperatingSettings === 'function') void loadOperatingSettings(false);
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
  const autostartInput = $('op-boot-autostart');
  if (autostartInput) {
    autostartInput.addEventListener('change', event => {
      if (!powerEventsDraft && operatingSettingsSnapshot) {
        powerEventsDraft = buildPowerEventsDraft(operatingSettingsSnapshot.settings);
      }
      if (!powerEventsDraft) return;
      powerEventsDraft.boot_autostart = event.currentTarget.checked;
      powerEventsDirty = true;
      renderPowerEventsCard();
    });
  }
  const profilesStopEnabled = $('profiles-stop-enabled');
  if (profilesStopEnabled) {
    profilesStopEnabled.addEventListener('change', event => {
      if (!powerEventsDraft && operatingSettingsSnapshot) {
        powerEventsDraft = buildPowerEventsDraft(operatingSettingsSnapshot.settings);
      }
      if (!powerEventsDraft) return;
      powerEventsDraft.stop_enabled = event.currentTarget.checked;
      powerEventsDirty = true;
      renderPowerEventsCard();
    });
  }
  const profilesStopProfile = $('profiles-stop-profile');
  if (profilesStopProfile) {
    profilesStopProfile.addEventListener('change', event => {
      if (!powerEventsDraft && operatingSettingsSnapshot) {
        powerEventsDraft = buildPowerEventsDraft(operatingSettingsSnapshot.settings);
      }
      if (!powerEventsDraft) return;
      powerEventsDraft.stop_profile = event.currentTarget.value;
      powerEventsDirty = true;
    });
  }
  const profilesPowerSaveBtn = $('profiles-power-save-btn');
  if (profilesPowerSaveBtn) {
    profilesPowerSaveBtn.addEventListener('click', () => void savePowerEvents());
  }
  const newProfileBtn = $('op-new-profile-btn');
  if (newProfileBtn) {
    newProfileBtn.addEventListener('click', () => openProfileEditor(null, false));
  }
  const freqPresetSelect = $('profile-edit-freq-preset');
  if (freqPresetSelect) {
    freqPresetSelect.addEventListener('change', () => {
      const existingTpl = editingProfileOriginalName && operatingSettingsSnapshot
        ? (operatingSettingsSnapshot.settings?.templates || []).find(item => item.name === editingProfileOriginalName)
        : null;
      updateProfileEditorEntityPreviews(existingTpl);
    });
  }
  const openFpBtn = $('profile-edit-open-freq-preset-btn');
  if (openFpBtn) {
    openFpBtn.addEventListener('click', () => {
      const id = $('profile-edit-freq-preset')?.value;
      const fp = getFrequencyPresets().find(item => item.id === id);
      setProfilesPanel('freq-presets');
      if (fp) openFreqPresetEditor(fp, false);
    });
  }
  const detachFpBtn = $('profile-edit-detach-freq-btn');
  if (detachFpBtn) {
    detachFpBtn.addEventListener('click', () => {
      const id = $('profile-edit-freq-preset')?.value;
      const fp = getFrequencyPresets().find(item => item.id === id);
      if (fp) copyFreqSourceToProfileInputs(fp);
      if ($('profile-edit-freq-preset')) $('profile-edit-freq-preset').value = '';
      updateProfileEditorEntityPreviews(null);
    });
  }
  const saveAsFpBtn = $('profile-edit-save-as-freq-preset-btn');
  if (saveAsFpBtn) {
    saveAsFpBtn.addEventListener('click', () => void saveCurrentProfileFreqsAsPreset());
  }
  const stabPresetSelect = $('profile-edit-stab-preset');
  if (stabPresetSelect) {
    stabPresetSelect.addEventListener('change', () => {
      const existingTpl = editingProfileOriginalName && operatingSettingsSnapshot
        ? (operatingSettingsSnapshot.settings?.templates || []).find(item => item.name === editingProfileOriginalName)
        : null;
      updateProfileEditorEntityPreviews(existingTpl);
    });
  }
  // Frequency Presets manager bindings
  const newFpBtn = $('freq-preset-new-btn');
  if (newFpBtn) newFpBtn.addEventListener('click', () => openFreqPresetEditor(null, false));
  const fpForm = $('freq-preset-editor-form');
  if (fpForm) {
    fpForm.addEventListener('submit', event => {
      event.preventDefault();
      void saveFreqPresetFromEditor();
    });
  }
  const fpCancel = $('freq-preset-cancel');
  if (fpCancel) fpCancel.addEventListener('click', closeFreqPresetEditor);
  const fpFreqNum = $('freq-preset-edit-freq');
  const fpFreqRange = $('freq-preset-edit-freq-range');
  if (fpFreqNum && fpFreqRange) {
    fpFreqNum.addEventListener('input', () => {
      const val = Number(fpFreqNum.value);
      if (Number.isFinite(val)) fpFreqRange.value = String(Math.max(400, Math.min(894, val)));
      updateFreqPresetEditorPlaceholders();
    });
    fpFreqRange.addEventListener('input', () => {
      fpFreqNum.value = fpFreqRange.value;
      updateFreqPresetEditorPlaceholders();
    });
  }
  for (const btn of document.querySelectorAll('[data-fp-freq-pick]')) {
    if (!btn.dataset?.fpFreqPick) continue;
    btn.addEventListener('click', () => {
      const val = btn.dataset.fpFreqPick;
      if (fpFreqNum) fpFreqNum.value = val;
      if (fpFreqRange) fpFreqRange.value = val;
      updateFreqPresetEditorPlaceholders();
    });
  }
  for (let b = 0; b < 3; b++) {
    const bInput = $(`freq-preset-board-${b}`);
    if (bInput) bInput.addEventListener('input', updateFreqPresetEditorPlaceholders);
  }
  const fpResetOverrides = $('freq-preset-reset-overrides');
  if (fpResetOverrides) {
    fpResetOverrides.addEventListener('click', () => {
      for (let b = 0; b < 3; b++) {
        const bInput = $(`freq-preset-board-${b}`);
        if (bInput) bInput.value = '';
        for (let c = 0; c < 3; c++) {
          const cInput = $(`freq-preset-chip-${b}-${c}`);
          if (cInput) cInput.value = '';
        }
      }
      updateFreqPresetEditorPlaceholders();
    });
  }
  const fpFanAuto = $('freq-preset-fan-auto');
  const fpFanPct = $('freq-preset-fan-percent');
  if (fpFanAuto && fpFanPct) {
    fpFanAuto.addEventListener('change', () => { fpFanPct.disabled = fpFanAuto.checked; });
  }
  const fpVoltAuto = $('freq-preset-voltage-auto');
  const fpVoltMv = $('freq-preset-voltage-mv');
  if (fpVoltAuto && fpVoltMv) {
    fpVoltAuto.addEventListener('change', () => { fpVoltMv.disabled = fpVoltAuto.checked; });
  }
  const editorForm = $('profile-editor-form');
  if (editorForm) {
    editorForm.addEventListener('submit', event => {
      event.preventDefault();
      void saveProfileFromEditor();
    });
  }
  const editorCancel = $('profile-edit-cancel');
  if (editorCancel) {
    editorCancel.addEventListener('click', closeProfileEditor);
  }
  const freqNum = $('profile-edit-freq');
  const freqRange = $('profile-edit-freq-range');
  if (freqNum && freqRange) {
    freqNum.addEventListener('input', () => {
      const val = Number(freqNum.value);
      if (Number.isFinite(val)) freqRange.value = String(Math.max(400, Math.min(894, val)));
      updateProfileEditorPlaceholders();
    });
    freqRange.addEventListener('input', () => {
      freqNum.value = freqRange.value;
      updateProfileEditorPlaceholders();
    });
  }
  for (const btn of document.querySelectorAll('[data-profile-freq-pick]')) {
    if (!btn.dataset?.profileFreqPick) continue;
    btn.addEventListener('click', () => {
      const val = btn.dataset.profileFreqPick;
      if (freqNum) freqNum.value = val;
      if (freqRange) freqRange.value = val;
      updateProfileEditorPlaceholders();
    });
  }
  for (let b = 0; b < 3; b++) {
    const bInput = $(`profile-edit-board-${b}`);
    if (bInput) bInput.addEventListener('input', updateProfileEditorPlaceholders);
  }
  const resetOverrides = $('profile-edit-reset-overrides');
  if (resetOverrides) {
    resetOverrides.addEventListener('click', () => {
      for (let b = 0; b < 3; b++) {
        const bInput = $(`profile-edit-board-${b}`);
        if (bInput) bInput.value = '';
        for (let c = 0; c < 3; c++) {
          const cInput = $(`profile-edit-chip-${b}-${c}`);
          if (cInput) cInput.value = '';
        }
      }
      updateProfileEditorPlaceholders();
    });
  }
  const fanAuto = $('profile-edit-fan-auto');
  const fanPct = $('profile-edit-fan-percent');
  if (fanAuto && fanPct) {
    fanAuto.addEventListener('change', () => {
      fanPct.disabled = fanAuto.checked;
    });
  }
  const voltAuto = $('profile-edit-voltage-auto');
  const voltMv = $('profile-edit-voltage-mv');
  if (voltAuto && voltMv) {
    voltAuto.addEventListener('change', () => {
      voltMv.disabled = voltAuto.checked;
    });
  }
  bindSchedule();
}

// ---------------------------------------------------------------------------
// Profile Scheduler (/overview/schedule)
// ---------------------------------------------------------------------------
const SCHEDULE_DAY_KEYS = [
  'scheduleDayMon', 'scheduleDayTue', 'scheduleDayWed',
  'scheduleDayThu', 'scheduleDayFri', 'scheduleDaySat', 'scheduleDaySun'
];

function formatUtcOffset(minutes) {
  const raw = Number.isFinite(Number(minutes)) ? Math.trunc(Number(minutes)) : 0;
  const clamped = Math.max(-720, Math.min(840, raw));
  const sign = clamped < 0 ? '-' : '+';
  const abs = Math.abs(clamped);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `${sign}${hh}:${mm}`;
}

function parseUtcOffset(value) {
  const trimmed = String(value ?? '').trim();
  const match = /^([+-])(0\d|1[0-4]):([0-5]\d)$/.exec(trimmed);
  if (!match) return null;
  const sign = match[1] === '-' ? -1 : 1;
  const total = sign * (Number(match[2]) * 60 + Number(match[3]));
  if (total < -720 || total > 840) return null;
  return total;
}

function formatMinuteAsTime(minute) {
  const clamped = Math.max(0, Math.min(1439, Math.trunc(Number(minute) || 0)));
  const hh = String(Math.floor(clamped / 60)).padStart(2, '0');
  const mm = String(clamped % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

function parseTimeToMinute(value) {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value ?? '').trim());
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

function isValidCalendarDate(value) {
  const trimmed = String(value ?? '').trim();
  let match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (match) {
    const y = Number(match[1]);
    const m = Number(match[2]);
    const d = Number(match[3]);
    if (y < 2000 || y > 2199 || m < 1 || m > 12 || d < 1 || d > 31) return false;
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
  }
  match = /^(\d{2})-(\d{2})$/.exec(trimmed);
  if (match) {
    const m = Number(match[1]);
    const d = Number(match[2]);
    if (m < 1 || m > 12 || d < 1 || d > 31) return false;
    const dt = new Date(Date.UTC(2024, m - 1, d));
    return dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
  }
  return false;
}

function formatDeviceLocalTime(unixSecs, offsetMinutes) {
  const ts = Number(unixSecs);
  if (!Number.isFinite(ts) || ts <= 0) return '—';
  const offset = Number.isFinite(Number(offsetMinutes)) ? Number(offsetMinutes) : 0;
  const dt = new Date((ts + offset * 60) * 1000);
  const pad = n => String(n).padStart(2, '0');
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())} ${pad(dt.getUTCHours())}:${pad(dt.getUTCMinutes())}`;
}

function scheduleActionLabel(action) {
  switch (action) {
    case 'start': return t('scheduleActionStart');
    case 'stop': return t('scheduleActionStop');
    case 'select_profile': return t('scheduleActionSelectProfile');
    case 'select_pool': return t('scheduleActionSelectPool');
    default: return String(action || '');
  }
}

function formatLastTriggerSummary(trigger, offsetMinutes) {
  if (!trigger || typeof trigger !== 'object') return t('scheduleLastTriggerNone');
  const parts = [];
  const ts = Number(trigger.unix);
  if (Number.isFinite(ts) && ts > 0) {
    parts.push(ts < 1_700_000_000 ? t('scheduleTriggerOnBoot') : formatDeviceLocalTime(ts, offsetMinutes));
  }
  const kindMap = {
    weekly: 'scheduleTriggerKindWeekly',
    calendar: 'scheduleTriggerKindCalendar',
    mining_stopped: 'scheduleTriggerKindStopped',
    boot_autostart: 'scheduleTriggerKindBoot'
  };
  if (trigger.kind && kindMap[trigger.kind]) parts.push(t(kindMap[trigger.kind]));
  if (trigger.action) {
    const actText = scheduleActionLabel(trigger.action);
    parts.push(trigger.target ? `${actText} (${trigger.target})` : actText);
  }
  const outcomeMap = {
    ok: 'scheduleOutcomeOk',
    skipped: 'scheduleOutcomeSkipped',
    error: 'scheduleOutcomeError'
  };
  if (trigger.outcome && outcomeMap[trigger.outcome]) parts.push(t(outcomeMap[trigger.outcome]));
  if (typeof trigger.detail === 'string' && trigger.detail.trim()) parts.push(trigger.detail.trim());
  return parts.length ? parts.join(' · ') : t('scheduleLastTriggerNone');
}

function normalizeScheduleRule(raw) {
  const kind = raw?.kind === 'calendar' ? 'calendar' : 'weekly';
  const days = Array.isArray(raw?.days) && raw.days.length === 7
    ? raw.days.map(Boolean)
    : [true, true, true, true, true, true, true];
  const action = ['start', 'stop', 'select_profile', 'select_pool'].includes(raw?.action)
    ? raw.action : 'select_profile';
  const minute = Number.isFinite(Number(raw?.minute))
    ? Math.max(0, Math.min(1439, Math.trunc(Number(raw.minute)))) : 0;
  return {
    enabled: raw?.enabled !== false,
    kind,
    minute,
    time: formatMinuteAsTime(minute),
    days,
    date: typeof raw?.date === 'string' ? raw.date : '',
    action,
    profile: typeof raw?.profile === 'string' ? raw.profile : '',
    restart_if_mining: Boolean(raw?.restart_if_mining),
    pool: typeof raw?.pool === 'string' ? raw.pool : ''
  };
}

function buildScheduleDraft(settings) {
  const sched = (settings?.schedule && typeof settings.schedule === 'object') ? settings.schedule : {};
  const stopped = (settings?.on_mining_stopped && typeof settings.on_mining_stopped === 'object')
    ? settings.on_mining_stopped : {};
  const templates = Array.isArray(settings?.templates) ? settings.templates : [];
  const defaultProfile = settings?.selected || templates[0]?.name || '';
  return {
    enabled: Boolean(sched.enabled),
    zoneText: formatUtcOffset(sched.utc_offset_minutes ?? 0),
    rules: Array.isArray(sched.rules) ? sched.rules.slice(0, SCHEDULE_MAX_RULES).map(normalizeScheduleRule) : [],
    boot_autostart: Boolean(settings?.boot_autostart),
    on_mining_stopped: {
      enabled: Boolean(stopped.enabled),
      profile: typeof stopped.profile === 'string' && stopped.profile ? stopped.profile : defaultProfile
    }
  };
}

function renderScheduleView() {
  const authCard = $('schedule-auth-card');
  const workspace = $('schedule-workspace');
  if (!workspace) return;

  const needsAuth = operatingAuthRequired || (!operatingSettingsSnapshot && typeof authState !== 'undefined' && authState === 'unauthenticated');
  if (authCard) authCard.hidden = !needsAuth;

  const snapshot = operatingSettingsSnapshot;
  workspace.hidden = needsAuth || !snapshot || Boolean(main.dataset.demoOperating);
  if (workspace.hidden) return;

  if (!scheduleDraft) scheduleDraft = buildScheduleDraft(snapshot.settings);

  const settings = snapshot.settings || {};
  const templates = Array.isArray(settings.templates) ? settings.templates : [];
  const presets = Array.isArray(poolConfigSnapshot?.presets) ? poolConfigSnapshot.presets : [];
  const busy = operatingSettingsSaving;
  const disabled = busy;

  const ntpWarn = $('schedule-ntp-warning');
  if (ntpWarn) ntpWarn.hidden = snapshot.clock_synced !== false;

  const enabledInput = $('schedule-enabled');
  if (enabledInput) {
    enabledInput.checked = Boolean(scheduleDraft.enabled);
    enabledInput.disabled = disabled;
  }
  const zoneInput = $('schedule-zone');
  if (zoneInput) {
    if (zoneInput.value !== scheduleDraft.zoneText) zoneInput.value = scheduleDraft.zoneText;
    zoneInput.disabled = disabled;
  }
  const zoneLocalBtn = $('schedule-zone-local');
  if (zoneLocalBtn) zoneLocalBtn.disabled = disabled;

  const effectiveOffset = parseUtcOffset(scheduleDraft.zoneText) ?? Number(settings.schedule?.utc_offset_minutes ?? 0);
  if ($('schedule-device-time')) {
    text('schedule-device-time', formatDeviceLocalTime(snapshot.device_time_unix, effectiveOffset));
  }
  if ($('schedule-selected-profile')) {
    text('schedule-selected-profile', settings.selected || '—');
  }
  if ($('schedule-last-trigger')) {
    text('schedule-last-trigger', formatLastTriggerSummary(snapshot.last_trigger, effectiveOffset));
  }

  // Rules card
  const rules = scheduleDraft.rules;
  if ($('schedule-rules-count')) text('schedule-rules-count', `${rules.length} / ${SCHEDULE_MAX_RULES}`);
  const addBtn = $('schedule-add-rule');
  if (addBtn) addBtn.disabled = disabled || rules.length >= SCHEDULE_MAX_RULES;
  const emptyHint = $('schedule-rules-empty');
  if (emptyHint) emptyHint.hidden = rules.length > 0;
  const priorityHint = $('schedule-priority-hint');
  if (priorityHint) priorityHint.hidden = rules.length < 2;

  const list = $('schedule-rules-list');
  if (list) {
    list.replaceChildren();
    rules.forEach((rule, index) => {
      const card = element('div', `schedule-rule-card${rule.enabled ? '' : ' is-disabled'}`);
      card.dataset.ruleIndex = String(index);

      const head = element('div', 'schedule-rule-head');
      const headLeft = element('div', 'schedule-rule-head-left');
      const enableLabel = element('label', 'checkbox-inline schedule-rule-enable');
      const enableCheck = element('input');
      enableCheck.type = 'checkbox';
      enableCheck.checked = Boolean(rule.enabled);
      enableCheck.disabled = disabled;
      enableCheck.addEventListener('change', () => {
        rule.enabled = enableCheck.checked;
        scheduleDirty = true;
        renderScheduleView();
      });
      enableLabel.append(enableCheck, element('span', '', t('scheduleRuleEnabled')));

      const summaryTitle = element(
        'strong',
        'schedule-rule-title tabular-nums',
        `${t('scheduleRuleNumber', { num: String(index + 1) })} · ${rule.time || '00:00'} · ${scheduleActionLabel(rule.action)}`
      );
      headLeft.append(enableLabel, summaryTitle);

      const delBtn = element('button', 'secondary-button danger-button btn-sm', t('scheduleRuleDelete'));
      delBtn.type = 'button';
      delBtn.disabled = disabled;
      delBtn.addEventListener('click', () => {
        scheduleDraft.rules.splice(index, 1);
        scheduleDirty = true;
        renderScheduleView();
      });
      head.append(headLeft, delBtn);

      const fields = element('div', 'schedule-rule-fields');

      const kindWrap = element('label', 'schedule-field');
      kindWrap.append(element('span', '', t('scheduleKindLabel')));
      const kindSelect = element('select');
      kindSelect.disabled = disabled;
      kindSelect.append(
        new Option(t('scheduleKindWeekly'), 'weekly'),
        new Option(t('scheduleKindCalendar'), 'calendar')
      );
      kindSelect.value = rule.kind;
      kindSelect.addEventListener('change', () => {
        rule.kind = kindSelect.value === 'calendar' ? 'calendar' : 'weekly';
        scheduleDirty = true;
        renderScheduleView();
      });
      kindWrap.append(kindSelect);

      const timeWrap = element('label', 'schedule-field');
      timeWrap.append(element('span', '', t('scheduleTimeLabel')));
      const timeInput = element('input');
      timeInput.type = 'time';
      timeInput.value = rule.time || formatMinuteAsTime(rule.minute);
      timeInput.disabled = disabled;
      timeInput.addEventListener('change', () => {
        rule.time = timeInput.value;
        const parsedMin = parseTimeToMinute(timeInput.value);
        if (parsedMin !== null) rule.minute = parsedMin;
        scheduleDirty = true;
        summaryTitle.textContent = `${t('scheduleRuleNumber', { num: String(index + 1) })} · ${rule.time || '00:00'} · ${scheduleActionLabel(rule.action)}`;
      });
      timeWrap.append(timeInput);

      const actionWrap = element('label', 'schedule-field');
      actionWrap.append(element('span', '', t('scheduleActionLabel')));
      const actionSelect = element('select');
      actionSelect.disabled = disabled;
      actionSelect.append(
        new Option(t('scheduleActionStart'), 'start'),
        new Option(t('scheduleActionStop'), 'stop'),
        new Option(t('scheduleActionSelectProfile'), 'select_profile'),
        new Option(t('scheduleActionSelectPool'), 'select_pool')
      );
      actionSelect.value = rule.action;
      actionSelect.addEventListener('change', () => {
        rule.action = actionSelect.value;
        if (rule.action === 'select_profile' && !rule.profile && templates.length > 0) {
          rule.profile = templates[0].name;
        }
        if (rule.action === 'select_pool' && !rule.pool && presets.length > 0) {
          rule.pool = presets[0].id;
        }
        scheduleDirty = true;
        renderScheduleView();
      });
      actionWrap.append(actionSelect);

      fields.append(kindWrap, timeWrap, actionWrap);

      if (rule.action === 'start' || rule.action === 'select_profile') {
        const profWrap = element('label', 'schedule-field');
        profWrap.append(element('span', '', t('scheduleProfileLabel')));
        const profSelect = element('select');
        profSelect.disabled = disabled;
        if (rule.action === 'start') {
          profSelect.append(new Option(t('scheduleCurrentSelectedOpt'), ''));
        }
        for (const tpl of templates) {
          profSelect.append(new Option(tpl.name, tpl.name));
        }
        if (rule.profile && !templates.some(tpl => tpl.name === rule.profile)) {
          profSelect.append(new Option(rule.profile, rule.profile));
        }
        profSelect.value = rule.action === 'select_profile'
          ? (rule.profile || templates[0]?.name || '')
          : (rule.profile || '');
        if (rule.action === 'select_profile' && !rule.profile && profSelect.value) {
          rule.profile = profSelect.value;
        }
        profSelect.addEventListener('change', () => {
          rule.profile = profSelect.value;
          scheduleDirty = true;
        });
        profWrap.append(profSelect);
        fields.append(profWrap);
      } else if (rule.action === 'select_pool') {
        const poolWrap = element('label', 'schedule-field');
        poolWrap.append(element('span', '', t('schedulePoolPresetLabel')));
        const poolSelect = element('select');
        poolSelect.disabled = disabled || (presets.length === 0 && !rule.pool);
        for (const preset of presets) {
          poolSelect.append(new Option(preset.name || preset.id, preset.id));
        }
        if (rule.pool && !presets.some(p => p.id === rule.pool)) {
          poolSelect.append(new Option(rule.pool, rule.pool));
        }
        poolSelect.value = rule.pool || presets[0]?.id || '';
        if (!rule.pool && poolSelect.value) rule.pool = poolSelect.value;
        poolSelect.addEventListener('change', () => {
          rule.pool = poolSelect.value;
          scheduleDirty = true;
        });
        poolWrap.append(poolSelect);
        if (presets.length === 0) {
          poolWrap.append(element('span', 'field-hint', t('scheduleNoPoolPresetsHint')));
        }
        fields.append(poolWrap);
      }

      const extraRow = element('div', 'schedule-rule-extra');
      if (rule.kind === 'weekly') {
        const daysWrap = element('div', 'schedule-days-wrap');
        daysWrap.append(element('span', 'schedule-field-caption', t('scheduleDaysLabel')));
        const pills = element('div', 'schedule-day-pills');
        for (let d = 0; d < 7; d++) {
          const pill = element('button', `schedule-day-pill${rule.days[d] ? ' is-selected' : ''}`, t(SCHEDULE_DAY_KEYS[d]));
          pill.type = 'button';
          pill.disabled = disabled;
          pill.setAttribute('aria-pressed', String(Boolean(rule.days[d])));
          pill.addEventListener('click', () => {
            rule.days[d] = !rule.days[d];
            scheduleDirty = true;
            pill.classList.toggle('is-selected', rule.days[d]);
            pill.setAttribute('aria-pressed', String(rule.days[d]));
          });
          pills.append(pill);
        }
        daysWrap.append(pills);
        extraRow.append(daysWrap);
      } else {
        const dateWrap = element('label', 'schedule-field schedule-date-field');
        dateWrap.append(element('span', '', t('scheduleDateLabel')));
        const dateInput = element('input');
        dateInput.type = 'text';
        dateInput.maxLength = 10;
        dateInput.placeholder = '2026-12-31 / 12-31';
        dateInput.value = rule.date || '';
        dateInput.disabled = disabled;
        dateInput.spellcheck = false;
        dateInput.autocomplete = 'off';
        dateInput.addEventListener('input', () => {
          rule.date = dateInput.value;
          scheduleDirty = true;
        });
        dateWrap.append(dateInput, element('span', 'field-hint', t('scheduleDateHint')));
        extraRow.append(dateWrap);
      }

      if (rule.action === 'select_profile') {
        const restartLabel = element('label', 'checkbox-inline schedule-restart-check');
        const restartInput = element('input');
        restartInput.type = 'checkbox';
        restartInput.checked = Boolean(rule.restart_if_mining);
        restartInput.disabled = disabled;
        restartInput.addEventListener('change', () => {
          rule.restart_if_mining = restartInput.checked;
          scheduleDirty = true;
        });
        restartLabel.append(restartInput, element('span', '', t('scheduleRestartIfMining')));
        extraRow.append(restartLabel);
      }

      card.append(head, fields, extraRow);
      list.append(card);
    });
  }

  const bootSummary = $('schedule-boot-summary');
  if (bootSummary) {
    bootSummary.textContent = settings.boot_autostart ? t('stabOptionOn') : t('stabOptionOff');
  }
  const stopSummary = $('schedule-stop-summary');
  if (stopSummary) {
    const stoppedCfg = settings.on_mining_stopped && typeof settings.on_mining_stopped === 'object'
      ? settings.on_mining_stopped : {};
    stopSummary.textContent = stoppedCfg.enabled && stoppedCfg.profile
      ? `${t('stabOptionOn')} → ${stoppedCfg.profile}`
      : t('stabOptionOff');
  }

  const saveBtn = $('schedule-save-btn');
  if (saveBtn) saveBtn.disabled = disabled;
  const resetBtn = $('schedule-reset-btn');
  if (resetBtn) resetBtn.disabled = busy || !scheduleDirty;
}

function addScheduleRule() {
  if (!operatingSettingsSnapshot) return;
  if (!scheduleDraft) scheduleDraft = buildScheduleDraft(operatingSettingsSnapshot.settings);
  if (scheduleDraft.rules.length >= SCHEDULE_MAX_RULES) return;
  const templates = Array.isArray(operatingSettingsSnapshot.settings?.templates)
    ? operatingSettingsSnapshot.settings.templates : [];
  scheduleDraft.rules.push({
    enabled: true,
    kind: 'weekly',
    minute: 1380,
    time: '23:00',
    days: [true, true, true, true, true, true, true],
    date: '',
    action: 'select_profile',
    profile: operatingSettingsSnapshot.settings?.selected || templates[0]?.name || '',
    restart_if_mining: false,
    pool: ''
  });
  scheduleDirty = true;
  if ($('schedule-save-message')) text('schedule-save-message', '');
  renderScheduleView();
}

function resetScheduleDraft() {
  if (!operatingSettingsSnapshot) return;
  scheduleDirty = false;
  scheduleDraft = buildScheduleDraft(operatingSettingsSnapshot.settings);
  if ($('schedule-save-message')) text('schedule-save-message', '');
  renderScheduleView();
}

async function saveSchedule() {
  if (!operatingSettingsSnapshot || operatingSettingsSaving) return;
  if (!scheduleDraft) scheduleDraft = buildScheduleDraft(operatingSettingsSnapshot.settings);

  const msgId = 'schedule-save-message';
  const offsetMinutes = parseUtcOffset(scheduleDraft.zoneText);
  if (offsetMinutes === null) {
    text(msgId, t('scheduleErrInvalidZone'));
    return;
  }

  const templates = Array.isArray(operatingSettingsSnapshot.settings?.templates)
    ? operatingSettingsSnapshot.settings.templates : [];
  const templateNames = new Set(templates.map(tpl => tpl.name));
  const serializedRules = [];

  for (let i = 0; i < scheduleDraft.rules.length; i++) {
    const rule = scheduleDraft.rules[i];
    const num = String(i + 1);
    const minute = parseTimeToMinute(rule.time);
    if (minute === null) {
      text(msgId, t('scheduleErrInvalidTime', { num }));
      return;
    }
    if (rule.kind === 'weekly') {
      const days = Array.isArray(rule.days) && rule.days.length === 7
        ? rule.days.map(Boolean)
        : [false, false, false, false, false, false, false];
      if (rule.enabled && !days.some(Boolean)) {
        text(msgId, t('scheduleErrNoDays', { num }));
        return;
      }
      const entry = {
        enabled: Boolean(rule.enabled),
        kind: 'weekly',
        minute,
        days,
        action: rule.action
      };
      if (rule.action === 'start') {
        entry.profile = rule.profile || null;
      } else if (rule.action === 'select_profile') {
        if (!rule.profile || !templateNames.has(rule.profile)) {
          text(msgId, t('scheduleErrMissingProfile', { num }));
          return;
        }
        entry.profile = rule.profile;
        entry.restart_if_mining = Boolean(rule.restart_if_mining);
      } else if (rule.action === 'select_pool') {
        if (!rule.pool) {
          text(msgId, t('scheduleErrMissingPool', { num }));
          return;
        }
        entry.pool = rule.pool;
      }
      serializedRules.push(entry);
    } else {
      const dateStr = String(rule.date ?? '').trim();
      if (!isValidCalendarDate(dateStr)) {
        text(msgId, t('scheduleErrInvalidDate', { num }));
        return;
      }
      const entry = {
        enabled: Boolean(rule.enabled),
        kind: 'calendar',
        minute,
        date: dateStr,
        action: rule.action
      };
      if (rule.action === 'start') {
        entry.profile = rule.profile || null;
      } else if (rule.action === 'select_profile') {
        if (!rule.profile || !templateNames.has(rule.profile)) {
          text(msgId, t('scheduleErrMissingProfile', { num }));
          return;
        }
        entry.profile = rule.profile;
        entry.restart_if_mining = Boolean(rule.restart_if_mining);
      } else if (rule.action === 'select_pool') {
        if (!rule.pool) {
          text(msgId, t('scheduleErrMissingPool', { num }));
          return;
        }
        entry.pool = rule.pool;
      }
      serializedRules.push(entry);
    }
  }

  const stopEnabled = Boolean(scheduleDraft.on_mining_stopped.enabled);
  const stopProfile = scheduleDraft.on_mining_stopped.profile || '';
  if (stopEnabled && (!stopProfile || !templateNames.has(stopProfile))) {
    text(msgId, t('scheduleErrStopProfile'));
    return;
  }

  const nextSettings = {
    ...operatingSettingsSnapshot.settings,
    boot_autostart: Boolean(scheduleDraft.boot_autostart),
    schedule: {
      enabled: Boolean(scheduleDraft.enabled),
      utc_offset_minutes: offsetMinutes,
      rules: serializedRules
    },
    on_mining_stopped: {
      enabled: stopEnabled,
      profile: stopProfile || null
    }
  };

  scheduleDraft.zoneText = formatUtcOffset(offsetMinutes);
  const ok = await saveOperatingSettings(nextSettings, msgId, 'scheduleSaved', false);
  if (ok) {
    scheduleDirty = false;
    scheduleDraft = buildScheduleDraft(operatingSettingsSnapshot.settings);
    renderScheduleView();
  }
}

function bindSchedule() {
  const signInBtn = $('schedule-sign-in-btn');
  if (signInBtn) {
    signInBtn.addEventListener('click', () => {
      if (typeof triggerSignIn === 'function') void triggerSignIn('schedule-auth-message');
      else void loadOperatingSettings(true);
    });
  }
  const enabledInput = $('schedule-enabled');
  if (enabledInput) {
    enabledInput.addEventListener('change', () => {
      if (!scheduleDraft && operatingSettingsSnapshot) scheduleDraft = buildScheduleDraft(operatingSettingsSnapshot.settings);
      if (!scheduleDraft) return;
      scheduleDraft.enabled = enabledInput.checked;
      scheduleDirty = true;
      renderScheduleView();
    });
  }
  const zoneInput = $('schedule-zone');
  if (zoneInput) {
    zoneInput.addEventListener('input', () => {
      if (!scheduleDraft && operatingSettingsSnapshot) scheduleDraft = buildScheduleDraft(operatingSettingsSnapshot.settings);
      if (!scheduleDraft) return;
      scheduleDraft.zoneText = zoneInput.value;
      scheduleDirty = true;
      const parsed = parseUtcOffset(zoneInput.value);
      if (parsed !== null && operatingSettingsSnapshot && $('schedule-device-time')) {
        text('schedule-device-time', formatDeviceLocalTime(operatingSettingsSnapshot.device_time_unix, parsed));
      }
      const resetBtn = $('schedule-reset-btn');
      if (resetBtn) resetBtn.disabled = operatingSettingsSaving || !scheduleDirty;
    });
  }
  const zoneLocalBtn = $('schedule-zone-local');
  if (zoneLocalBtn) {
    zoneLocalBtn.addEventListener('click', () => {
      if (!scheduleDraft && operatingSettingsSnapshot) scheduleDraft = buildScheduleDraft(operatingSettingsSnapshot.settings);
      if (!scheduleDraft) return;
      scheduleDraft.zoneText = formatUtcOffset(-new Date().getTimezoneOffset());
      scheduleDirty = true;
      renderScheduleView();
    });
  }
  const addBtn = $('schedule-add-rule');
  if (addBtn) addBtn.addEventListener('click', addScheduleRule);

  const bootAuto = $('schedule-boot-autostart');
  if (bootAuto) {
    bootAuto.addEventListener('change', () => {
      if (!scheduleDraft && operatingSettingsSnapshot) scheduleDraft = buildScheduleDraft(operatingSettingsSnapshot.settings);
      if (!scheduleDraft) return;
      scheduleDraft.boot_autostart = bootAuto.checked;
      scheduleDirty = true;
      renderScheduleView();
    });
  }
  const stopEnabled = $('schedule-stop-enabled');
  if (stopEnabled) {
    stopEnabled.addEventListener('change', () => {
      if (!scheduleDraft && operatingSettingsSnapshot) scheduleDraft = buildScheduleDraft(operatingSettingsSnapshot.settings);
      if (!scheduleDraft) return;
      scheduleDraft.on_mining_stopped.enabled = stopEnabled.checked;
      scheduleDirty = true;
      renderScheduleView();
    });
  }
  const stopProfile = $('schedule-stop-profile');
  if (stopProfile) {
    stopProfile.addEventListener('change', () => {
      if (!scheduleDraft && operatingSettingsSnapshot) scheduleDraft = buildScheduleDraft(operatingSettingsSnapshot.settings);
      if (!scheduleDraft) return;
      scheduleDraft.on_mining_stopped.profile = stopProfile.value;
      scheduleDirty = true;
      const resetBtn = $('schedule-reset-btn');
      if (resetBtn) resetBtn.disabled = operatingSettingsSaving || !scheduleDirty;
    });
  }
  const saveBtn = $('schedule-save-btn');
  if (saveBtn) saveBtn.addEventListener('click', () => void saveSchedule());
  const resetBtn = $('schedule-reset-btn');
  if (resetBtn) resetBtn.addEventListener('click', resetScheduleDraft);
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
const poolsProbeApiPath = '/api/v1/pools/probe';
const UNA_REGION_ORDER = {
  ru: ['ru', 'eu', 'us', 'asia'],
  eu: ['eu', 'ru', 'us', 'asia'],
  us: ['us', 'eu', 'ru', 'asia'],
  asia: ['asia', 'eu', 'ru', 'us']
};
const POOL_TEMPLATES = {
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
  ],
  '2miners-solo': [
    'stratum+tcp://solo-zec.2miners.com:9090',
    'stratum+tcp://eu-solo-zec.2miners.com:9090',
    'stratum+tcp://us-solo-zec.2miners.com:9090'
  ],
  luxor: [
    'stratum+tcp://zec.global.luxor.tech:700',
    'stratum+tcp://zec.eu.luxor.tech:700',
    'stratum+tcp://zec.us.luxor.tech:700'
  ],
  antpool: [
    'stratum+tcp://stratum-zec.antpool.com:8899',
    'stratum+tcp://stratum-zec.antpool.com:443',
    'stratum+tcp://stratum-zec.antpool.com:25'
  ],
  nicehash: [
    'stratum+tcp://equihash.auto.nicehash.com:9200',
    'stratum+tcp://equihash.eu-west.nicehash.com:3357',
    'stratum+tcp://equihash.usa-west.nicehash.com:3357'
  ]
};
const UNA_REGION_ENDPOINTS = {
  ru: [
    'stratum+tcp://ru-pool.unahash.com:3333',
    'stratum+tcp://eu-pool.unahash.com:3333',
    'stratum+tcp://us-pool.unahash.com:3333',
    'stratum+tcp://asia-pool.unahash.com:3333'
  ],
  eu: [
    'stratum+tcp://eu-pool.unahash.com:3333',
    'stratum+tcp://ru-pool.unahash.com:3333',
    'stratum+tcp://us-pool.unahash.com:3333',
    'stratum+tcp://asia-pool.unahash.com:3333'
  ],
  us: [
    'stratum+tcp://us-pool.unahash.com:3333',
    'stratum+tcp://eu-pool.unahash.com:3333',
    'stratum+tcp://ru-pool.unahash.com:3333',
    'stratum+tcp://asia-pool.unahash.com:3333'
  ],
  asia: [
    'stratum+tcp://asia-pool.unahash.com:3333',
    'stratum+tcp://eu-pool.unahash.com:3333',
    'stratum+tcp://ru-pool.unahash.com:3333',
    'stratum+tcp://us-pool.unahash.com:3333'
  ]
};
const UNA_PROXY_ALIASES = new Set([
  'viabtc', 'kryptex', 'f2pool', 'luxor', '2miners', '2miners-solo',
  'kupool', 'mining-dutch', 'grandpool', 'solominers'
]);
const POOL_BUILDER_MODES = ['direct', 'una-pool', 'una-proxy', 'custom-proxy'];
let poolBuilderMode = 'direct';
let poolConfigAvailable = false;
let poolConfigAuthRequired = false;
let poolConfigSnapshot;
let poolConfigReading = false;
let poolConfigSaving = false;
let poolConfigDirty = false;
let editingPresetId = null;
let editingPresetPools = null;
let poolProbing = false;
let poolProbeAutoTriggered = false;
const poolLatencyByUrl = new Map();
const poolLatencyByOrigin = new Map();

function unaProxyRegionEndpoints(region, alias) {
  const order = UNA_REGION_ORDER[region] || UNA_REGION_ORDER.ru;
  const cleanAlias = String(alias || 'kryptex').trim().toLowerCase() || 'kryptex';
  return order.map(r => `wss://${r}-pool.unahash.com:443/zec/proxy/${cleanAlias}`);
}

function getCustomProxyAlias() {
  const sel = $('custom-proxy-alias-select')?.value || 'kryptex';
  if (sel === 'custom') {
    return ($('custom-proxy-alias-custom')?.value ?? '').trim().toLowerCase();
  }
  return sel;
}

function buildCustomProxyUrl(rawEndpoint, alias) {
  let trimmed = String(rawEndpoint ?? '').trim();
  if (!trimmed) return '';
  const cleanAlias = String(alias || 'kryptex').trim().toLowerCase() || 'kryptex';
  if (!/^[a-z0-9+.-]+:\/\//i.test(trimmed)) {
    trimmed = `wss://${trimmed}`;
  }
  if (trimmed.includes('<alias>')) {
    return trimmed.replace(/<alias>/g, cleanAlias);
  }
  const schemeIdx = trimmed.indexOf('://');
  const slashIdx = trimmed.indexOf('/', schemeIdx + 3);
  if (slashIdx === -1) {
    return `${trimmed}/zec/proxy/${cleanAlias}`;
  }
  const pathPart = trimmed.slice(slashIdx);
  if (pathPart === '/' || pathPart === '') {
    return `${trimmed.replace(/\/+$/, '')}/zec/proxy/${cleanAlias}`;
  }
  if (/^\/zec\/proxy\/?$/i.test(pathPart)) {
    return `${trimmed.replace(/\/+$/, '')}/${cleanAlias}`;
  }
  return trimmed;
}

function normalizePoolOriginKey(rawUrl) {
  const trimmed = String(rawUrl ?? '').trim().toLowerCase();
  if (!trimmed) return '';
  const m = /^([a-z0-9+.-]+:\/\/[^/\s]+)/i.exec(trimmed);
  return m ? m[1] : trimmed;
}

function lookupPoolLatency(url) {
  const trimmed = String(url ?? '').trim();
  if (!trimmed) return null;
  return poolLatencyByUrl.get(trimmed)
    || poolLatencyByUrl.get(trimmed.toLowerCase())
    || poolLatencyByOrigin.get(normalizePoolOriginKey(trimmed))
    || null;
}

function classifyLatencyEntry(entry) {
  if (!entry) return null;
  const ok = entry.ok !== false && entry.reachable !== false && !entry.error;
  const rawMs = entry.latency_ms ?? entry.rtt_ms ?? entry.ms;
  const ms = rawMs != null && Number.isFinite(Number(rawMs)) ? Math.max(0, Math.round(Number(rawMs))) : null;
  if (!ok || ms === null) {
    return { cls: 'latency-bad', text: t('poolLatencyUnreachable') };
  }
  const cls = ms < 60 ? 'latency-good' : ms <= 150 ? 'latency-warn' : 'latency-bad';
  return { cls, text: `${displayValue(ms)} ${t('unitMs')}` };
}

function renderPoolLatencyBadges() {
  const proxyAlias = $('una-proxy-upstream')?.value || 'kryptex';
  const regionGroups = [
    {
      containerId: 'una-pool-region-badges',
      selectId: 'una-pool-region',
      urls: {
        ru: 'stratum+tcp://ru-pool.unahash.com:3333',
        eu: 'stratum+tcp://eu-pool.unahash.com:3333',
        us: 'stratum+tcp://us-pool.unahash.com:3333',
        asia: 'stratum+tcp://asia-pool.unahash.com:3333'
      },
      onPick: updateUnaPoolPreview
    },
    {
      containerId: 'una-proxy-region-badges',
      selectId: 'una-proxy-region',
      urls: {
        ru: `wss://ru-pool.unahash.com:443/zec/proxy/${proxyAlias}`,
        eu: `wss://eu-pool.unahash.com:443/zec/proxy/${proxyAlias}`,
        us: `wss://us-pool.unahash.com:443/zec/proxy/${proxyAlias}`,
        asia: `wss://asia-pool.unahash.com:443/zec/proxy/${proxyAlias}`
      },
      onPick: updateUnaProxyPreview
    }
  ];

  for (const group of regionGroups) {
    const wrap = $(group.containerId);
    if (!wrap) continue;
    const selectedRegion = $(group.selectId)?.value || 'ru';
    wrap.replaceChildren();
    for (const code of ['ru', 'eu', 'us', 'asia']) {
      const entry = lookupPoolLatency(group.urls[code]);
      const info = classifyLatencyEntry(entry);
      const pill = element(
        'button',
        `pool-region-latency-pill${selectedRegion === code ? ' is-selected' : ''}${info ? ` ${info.cls}` : ''}`
      );
      pill.type = 'button';
      const label = code.toUpperCase();
      if (poolProbing && !info) {
        pill.textContent = `${label} · …`;
      } else if (info) {
        pill.textContent = `${label} · ${info.text}`;
      } else {
        pill.textContent = label;
      }
      pill.addEventListener('click', () => {
        const sel = $(group.selectId);
        if (sel) sel.value = code;
        group.onPick();
        renderPoolLatencyBadges();
      });
      wrap.append(pill);
    }
  }

  for (let i = 0; i < 3; i++) {
    const badge = $(`pool-slot-latency-${i}`);
    if (!badge) continue;
    const url = ($(`pool-url-${i}`)?.value ?? '').trim() || poolConfigSnapshot?.pools?.[i]?.url || '';
    if (!url) {
      badge.hidden = true;
      badge.textContent = '';
      continue;
    }
    const entry = lookupPoolLatency(url);
    const info = classifyLatencyEntry(entry);
    if (poolProbing && !info) {
      badge.hidden = false;
      badge.className = 'pool-slot-latency latency-pending tabular-nums';
      badge.textContent = '…';
    } else if (info) {
      badge.hidden = false;
      badge.className = `pool-slot-latency ${info.cls} tabular-nums`;
      badge.textContent = info.text;
    } else {
      badge.hidden = true;
      badge.textContent = '';
    }
  }
}

async function probePoolLatencies() {
  if (poolProbing || !poolConfigAvailable) return;
  poolProbing = true;
  poolProbeAutoTriggered = true;
  const btn = $('pools-probe-btn');
  if (btn) btn.disabled = true;
  const statusEl = $('pools-probe-status');
  if (statusEl) text('pools-probe-status', t('poolProbeRunning'));
  renderPoolLatencyBadges();

  const proxyAlias = $('una-proxy-upstream')?.value || 'kryptex';
  const candidates = [
    'stratum+tcp://ru-pool.unahash.com:3333',
    'stratum+tcp://eu-pool.unahash.com:3333',
    'stratum+tcp://us-pool.unahash.com:3333',
    'stratum+tcp://asia-pool.unahash.com:3333',
    `wss://ru-pool.unahash.com:443/zec/proxy/${proxyAlias}`,
    `wss://eu-pool.unahash.com:443/zec/proxy/${proxyAlias}`,
    `wss://us-pool.unahash.com:443/zec/proxy/${proxyAlias}`,
    `wss://asia-pool.unahash.com:443/zec/proxy/${proxyAlias}`
  ];
  for (let i = 0; i < 3; i++) {
    const slotUrl = ($(`pool-url-${i}`)?.value ?? '').trim() || poolConfigSnapshot?.pools?.[i]?.url || '';
    if (slotUrl) candidates.push(slotUrl);
  }
  const customEndpoint = buildCustomProxyUrl($('custom-proxy-endpoint')?.value, getCustomProxyAlias());
  if (customEndpoint) candidates.push(customEndpoint);

  const uniqueUrls = [...new Set(candidates.map(u => u.trim()).filter(Boolean))].slice(0, 16);
  try {
    const response = await fetch(poolsProbeApiPath, {
      method: 'POST',
      cache: 'no-store',
      credentials: 'same-origin',
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(16000) : undefined,
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ urls: uniqueUrls })
    });
    if (response.status === 401 || response.status === 403) {
      if (statusEl) text('pools-probe-status', t('updateSignInFailed'));
      return;
    }
    if (!response.ok) {
      if (statusEl) text('pools-probe-status', t('errorUnavailable'));
      return;
    }
    const data = await response.json().catch(() => null);
    const items = Array.isArray(data?.results) ? data.results
      : Array.isArray(data?.probes) ? data.probes
        : Array.isArray(data) ? data : [];
    let okCount = 0;
    for (const item of items) {
      const url = String(item?.url || item?.target || '').trim();
      if (!url) continue;
      poolLatencyByUrl.set(url, item);
      poolLatencyByUrl.set(url.toLowerCase(), item);
      const originKey = normalizePoolOriginKey(url);
      if (originKey) poolLatencyByOrigin.set(originKey, item);
      if (item.ok !== false && item.reachable !== false && !item.error) okCount++;
    }
    if (statusEl) {
      text('pools-probe-status', items.length
        ? t('poolProbeSummary', { ok: String(okCount), total: String(items.length) })
        : t('errorUnavailable'));
    }
  } catch {
    if (statusEl) text('pools-probe-status', t('errorUnavailable'));
  } finally {
    poolProbing = false;
    if (btn) btn.disabled = !poolConfigAvailable;
    renderPoolLatencyBadges();
  }
}

function maybeAutoProbePools() {
  if (!poolProbeAutoTriggered && poolConfigAvailable && main?.dataset?.view === 'pools') {
    void probePoolLatencies();
  }
}
window.maybeAutoProbePools = maybeAutoProbePools;

function parseWorkerLogin(rawWorker) {
  const value = String(rawWorker ?? '').trim();
  if (!value) return { mode: 'direct', account: '', worker: 'z15e' };
  const proxyMatch = /^proxy\.([a-z0-9-]+)\.(.+)$/i.exec(value);
  if (proxyMatch) {
    const alias = proxyMatch[1].toLowerCase();
    const rest = proxyMatch[2];
    const dot = rest.lastIndexOf('.');
    return {
      mode: 'una-proxy',
      alias: UNA_PROXY_ALIASES.has(alias) ? alias : 'kryptex',
      rawAlias: alias,
      account: dot > 0 ? rest.slice(0, dot) : rest,
      worker: dot > 0 ? rest.slice(dot + 1) : 'z15e'
    };
  }
  const unaMatch = /^(solo|pplns)\.(.+)$/i.exec(value);
  if (unaMatch) {
    const payout = unaMatch[1].toLowerCase();
    const rest = unaMatch[2];
    const dot = rest.lastIndexOf('.');
    return {
      mode: 'una-pool',
      payout,
      account: dot > 0 ? rest.slice(0, dot) : rest,
      worker: dot > 0 ? rest.slice(dot + 1) : 'z15e'
    };
  }
  const dot = value.lastIndexOf('.');
  return {
    mode: 'direct',
    account: dot > 0 ? value.slice(0, dot) : value,
    worker: dot > 0 ? value.slice(dot + 1) : 'z15e'
  };
}

function prefillPoolBuildersFromSlot0() {
  const slot0Url = ($('pool-url-0')?.value ?? '').trim();
  const slot0Worker = ($('pool-worker-0')?.value ?? '').trim();
  if (!slot0Worker) {
    updateUnaPoolPreview();
    updateUnaProxyPreview();
    updateCustomProxyPreview();
    return;
  }
  const parsed = parseWorkerLogin(slot0Worker);
  const directWorker = $('pool-direct-worker');
  if (directWorker && !directWorker.value.trim()) {
    directWorker.value = parsed.mode === 'direct'
      ? slot0Worker
      : [parsed.account, parsed.worker].filter(Boolean).join('.');
  }
  const unaAddr = $('una-pool-address');
  const unaWorker = $('una-pool-worker');
  const unaPayout = $('una-pool-payout');
  if (unaAddr && !unaAddr.value.trim() && parsed.account) unaAddr.value = parsed.account;
  if (unaWorker && (!unaWorker.value.trim() || unaWorker.value.trim() === 'z15e') && parsed.worker) {
    unaWorker.value = parsed.worker;
  }
  if (unaPayout && parsed.payout) unaPayout.value = parsed.payout;

  const proxyAccount = $('una-proxy-account');
  const proxyWorker = $('una-proxy-worker');
  const proxyUpstream = $('una-proxy-upstream');
  if (proxyAccount && !proxyAccount.value.trim() && parsed.account) proxyAccount.value = parsed.account;
  if (proxyWorker && (!proxyWorker.value.trim() || proxyWorker.value.trim() === 'z15e') && parsed.worker) {
    proxyWorker.value = parsed.worker;
  }
  if (proxyUpstream && parsed.alias) proxyUpstream.value = parsed.alias;

  const customEndpoint = $('custom-proxy-endpoint');
  const customAccount = $('custom-proxy-account');
  const customWorker = $('custom-proxy-worker');
  const customAliasSel = $('custom-proxy-alias-select');
  const customAliasInput = $('custom-proxy-alias-custom');
  if (customEndpoint && !customEndpoint.value.trim() && /^wss?:\/\//i.test(slot0Url) && !/\.unahash\.com\b/i.test(slot0Url)) {
    customEndpoint.value = slot0Url;
  }
  if (customAccount && !customAccount.value.trim() && parsed.account) customAccount.value = parsed.account;
  if (customWorker && (!customWorker.value.trim() || customWorker.value.trim() === 'z15e') && parsed.worker) {
    customWorker.value = parsed.worker;
  }
  if (customAliasSel && parsed.rawAlias) {
    const known = ['kryptex', 'viabtc', 'f2pool', '2miners', '2miners-solo', 'luxor'];
    if (known.includes(parsed.rawAlias)) {
      customAliasSel.value = parsed.rawAlias;
    } else {
      customAliasSel.value = 'custom';
      if (customAliasInput && !customAliasInput.value.trim()) customAliasInput.value = parsed.rawAlias;
    }
  }

  updateUnaPoolPreview();
  updateUnaProxyPreview();
  updateCustomProxyPreview();
}

function setPoolBuilderMode(mode) {
  poolBuilderMode = POOL_BUILDER_MODES.includes(mode) ? mode : 'direct';
  for (const name of POOL_BUILDER_MODES) {
    const panel = $(`pool-mode-${name}`);
    if (panel) panel.hidden = name !== poolBuilderMode;
    const tab = $(`pool-mode-tab-${name}`);
    if (tab) {
      tab.classList.toggle('active', name === poolBuilderMode);
      tab.setAttribute('aria-selected', String(name === poolBuilderMode));
    }
  }
  prefillPoolBuildersFromSlot0();
  renderPoolLatencyBadges();
}

function updateUnaPoolPreview() {
  const preview = $('una-pool-preview');
  if (!preview) return;
  const region = $('una-pool-region')?.value || 'ru';
  const payout = $('una-pool-payout')?.value || 'solo';
  const address = ($('una-pool-address')?.value ?? '').trim() || 't1YourZecAddress';
  const worker = ($('una-pool-worker')?.value ?? '').trim() || 'z15e';
  const endpoint = (UNA_REGION_ENDPOINTS[region] || UNA_REGION_ENDPOINTS.ru)[0];
  preview.textContent = `${endpoint} · ${payout}.${address}.${worker}`;
}

function updateUnaProxyPreview() {
  const preview = $('una-proxy-preview');
  if (!preview) return;
  const region = $('una-proxy-region')?.value || 'ru';
  const upstream = $('una-proxy-upstream')?.value || 'kryptex';
  const account = ($('una-proxy-account')?.value ?? '').trim() || 'account';
  const worker = ($('una-proxy-worker')?.value ?? '').trim() || 'z15e';
  const endpoint = unaProxyRegionEndpoints(region, upstream)[0];
  preview.textContent = `${endpoint} · proxy.${upstream}.${account}.${worker}`;
}

function updateCustomProxyPreview() {
  const sel = $('custom-proxy-alias-select')?.value || 'kryptex';
  const customWrap = $('custom-proxy-alias-custom-wrap');
  if (customWrap) customWrap.hidden = sel !== 'custom';
  const preview = $('custom-proxy-preview');
  if (!preview) return;
  const alias = getCustomProxyAlias() || 'kryptex';
  const rawEndpoint = ($('custom-proxy-endpoint')?.value ?? '').trim() || `wss://my-proxy.example.com:443/zec/proxy/${alias}`;
  const url = buildCustomProxyUrl(rawEndpoint, alias);
  const account = ($('custom-proxy-account')?.value ?? '').trim() || 'account';
  const worker = ($('custom-proxy-worker')?.value ?? '').trim() || 'z15e';
  preview.textContent = `${url} · proxy.${alias}.${account}.${worker}`;
}

function fillPoolSlots(urls, worker) {
  for (let i = 0; i < 3; i++) {
    const urlInput = $(`pool-url-${i}`);
    const workerInput = $(`pool-worker-${i}`);
    const passwordInput = $(`pool-password-${i}`);
    if (urlInput) urlInput.value = urls[i] ?? '';
    if (workerInput) workerInput.value = urls[i] ? (worker || workerInput.value) : '';
    if (passwordInput && !passwordInput.value && !passwordInput.placeholder) {
      passwordInput.placeholder = 'x';
    }
  }
  poolConfigDirty = true;
  renderPoolLatencyBadges();
}

function applyPoolTemplate() {
  const select = $('pool-template-select');
  if (!select) return;
  const urls = POOL_TEMPLATES[select.value];
  if (!urls) {
    text('pool-template-message', t('poolTemplateCustomHint'));
    return;
  }
  const quickWorker = ($('pool-direct-worker')?.value ?? '').trim();
  const primaryWorker = quickWorker || ($('pool-worker-0')?.value ?? '').trim();
  fillPoolSlots(urls, primaryWorker);
  text('pool-template-message', t('poolTemplateApplied'));
}

function applyUnaPoolBuilder() {
  const region = $('una-pool-region')?.value || 'ru';
  const payout = $('una-pool-payout')?.value || 'solo';
  const address = ($('una-pool-address')?.value ?? '').trim();
  const worker = ($('una-pool-worker')?.value ?? '').trim() || 'z15e';
  if (!address) {
    text('una-pool-message', t('poolUnaAddressRequired'));
    $('una-pool-address')?.focus?.();
    return;
  }
  const urls = UNA_REGION_ENDPOINTS[region] || UNA_REGION_ENDPOINTS.ru;
  const login = `${payout}.${address}.${worker}`;
  fillPoolSlots(urls, login);
  text('una-pool-message', t('poolBuilderApplied'));
}

function applyUnaProxyBuilder() {
  const region = $('una-proxy-region')?.value || 'ru';
  const upstream = $('una-proxy-upstream')?.value || 'kryptex';
  const account = ($('una-proxy-account')?.value ?? '').trim();
  const worker = ($('una-proxy-worker')?.value ?? '').trim() || 'z15e';
  if (!account) {
    text('una-proxy-message', t('poolProxyAccountRequired'));
    $('una-proxy-account')?.focus?.();
    return;
  }
  const urls = unaProxyRegionEndpoints(region, upstream);
  const login = `proxy.${upstream}.${account}.${worker}`;
  fillPoolSlots(urls, login);
  text('una-proxy-message', t('poolBuilderApplied'));
}

function applyCustomProxyBuilder() {
  const alias = getCustomProxyAlias();
  if (!alias || !/^[a-z0-9-]+$/.test(alias)) {
    text('custom-proxy-message', t('poolCustomProxyAliasRequired'));
    $('custom-proxy-alias-custom')?.focus?.();
    return;
  }
  const rawEndpoint = ($('custom-proxy-endpoint')?.value ?? '').trim();
  if (!rawEndpoint) {
    text('custom-proxy-message', t('poolCustomProxyEndpointRequired'));
    $('custom-proxy-endpoint')?.focus?.();
    return;
  }
  const account = ($('custom-proxy-account')?.value ?? '').trim();
  if (!account) {
    text('custom-proxy-message', t('poolProxyAccountRequired'));
    $('custom-proxy-account')?.focus?.();
    return;
  }
  const worker = ($('custom-proxy-worker')?.value ?? '').trim() || 'z15e';
  const builtUrl = buildCustomProxyUrl(rawEndpoint, alias);
  const login = `proxy.${alias}.${account}.${worker}`;
  fillPoolSlots([builtUrl, '', ''], login);
  text('custom-proxy-message', t('poolBuilderApplied'));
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
    presetApplyBtn.disabled = poolConfigSaving;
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
    const linked = poolConfigSnapshot?.linked_profiles?.[preset.id];
    if (Array.isArray(linked) && linked.length > 0) {
      const linkBadge = element('a', 'tag tag-accent preset-linked-profiles',
        t('poolPresetLinkedProfiles', { profiles: linked.join(', ') }));
      linkBadge.href = '/overview/profiles';
      linkBadge.dataset.goto = 'profiles';
      titleLine.append(linkBadge);
    }
    meta.append(titleLine);

    const firstPool = Array.isArray(preset.pools) ? preset.pools[0] : null;
    if (firstPool) {
      const detailParts = [firstPool.url, firstPool.worker].filter(Boolean);
      if (preset.pools.length > 1) detailParts.push(`+${preset.pools.length - 1}`);
      meta.append(element('span', 'preset-detail', detailParts.join(' · ')));
    }

    const actions = element('div', 'preset-actions');
    if (isActive) {
      actions.append(element('span', 'tag tag-good', t('poolPresetActive')));
    } else {
      const activateBtn = element('button', 'secondary-button btn-sm', t('poolPresetActivate'));
      activateBtn.type = 'button';
      activateBtn.disabled = poolConfigSaving;
      activateBtn.addEventListener('click', () => void activatePoolPreset(preset.id));
      actions.append(activateBtn);
    }

    const loadBtn = element('button', 'secondary-button btn-sm', t('poolPresetLoad'));
    loadBtn.type = 'button';
    loadBtn.disabled = poolConfigSaving;
    loadBtn.addEventListener('click', () => loadPresetIntoEditor(preset));

    const delBtn = element('button', 'secondary-button btn-sm danger-button', t('poolPresetDelete'));
    delBtn.type = 'button';
    delBtn.disabled = poolConfigSaving;
    delBtn.addEventListener('click', () => void deletePoolPreset(preset));

    actions.append(loadBtn, delBtn);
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

function collectPoolEntriesResult(existingList) {
  const existing = Array.isArray(existingList) ? existingList : [];
  const pools = [];
  const slot0Worker = ($('pool-worker-0')?.value ?? '').trim();
  for (let i = 0; i < 3; i++) {
    const url = ($(`pool-url-${i}`)?.value ?? '').trim();
    const workerInput = $(`pool-worker-${i}`);
    let worker = (workerInput?.value ?? '').trim();
    const password = $(`pool-password-${i}`)?.value ?? '';
    if (!url && !worker && !password) continue;
    if (url && !worker && i > 0 && slot0Worker) {
      worker = slot0Worker;
      if (workerInput) workerInput.value = worker;
    }
    if (!url) {
      $(`pool-url-${i}`)?.focus?.();
      return { pools: null, error: t('poolsMissingUrlSlot', { slot: String(i + 1) }) };
    }
    if (!worker) {
      workerInput?.focus?.();
      return { pools: null, error: t('poolsMissingWorkerSlot', { slot: String(i + 1) }) };
    }
    const targetIndex = pools.length;
    const entry = { url, worker };
    if (password !== '') {
      entry.password = password;
    } else if (existing[i]?.password_set && targetIndex === i) {
      // Preserve stored password when staying in same slot.
    } else if (existing[i]?.password_set) {
      $(`pool-password-${i}`)?.focus?.();
      return { pools: null, error: t('poolsValidationError') };
    } else {
      entry.password = 'x';
    }
    pools.push(entry);
  }
  if (!pools.length) return { pools: null, error: t('poolsValidationError') };
  return { pools, error: null };
}

function collectPoolEntries(existingList) {
  return collectPoolEntriesResult(existingList).pools;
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
  const probeBtn = $('pools-probe-btn');
  if (probeBtn) probeBtn.disabled = poolProbing || !poolConfigAvailable;
  renderPoolPresets();
  renderOverviewQuickControls();
  if (typeof renderScheduleView === 'function') renderScheduleView();
  if (!poolConfigAvailable || !poolConfigSnapshot || poolConfigDirty) {
    renderPoolLatencyBadges();
    return;
  }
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
  prefillPoolBuildersFromSlot0();
  renderPoolLatencyBadges();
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
    maybeAutoProbePools();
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
  const { pools, error: validationError } = collectPoolEntriesResult(editingPresetPools ?? poolConfigSnapshot.pools);
  if (!pools) {
    text('pools-save-message', validationError || t('poolsValidationError'));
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
  const { pools, error: validationError } = collectPoolEntriesResult(editingPresetPools ?? poolConfigSnapshot.pools);
  if (!name || name.length > 64) {
    text('pools-save-message', t('poolPresetNameRequired'));
    return;
  }
  if (!pools) {
    text('pools-save-message', validationError || t('poolPresetNameRequired'));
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
      else text('pool-template-message', t('poolTemplateCustomHint'));
    });
  }
  const templateApply = $('pool-template-apply');
  if (templateApply) {
    templateApply.addEventListener('click', applyPoolTemplate);
  }
  for (const modeName of POOL_BUILDER_MODES) {
    const tabBtn = $(`pool-mode-tab-${modeName}`);
    if (tabBtn) tabBtn.addEventListener('click', () => setPoolBuilderMode(modeName));
  }
  const probeBtn = $('pools-probe-btn');
  if (probeBtn) probeBtn.addEventListener('click', () => void probePoolLatencies());
  for (const id of ['una-pool-region', 'una-pool-payout', 'una-pool-address', 'una-pool-worker']) {
    const el = $(id);
    if (el) {
      el.addEventListener('input', () => { updateUnaPoolPreview(); renderPoolLatencyBadges(); });
      el.addEventListener('change', () => { updateUnaPoolPreview(); renderPoolLatencyBadges(); });
    }
  }
  const unaPoolApply = $('una-pool-apply');
  if (unaPoolApply) unaPoolApply.addEventListener('click', applyUnaPoolBuilder);
  for (const id of ['una-proxy-region', 'una-proxy-upstream', 'una-proxy-account', 'una-proxy-worker']) {
    const el = $(id);
    if (el) {
      el.addEventListener('input', () => { updateUnaProxyPreview(); renderPoolLatencyBadges(); });
      el.addEventListener('change', () => { updateUnaProxyPreview(); renderPoolLatencyBadges(); });
    }
  }
  const unaProxyApply = $('una-proxy-apply');
  if (unaProxyApply) unaProxyApply.addEventListener('click', applyUnaProxyBuilder);
  for (const id of ['custom-proxy-endpoint', 'custom-proxy-alias-select', 'custom-proxy-alias-custom', 'custom-proxy-account', 'custom-proxy-worker']) {
    const el = $(id);
    if (el) {
      el.addEventListener('input', updateCustomProxyPreview);
      el.addEventListener('change', updateCustomProxyPreview);
    }
  }
  const customProxyApply = $('custom-proxy-apply');
  if (customProxyApply) customProxyApply.addEventListener('click', applyCustomProxyBuilder);
  const reconnectBtn = $('pools-reconnect-btn');
  if (reconnectBtn) {
    reconnectBtn.addEventListener('click', () => void reconnectPool());
  }
  const presetApplyBtn = $('pool-active-preset-apply');
  if (presetApplyBtn) {
    presetApplyBtn.addEventListener('click', () => {
      const presets = Array.isArray(poolConfigSnapshot?.presets) ? poolConfigSnapshot.presets : [];
      if (!presets.length) {
        text('pools-presets-message', t('poolBookEmpty'));
        return;
      }
      const id = $('pool-active-preset-select')?.value;
      if (!id) {
        text('pools-presets-message', t('poolPresetSelectHint'));
        return;
      }
      if (id === poolConfigSnapshot?.active_preset_id) {
        text('pools-presets-message', t('poolPresetAlreadyActive'));
        return;
      }
      void activatePoolPreset(id);
    });
  }
  updateUnaPoolPreview();
  updateUnaProxyPreview();
  updateCustomProxyPreview();
  renderPoolLatencyBadges();
  for (let i = 0; i < 3; i++) {
    for (const prefix of ['pool-url', 'pool-worker', 'pool-password']) {
      const input = $(`${prefix}-${i}`);
      if (input) {
        input.addEventListener('input', () => {
          poolConfigDirty = true;
          if (prefix === 'pool-url') renderPoolLatencyBadges();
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
