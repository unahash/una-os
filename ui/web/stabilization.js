'use strict';
// Flexible Per-Board Thermal Stabilization UI (/overview/stabilization)
// backed by GET/POST /api/v1/stabilization.

const stabApiPath = '/api/v1/stabilization';

const stabPhaseKeys = new Map([
  ['normal', 'stabPhaseNormal'],
  ['throttling', 'stabPhaseThrottling'],
  ['fast_throttling', 'stabPhaseFastThrottling'],
  ['recovering', 'stabPhaseRecovering'],
  ['neighbor_assist', 'stabPhaseNeighborAssist'],
  ['floor_reached', 'stabPhaseFloorReached'],
  ['cutoff', 'stabPhaseCutoff'],
  ['disabled', 'stabPhaseDisabled']
]);

const stabReasonKeys = new Map([
  ['ok', 'stabReasonOk'],
  ['soft_temp', 'stabReasonSoftTemp'],
  ['fast_temp', 'stabReasonFastTemp'],
  ['neighbor_heat', 'stabReasonNeighborHeat'],
  ['cool_recover', 'stabReasonCoolRecover'],
  ['at_min_freq', 'stabReasonAtMinFreq'],
  ['fast_heat_stop', 'stabReasonFastHeatStop'],
  ['disabled', 'stabReasonDisabled']
]);

const stabEventKindKeys = new Map([
  ['throttle', 'stabEventThrottle'],
  ['fast_throttle', 'stabEventFastThrottle'],
  ['neighbor_throttle', 'stabEventNeighborThrottle'],
  ['recover', 'stabEventRecover'],
  ['fast_heat_stop', 'stabEventFastHeatStop']
]);

let stabAuthRequired = false;
let stabAvailable = false;
let stabLoading = false;
let stabSaving = false;
let stabData = null;
let stabSelectedProfile = null;
let stabEditingPresetId = null;
let stabDraft = null;
let stabDirty = false;
let stabFormSeededProfile = null;
let stabPendingProfileLink = null;

window.openStabilizationForProfile = function openStabilizationForProfile(profileName) {
  if (!profileName) return;
  stabPendingProfileLink = String(profileName);
  stabEditingPresetId = null;
  stabSelectedProfile = String(profileName);
  stabFormSeededProfile = null;
  markStabDirty(false);
};

function getStabPresets() {
  return Array.isArray(stabData?.stabilization_presets) ? stabData.stabilization_presets : [];
}

function getStabProfilesLinkedToPreset(presetId) {
  if (!presetId) return [];
  return getStabProfiles()
    .filter(p => p?.stabilization_preset_id === presetId)
    .map(p => p.name);
}

function summarizeStabPresetConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') return '80/85/90 °C';
  if (cfg.enabled === false) return t('stabPhaseDisabled');
  const rec = Number.isFinite(Number(cfg.recover_below_c)) ? Math.round(Number(cfg.recover_below_c)) : 80;
  const thr = Number.isFinite(Number(cfg.throttle_from_c)) ? Math.round(Number(cfg.throttle_from_c)) : 85;
  const fast = Number.isFinite(Number(cfg.fast_throttle_from_c)) ? Math.round(Number(cfg.fast_throttle_from_c)) : 90;
  const hasBoards = cfg.board_overrides && typeof cfg.board_overrides === 'object'
    && Object.keys(cfg.board_overrides).length > 0;
  const hasGlobal = Array.isArray(cfg.safe_frequencies_mhz) && cfg.safe_frequencies_mhz.length > 0;
  const base = `${displayValue(rec)}/${displayValue(thr)}/${displayValue(fast)} °C`;
  if (hasBoards) return `${base} · ${t('stabLadderModeBoard')}`;
  if (hasGlobal) return `${base} · ${t('stabLadderModeTemplate')}`;
  return base;
}

function makeStabPresetId(name) {
  const existing = new Set(getStabPresets().map(p => p.id));
  const slug = String(name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28) || 'preset';
  let candidate = `stab-${slug}`;
  if (!existing.has(candidate)) return candidate;
  for (let i = 2; i < 1000; i++) {
    candidate = `stab-${slug}-${i}`;
    if (!existing.has(candidate)) return candidate;
  }
  return `stab-${Date.now()}`;
}

function stabDefaultConfig() {
  return {
    enabled: true,
    recover_below_c: 80,
    throttle_from_c: 85,
    fast_throttle_from_c: 90,
    step_down_mhz: 10,
    step_down_interval_secs: 15,
    fast_heat_stop_secs: 15,
    recover_hold_secs: 120,
    recover_step_mhz: 25,
    min_freq_mhz: 500,
    throttle_neighbors_on_sustained_heat: true,
    safe_frequencies_mhz: [],
    board_overrides: {}
  };
}

function normalizeFreqLadder(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  for (const raw of list) {
    const num = Math.round(Number(raw));
    if (Number.isInteger(num) && num >= 100 && num <= 2000) {
      seen.add(num);
    }
  }
  return Array.from(seen).sort((a, b) => b - a);
}

function parseFreqLadderInput(rawText) {
  const parts = String(rawText ?? '')
    .split(/[\s,;]+/)
    .map(part => part.trim())
    .filter(Boolean);
  const parsed = [];
  for (const part of parts) {
    const num = Number(part);
    if (Number.isInteger(num) && num >= 100 && num <= 2000) {
      parsed.push(num);
    }
  }
  return parsed;
}

function cloneStabConfig(raw) {
  const base = stabDefaultConfig();
  const src = raw && typeof raw === 'object' ? raw : {};
  const overrides = {};
  if (src.board_overrides && typeof src.board_overrides === 'object') {
    for (const [key, val] of Object.entries(src.board_overrides)) {
      if (!val || typeof val !== 'object') continue;
      const entry = {};
      for (const [k, v] of Object.entries(val)) {
        if (v === null || v === undefined) continue;
        if (k === 'safe_frequencies_mhz') {
          entry.safe_frequencies_mhz = normalizeFreqLadder(v);
        } else {
          entry[k] = v;
        }
      }
      overrides[String(key)] = entry;
    }
  }
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : base.enabled,
    recover_below_c: Number.isFinite(Number(src.recover_below_c)) ? Math.round(Number(src.recover_below_c)) : base.recover_below_c,
    throttle_from_c: Number.isFinite(Number(src.throttle_from_c)) ? Math.round(Number(src.throttle_from_c)) : base.throttle_from_c,
    fast_throttle_from_c: Number.isFinite(Number(src.fast_throttle_from_c)) ? Math.round(Number(src.fast_throttle_from_c)) : base.fast_throttle_from_c,
    step_down_mhz: Number.isFinite(Number(src.step_down_mhz)) ? Math.round(Number(src.step_down_mhz)) : base.step_down_mhz,
    step_down_interval_secs: Number.isFinite(Number(src.step_down_interval_secs)) ? Math.round(Number(src.step_down_interval_secs)) : base.step_down_interval_secs,
    fast_heat_stop_secs: Number.isFinite(Number(src.fast_heat_stop_secs)) ? Math.round(Number(src.fast_heat_stop_secs)) : base.fast_heat_stop_secs,
    recover_hold_secs: Number.isFinite(Number(src.recover_hold_secs)) ? Math.round(Number(src.recover_hold_secs)) : base.recover_hold_secs,
    recover_step_mhz: Number.isFinite(Number(src.recover_step_mhz)) ? Math.round(Number(src.recover_step_mhz)) : base.recover_step_mhz,
    min_freq_mhz: Number.isFinite(Number(src.min_freq_mhz)) ? Math.round(Number(src.min_freq_mhz)) : base.min_freq_mhz,
    throttle_neighbors_on_sustained_heat: typeof src.throttle_neighbors_on_sustained_heat === 'boolean'
      ? src.throttle_neighbors_on_sustained_heat
      : base.throttle_neighbors_on_sustained_heat,
    safe_frequencies_mhz: normalizeFreqLadder(src.safe_frequencies_mhz),
    board_overrides: overrides
  };
}

function getStabProfiles() {
  return Array.isArray(stabData?.profiles) ? stabData.profiles : [];
}

function getSelectedStabProfileObj() {
  const profiles = getStabProfiles();
  if (!profiles.length) return null;
  if (stabSelectedProfile) {
    const match = profiles.find(p => p?.name === stabSelectedProfile);
    if (match) return match;
  }
  return profiles[0];
}

function getStabBoardCount() {
  const raw = Number(stabData?.board_count);
  if (Number.isInteger(raw) && raw >= 1 && raw <= 8) return raw;
  return 3;
}

function getScannerWorkingFreqs(key) {
  const map = stabData?.scanner_working_freqs;
  if (!map || typeof map !== 'object') return [];
  return normalizeFreqLadder(map[String(key)]);
}

function formatStabTime(unixSeconds) {
  if (!Number.isFinite(Number(unixSeconds)) || Number(unixSeconds) <= 0) return '—';
  try {
    return new Intl.DateTimeFormat(uiLocale, {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      month: 'short',
      day: '2-digit'
    }).format(new Date(Number(unixSeconds) * 1000));
  } catch {
    return new Date(Number(unixSeconds) * 1000).toISOString();
  }
}

function markStabDirty(dirty = true) {
  stabDirty = dirty;
  const badge = $('stab-dirty-badge');
  if (badge) badge.hidden = !stabDirty;
}

async function stabRequest(method = 'GET', body = undefined, query = '') {
  const options = {
    method,
    cache: 'no-store',
    credentials: 'same-origin',
    signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined,
    headers: { Accept: 'application/json' }
  };
  if (body !== undefined) {
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  const response = await fetch(stabApiPath + query, options);
  if (response.status === 401) {
    throw Object.assign(new Error(t('updateSignInFailed')), { status: 401 });
  }
  if (response.status === 409) {
    throw Object.assign(new Error(t('stabConflictError')), { status: 409 });
  }
  if (response.status === 400) {
    let msg = '';
    try {
      const errData = await response.json();
      if (typeof errData?.error === 'string' && errData.error.trim()) {
        msg = errData.error.trim();
      }
    } catch {
      // Fallback to localized validation error below
    }
    throw Object.assign(new Error(msg || t('stabValidationError')), { status: 400 });
  }
  if (!response.ok) {
    throw Object.assign(new Error(t('errorUnavailable')), { status: response.status });
  }
  return response.json();
}

function seedStabDraftFromProfile(profileName, force = false) {
  if (stabEditingPresetId) {
    const preset = getStabPresets().find(p => p.id === stabEditingPresetId);
    if (preset) {
      if (force || !stabDraft) {
        stabDraft = cloneStabConfig(preset.config);
        markStabDirty(false);
      }
      return;
    }
    stabEditingPresetId = null;
  }
  const profiles = getStabProfiles();
  if (!profiles.length) {
    stabSelectedProfile = null;
    if (force || !stabDraft) stabDraft = stabDefaultConfig();
    return;
  }
  const requested = stabPendingProfileLink || profileName;
  stabPendingProfileLink = null;
  let target = profiles.find(p => p?.name === requested);
  if (!target) {
    const preferred = stabData?.active_profile_name || stabData?.selected_profile_name;
    target = profiles.find(p => p?.name === preferred) || profiles[0];
  }
  stabSelectedProfile = target.name;
  if (force || stabFormSeededProfile !== target.name) {
    stabDraft = cloneStabConfig(target.stabilization);
    stabFormSeededProfile = target.name;
    markStabDirty(false);
  }
}

function renderStabPresetsCard() {
  const list = $('stab-presets-list');
  const bindWrap = $('stab-profile-preset-bind-wrap');
  const bindSelect = $('stab-profile-preset-select');
  const modeBanner = $('stab-edit-mode-banner');
  const presets = getStabPresets();
  const activeProfile = getSelectedStabProfileObj();

  if (bindWrap) bindWrap.hidden = Boolean(stabEditingPresetId) || !activeProfile;
  if (bindSelect && activeProfile) {
    bindSelect.replaceChildren(new Option(t('stabProfilePresetCustomOpt'), ''));
    for (const preset of presets) {
      bindSelect.append(new Option(`${preset.name} (${summarizeStabPresetConfig(preset.config)})`, preset.id));
    }
    const boundId = activeProfile.stabilization_preset_id || '';
    if (boundId && !presets.some(p => p.id === boundId)) {
      bindSelect.append(new Option(boundId, boundId));
    }
    bindSelect.value = boundId;
    bindSelect.disabled = stabSaving;
  }

  if (list) {
    list.replaceChildren();
    if (!presets.length) {
      list.append(element('p', 'muted stab-presets-empty', t('stabPresetsEmpty')));
    } else {
      for (const preset of presets) {
        const linked = getStabProfilesLinkedToPreset(preset.id);
        const isEditing = stabEditingPresetId === preset.id;
        const isProfileBound = !stabEditingPresetId && activeProfile?.stabilization_preset_id === preset.id;
        const btn = element('button',
          isEditing ? 'stab-preset-pill is-editing'
            : isProfileBound ? 'stab-preset-pill is-bound'
              : 'stab-preset-pill');
        btn.type = 'button';
        btn.disabled = stabSaving;
        const top = element('div', 'stab-preset-pill-head');
        top.append(element('strong', '', preset.name));
        top.append(element('span', linked.length ? 'tag tag-accent' : 'tag',
          t('stabPresetLinkedCount', { count: displayValue(linked.length) })));
        const meta = element('span', 'muted stab-preset-pill-meta tabular-nums',
          summarizeStabPresetConfig(preset.config));
        btn.append(top, meta);
        btn.addEventListener('click', () => {
          stabEditingPresetId = preset.id;
          stabDraft = cloneStabConfig(preset.config);
          markStabDirty(false);
          if ($('stab-preset-message')) text('stab-preset-message', '');
          if ($('stab-save-message')) text('stab-save-message', '');
          renderStabilizationView(true);
        });
        list.append(btn);
      }
    }
  }

  const editingPreset = stabEditingPresetId
    ? presets.find(p => p.id === stabEditingPresetId) : null;
  if (modeBanner) {
    modeBanner.hidden = !editingPreset;
    if (editingPreset) {
      const linked = getStabProfilesLinkedToPreset(editingPreset.id);
      if ($('stab-edit-mode-title')) {
        text('stab-edit-mode-title', t('stabEditingPresetTitle', { name: editingPreset.name }));
      }
      if ($('stab-edit-mode-linked')) {
        text('stab-edit-mode-linked', linked.length
          ? t('stabPresetLinkedProfiles', { profiles: linked.map(n => `«${n}»`).join(', ') })
          : t('stabPresetUnlinked'));
      }
    }
  }

  const updateBtn = $('stab-update-preset-btn');
  if (updateBtn) updateBtn.disabled = stabSaving || !editingPreset;
  const deleteBtn = $('stab-delete-preset-btn');
  if (deleteBtn) deleteBtn.disabled = stabSaving || !editingPreset;
  const saveAsBtn = $('stab-save-as-preset-btn');
  if (saveAsBtn) saveAsBtn.disabled = stabSaving;
  const saveBtn = $('stab-save-btn');
  if (saveBtn) {
    saveBtn.textContent = editingPreset ? t('stabUpdatePresetBtn') : t('stabSaveBtn');
  }
}

function renderStabProfileSelect() {
  const select = $('stab-profile-select');
  if (!select) return;
  const profiles = getStabProfiles();
  const activeName = stabData?.active_profile_name;
  const nextItems = profiles.map(prof => {
    const suffix = activeName && prof.name === activeName ? ` (${t('stabActiveProfileTag')})` : '';
    return { value: String(prof.name ?? ''), label: `${prof.name}${suffix}` };
  });
  const currentItems = Array.from(select.children).map(opt => `${opt.value}|${opt.textContent}`);
  const sameOptions = currentItems.length === nextItems.length
    && currentItems.every((sig, idx) => sig === `${nextItems[idx].value}|${nextItems[idx].label}`);
  if (!sameOptions) {
    select.replaceChildren();
    for (const item of nextItems) {
      const opt = document.createElement('option');
      opt.value = item.value;
      opt.textContent = item.label;
      select.append(opt);
    }
  }
  if (stabSelectedProfile && select.value !== stabSelectedProfile) {
    select.value = stabSelectedProfile;
  }
  select.disabled = stabSaving || profiles.length === 0;
}

function renderFreqChips(container, freqs, onRemove) {
  if (!container) return;
  container.replaceChildren();
  const list = normalizeFreqLadder(freqs);
  if (!list.length) {
    container.append(element('span', 'muted stab-ladder-empty', t('stabLadderAutoMode')));
    return;
  }
  for (const freq of list) {
    const chip = element('span', 'stab-freq-chip');
    chip.append(element('span', 'tabular-nums', `${displayValue(freq)} MHz`));
    const rm = element('button', 'stab-freq-chip-remove', '×');
    rm.type = 'button';
    rm.setAttribute('aria-label', t('stabRemoveFreqAria', { freq: displayValue(freq) }));
    rm.addEventListener('click', () => onRemove(freq));
    chip.append(rm);
    container.append(chip);
  }
}

function renderStabGlobalForm() {
  if (!stabDraft) return;
  const setVal = (id, val) => {
    const el = $(id);
    if (el) el.value = String(val);
  };
  const enabledCb = $('stab-enabled');
  if (enabledCb) enabledCb.checked = Boolean(stabDraft.enabled);
  const neighborsCb = $('stab-neighbors');
  if (neighborsCb) neighborsCb.checked = Boolean(stabDraft.throttle_neighbors_on_sustained_heat);

  setVal('stab-recover-below', stabDraft.recover_below_c);
  setVal('stab-throttle-from', stabDraft.throttle_from_c);
  setVal('stab-fast-throttle-from', stabDraft.fast_throttle_from_c);
  setVal('stab-step-down-mhz', stabDraft.step_down_mhz);
  setVal('stab-step-down-interval', stabDraft.step_down_interval_secs);
  setVal('stab-fast-heat-stop', stabDraft.fast_heat_stop_secs);
  setVal('stab-recover-hold', stabDraft.recover_hold_secs);
  setVal('stab-recover-step-mhz', stabDraft.recover_step_mhz);
  setVal('stab-min-freq', stabDraft.min_freq_mhz);

  renderFreqChips($('stab-global-ladder-chips'), stabDraft.safe_frequencies_mhz, freq => {
    stabDraft.safe_frequencies_mhz = stabDraft.safe_frequencies_mhz.filter(f => f !== freq);
    markStabDirty(true);
    renderStabGlobalLadderOnly();
    renderStabBoardCards();
  });

  updateStabScannerButtons();
}

function renderStabGlobalLadderOnly() {
  if (!stabDraft) return;
  renderFreqChips($('stab-global-ladder-chips'), stabDraft.safe_frequencies_mhz, freq => {
    stabDraft.safe_frequencies_mhz = stabDraft.safe_frequencies_mhz.filter(f => f !== freq);
    markStabDirty(true);
    renderStabGlobalLadderOnly();
    renderStabBoardCards();
  });
  const clearBtn = $('stab-global-ladder-clear');
  if (clearBtn) clearBtn.disabled = stabSaving || !stabDraft.safe_frequencies_mhz.length;
}

function updateStabScannerButtons() {
  const globalBtn = $('stab-global-ladder-scanner');
  if (globalBtn) {
    const globalFreqs = getScannerWorkingFreqs('global');
    globalBtn.disabled = stabSaving || globalFreqs.length === 0;
  }
  const clearBtn = $('stab-global-ladder-clear');
  if (clearBtn) {
    clearBtn.disabled = stabSaving || !stabDraft?.safe_frequencies_mhz?.length;
  }
  const count = getStabBoardCount();
  for (let i = 1; i <= count; i++) {
    const btn = $(`stab-board-scanner-${i}`);
    if (btn) {
      const boardFreqs = getScannerWorkingFreqs(String(i));
      const fallback = boardFreqs.length ? boardFreqs : getScannerWorkingFreqs('global');
      btn.disabled = stabSaving || fallback.length === 0;
    }
  }
}

function formatBoardOverrideSummary(override) {
  if (!override) return t('stabBoardInherits');
  const parts = [];
  const ladder = normalizeFreqLadder(override.safe_frequencies_mhz);
  if (ladder.length) {
    const preview = ladder.slice(0, 4).map(f => displayValue(f)).join(' → ');
    const more = ladder.length > 4 ? ` (+${displayValue(ladder.length - 4)})` : '';
    parts.push(t('stabBoardSummaryLadder', { ladder: `${preview}${more}` }));
  }
  if (override.throttle_from_c != null) {
    parts.push(t('stabBoardSummaryFromTemp', { temp: displayValue(override.throttle_from_c) }));
  }
  if (override.step_down_mhz != null && !ladder.length) {
    parts.push(t('stabBoardSummaryStep', { step: displayValue(override.step_down_mhz) }));
  }
  if (override.min_freq_mhz != null) {
    parts.push(t('stabBoardSummaryMinFreq', { freq: displayValue(override.min_freq_mhz) }));
  }
  if (!parts.length) {
    return t('stabBoardCustomActive');
  }
  return parts.join(' · ');
}

function generateLadderForBoard(boardNum) {
  if (!stabDraft) return [];
  const key = String(boardNum);
  const ov = stabDraft.board_overrides[key] || {};
  const profile = getSelectedStabProfileObj();
  const boardSpecificFreq = Array.isArray(profile?.board_mhz) ? profile.board_mhz[boardNum - 1] : null;
  const startFreq = Math.round(Number(boardSpecificFreq ?? profile?.frequency_mhz ?? 850));
  const minFreq = Math.round(Number(ov.min_freq_mhz ?? stabDraft.min_freq_mhz ?? 500));
  const step = Math.max(1, Math.round(Number(ov.step_down_mhz ?? stabDraft.step_down_mhz ?? 25)));
  const hi = Math.max(100, Math.min(2000, Number.isFinite(startFreq) ? startFreq : 850));
  const lo = Math.max(100, Math.min(hi, Number.isFinite(minFreq) ? minFreq : 500));
  const result = [];
  for (let f = hi; f >= lo && result.length < 64; f -= step) {
    result.push(f);
  }
  if (result.length < 64 && result[result.length - 1] !== lo) {
    result.push(lo);
  }
  return normalizeFreqLadder(result);
}

function updateBoardSummaryBadge(boardNum) {
  const key = String(boardNum);
  const badge = $(`stab-board-badge-${boardNum}`);
  if (!badge || !stabDraft) return;
  const ov = stabDraft.board_overrides[key];
  badge.textContent = formatBoardOverrideSummary(ov);
  badge.className = ov ? 'tag tag-good stab-board-summary' : 'tag stab-board-summary';
}

function renderStabBoardCards() {
  const container = $('stab-boards-list');
  if (!container || !stabDraft) return;
  container.replaceChildren();
  const boardCount = getStabBoardCount();

  for (let i = 1; i <= boardCount; i++) {
    const key = String(i);
    const hasOverride = Object.hasOwn(stabDraft.board_overrides, key);
    const ov = hasOverride ? stabDraft.board_overrides[key] : null;

    const card = element('div', hasOverride ? 'stab-board-card is-custom' : 'stab-board-card');
    card.dataset.board = key;

    const head = element('div', 'stab-board-card-head');
    const titleWrap = element('div', 'stab-board-card-title');
    titleWrap.append(element('strong', '', t('stabBoardN', { n: displayValue(i) })));
    const badge = element('span', hasOverride ? 'tag tag-good stab-board-summary' : 'tag stab-board-summary',
      formatBoardOverrideSummary(ov));
    badge.id = `stab-board-badge-${i}`;
    titleWrap.append(badge);

    const toggleLabel = element('label', 'checkbox-inline stab-board-toggle');
    const toggleCb = document.createElement('input');
    toggleCb.type = 'checkbox';
    toggleCb.id = `stab-board-override-${i}`;
    toggleCb.checked = hasOverride;
    toggleCb.addEventListener('change', () => {
      if (toggleCb.checked) {
        stabDraft.board_overrides[key] = stabDraft.board_overrides[key] || {};
      } else {
        delete stabDraft.board_overrides[key];
      }
      markStabDirty(true);
      renderStabBoardCards();
    });
    toggleLabel.append(toggleCb, element('span', '', t('stabBoardCustomToggle', { n: displayValue(i) })));
    head.append(titleWrap, toggleLabel);
    card.append(head);

    if (hasOverride && ov) {
      const body = element('div', 'stab-board-card-body');

      // Per-board safe frequency ladder
      const ladderWrap = element('div', 'stab-ladder-box');
      ladderWrap.append(element('span', 'field-label', t('stabBoardSafeFreqsLabel', { n: displayValue(i) })));
      const chipsEl = element('div', 'stab-freq-chips');
      chipsEl.id = `stab-board-chips-${i}`;
      const redrawBoardChips = () => {
        renderFreqChips(chipsEl, ov.safe_frequencies_mhz ?? [], freq => {
          const next = normalizeFreqLadder(ov.safe_frequencies_mhz ?? []).filter(f => f !== freq);
          if (next.length) ov.safe_frequencies_mhz = next;
          else delete ov.safe_frequencies_mhz;
          markStabDirty(true);
          redrawBoardChips();
          updateBoardSummaryBadge(i);
        });
      };
      redrawBoardChips();
      ladderWrap.append(chipsEl);

      const controls = element('div', 'stab-ladder-controls');
      const ladderInput = document.createElement('input');
      ladderInput.type = 'text';
      ladderInput.id = `stab-board-ladder-input-${i}`;
      ladderInput.inputMode = 'numeric';
      ladderInput.autocomplete = 'off';
      ladderInput.placeholder = '840, 815, 780, 750';

      const applyBoardInput = () => {
        const added = parseFreqLadderInput(ladderInput.value);
        if (!added.length) return;
        ov.safe_frequencies_mhz = normalizeFreqLadder([...(ov.safe_frequencies_mhz ?? []), ...added]);
        ladderInput.value = '';
        markStabDirty(true);
        redrawBoardChips();
        updateBoardSummaryBadge(i);
      };
      ladderInput.addEventListener('keydown', event => {
        if (event.key === 'Enter') {
          event.preventDefault();
          applyBoardInput();
        }
      });

      const addBtn = element('button', 'secondary-button btn-sm', `+ ${t('stabAddFreqBtn')}`);
      addBtn.type = 'button';
      addBtn.addEventListener('click', applyBoardInput);

      const scannerBtn = element('button', 'secondary-button btn-sm', t('stabFromScannerBtn'));
      scannerBtn.type = 'button';
      scannerBtn.id = `stab-board-scanner-${i}`;
      const boardScanFreqs = getScannerWorkingFreqs(key);
      const effectiveScanFreqs = boardScanFreqs.length ? boardScanFreqs : getScannerWorkingFreqs('global');
      scannerBtn.disabled = stabSaving || effectiveScanFreqs.length === 0;
      scannerBtn.addEventListener('click', () => {
        const latest = getScannerWorkingFreqs(key);
        const freqs = latest.length ? latest : getScannerWorkingFreqs('global');
        if (!freqs.length) return;
        ov.safe_frequencies_mhz = normalizeFreqLadder(freqs);
        markStabDirty(true);
        redrawBoardChips();
        updateBoardSummaryBadge(i);
      });

      const genBtn = element('button', 'secondary-button btn-sm', t('stabGenerateLadderBtn'));
      genBtn.type = 'button';
      genBtn.id = `stab-board-generate-${i}`;
      genBtn.addEventListener('click', () => {
        const generated = generateLadderForBoard(i);
        if (!generated.length) return;
        ov.safe_frequencies_mhz = generated;
        markStabDirty(true);
        redrawBoardChips();
        updateBoardSummaryBadge(i);
      });

      const clearBtn = element('button', 'text-button btn-sm', t('stabClearLadderBtn'));
      clearBtn.type = 'button';
      clearBtn.addEventListener('click', () => {
        delete ov.safe_frequencies_mhz;
        markStabDirty(true);
        redrawBoardChips();
        updateBoardSummaryBadge(i);
      });

      controls.append(ladderInput, addBtn, scannerBtn, genBtn, clearBtn);
      ladderWrap.append(controls);
      body.append(ladderWrap);

      // Optional numeric override fields
      const fields = element('div', 'settings-fields stab-board-fields');
      const numericDefs = [
        { key: 'throttle_from_c', labelKey: 'stabThrottleFromLabel', min: 50, max: 98, step: 1, fallback: stabDraft.throttle_from_c },
        { key: 'fast_throttle_from_c', labelKey: 'stabFastThrottleFromLabel', min: 55, max: 99, step: 1, fallback: stabDraft.fast_throttle_from_c },
        { key: 'recover_below_c', labelKey: 'stabRecoverBelowLabel', min: 40, max: 95, step: 1, fallback: stabDraft.recover_below_c },
        { key: 'step_down_mhz', labelKey: 'stabStepDownMhzLabel', min: 1, max: 200, step: 1, fallback: stabDraft.step_down_mhz },
        { key: 'recover_step_mhz', labelKey: 'stabRecoverStepMhzLabel', min: 1, max: 200, step: 1, fallback: stabDraft.recover_step_mhz },
        { key: 'min_freq_mhz', labelKey: 'stabMinFreqLabel', min: 100, max: 1500, step: 5, fallback: stabDraft.min_freq_mhz }
      ];

      for (const def of numericDefs) {
        const label = element('label');
        label.append(document.createTextNode(t(def.labelKey)));
        const input = document.createElement('input');
        input.type = 'number';
        input.id = `stab-board-${i}-${def.key}`;
        input.min = String(def.min);
        input.max = String(def.max);
        input.step = String(def.step);
        input.placeholder = String(def.fallback);
        input.value = ov[def.key] != null ? String(ov[def.key]) : '';
        input.addEventListener('input', () => {
          const raw = input.value.trim();
          if (raw === '') {
            delete ov[def.key];
          } else {
            const num = Number(raw);
            if (Number.isFinite(num)) ov[def.key] = Math.round(num);
          }
          markStabDirty(true);
          updateBoardSummaryBadge(i);
        });
        label.append(input);
        fields.append(label);
      }

      // Neighbor override select
      const neighLabel = element('label');
      neighLabel.append(document.createTextNode(t('stabBoardNeighborsLabel')));
      const neighSelect = document.createElement('select');
      neighSelect.id = `stab-board-${i}-neighbors`;
      const optInherit = document.createElement('option');
      optInherit.value = '';
      optInherit.textContent = t('stabBoardNeighborsInherit');
      const optOn = document.createElement('option');
      optOn.value = 'true';
      optOn.textContent = t('stabOptionOn');
      const optOff = document.createElement('option');
      optOff.value = 'false';
      optOff.textContent = t('stabOptionOff');
      neighSelect.append(optInherit, optOn, optOff);
      neighSelect.value = typeof ov.throttle_neighbors_on_sustained_heat === 'boolean'
        ? String(ov.throttle_neighbors_on_sustained_heat)
        : '';
      neighSelect.addEventListener('change', () => {
        if (neighSelect.value === 'true') ov.throttle_neighbors_on_sustained_heat = true;
        else if (neighSelect.value === 'false') ov.throttle_neighbors_on_sustained_heat = false;
        else delete ov.throttle_neighbors_on_sustained_heat;
        markStabDirty(true);
        updateBoardSummaryBadge(i);
      });
      neighLabel.append(neighSelect);
      fields.append(neighLabel);

      body.append(fields);
      card.append(body);
    }

    container.append(card);
  }
}

function phaseBadgeClass(phase) {
  switch (phase) {
    case 'normal':
      return 'tag tag-good';
    case 'throttling':
    case 'neighbor_assist':
    case 'recovering':
    case 'floor_reached':
      return 'tag tag-warning';
    case 'fast_throttling':
    case 'cutoff':
      return 'tag danger';
    default:
      return 'tag';
  }
}

function describeChipLadderMode(chip, activeConfig) {
  const boardKey = String(chip.board ?? '');
  const boardOv = activeConfig?.board_overrides?.[boardKey];
  const boardLadder = normalizeFreqLadder(boardOv?.safe_frequencies_mhz);
  const globalLadder = normalizeFreqLadder(activeConfig?.safe_frequencies_mhz);
  if (boardLadder.length > 0) {
    return { text: t('stabLadderModeBoard'), cls: 'tag tag-good' };
  }
  if (globalLadder.length > 0 || chip.safe_ladder_active === true) {
    return { text: t('stabLadderModeTemplate'), cls: 'tag' };
  }
  const step = boardOv?.step_down_mhz ?? activeConfig?.step_down_mhz ?? 10;
  return { text: t('stabLadderModeStep', { step: displayValue(step) }), cls: 'muted' };
}

function renderStabLiveStatus() {
  if (!stabData) return;

  const chipCut = Number(stabData.emergency_chip_c ?? 100);
  const pcbCut = Number(stabData.emergency_pcb_c ?? 80);
  text('stab-emergency-note', t('stabEmergencyNote', {
    chip: displayValue(chipCut),
    pcb: displayValue(pcbCut)
  }));

  const miningPill = $('stab-mining-pill');
  if (miningPill) {
    const mining = stabData.mining_active === true;
    miningPill.textContent = t(mining ? 'stabMiningActive' : 'stabMiningStopped');
    miningPill.className = mining ? 'tag tag-good' : 'tag';
  }

  const st = stabData.status ?? {};
  const running = st.running === true;
  const statusPill = $('stab-status-pill');
  if (statusPill) {
    statusPill.textContent = t(running ? 'stabStatusRunning' : 'stabStatusStopped');
    statusPill.className = running ? 'tag tag-good' : 'tag';
  }

  text('stab-counters', t('stabCounters', {
    reductions: displayValue(Number(st.reductions ?? 0)),
    restorations: displayValue(Number(st.restorations ?? 0))
  }));

  // Active profile config for ladder mode indicator
  const profiles = getStabProfiles();
  const activeProf = profiles.find(p => p?.name === stabData.active_profile_name) || getSelectedStabProfileObj();
  const activeCfg = activeProf?.stabilization ?? stabDraft ?? stabDefaultConfig();

  // Chips table
  const chipsBody = $('stab-chips-body');
  if (chipsBody) {
    chipsBody.replaceChildren();
    const chips = Array.isArray(st.chips) ? st.chips : [];
    if (!chips.length) {
      tableMessage(chipsBody, 6, t('stabChipsEmpty'));
    } else {
      for (const chip of chips) {
        const tr = element('tr');
        const chipCell = element('td', '', t('stabBoardChipLabel', {
          board: displayValue(chip.board ?? 0),
          chip: displayValue(chip.chip ?? 0)
        }));
        const origMhz = chip.original_mhz != null ? Number(chip.original_mhz) : null;
        const pllMhz = chip.pll_mhz != null ? Number(chip.pll_mhz) : null;
        const origCell = element('td', 'num-cell tabular-nums',
          origMhz != null && Number.isFinite(origMhz) ? `${displayValue(origMhz)} MHz` : '—');
        const throttled = origMhz != null && pllMhz != null && pllMhz < origMhz;
        const pllCell = element('td', throttled ? 'num-cell tabular-nums stab-pll-throttled' : 'num-cell tabular-nums',
          pllMhz != null && Number.isFinite(pllMhz) ? `${displayValue(pllMhz)} MHz` : '—');

        const tempVal = chip.temperature_c != null && Number.isFinite(Number(chip.temperature_c))
          ? `${displayValue(Number(Number(chip.temperature_c).toFixed(1)))} °C`
          : '—';
        const tempCell = element('td', 'num-cell tabular-nums', tempVal);

        const modeInfo = describeChipLadderMode(chip, activeCfg);
        const modeCell = element('td');
        modeCell.append(element('span', modeInfo.cls, modeInfo.text));

        const phaseKey = stabPhaseKeys.get(chip.phase);
        const reasonKey = stabReasonKeys.get(chip.reason);
        const phaseTag = element('span', phaseBadgeClass(chip.phase),
          phaseKey ? t(phaseKey) : String(chip.phase ?? '—'));
        if (reasonKey) phaseTag.title = t(reasonKey);
        const stateCell = element('td');
        stateCell.append(phaseTag);

        tr.append(chipCell, origCell, pllCell, tempCell, modeCell, stateCell);
        chipsBody.append(tr);
      }
    }
  }

  // Events table (newest first)
  const eventsEmpty = $('stab-events-empty');
  const eventsWrap = $('stab-events-wrap');
  const eventsBody = $('stab-events-body');
  if (eventsBody) {
    eventsBody.replaceChildren();
    const rawEvents = Array.isArray(st.events) ? [...st.events] : [];
    rawEvents.sort((a, b) => Number(b?.timestamp_unix ?? 0) - Number(a?.timestamp_unix ?? 0));
    const hasEvents = rawEvents.length > 0;
    if (eventsEmpty) eventsEmpty.hidden = hasEvents;
    if (eventsWrap) eventsWrap.hidden = !hasEvents;
    if (hasEvents) {
      for (const ev of rawEvents) {
        const tr = element('tr');
        const timeCell = element('td', 'tabular-nums', formatStabTime(ev.timestamp_unix));
        const chipCell = element('td', '', t('stabBoardChipLabel', {
          board: displayValue(ev.board ?? 0),
          chip: displayValue(ev.chip ?? 0)
        }));
        const tempCell = element('td', 'num-cell tabular-nums',
          ev.temp_c != null && Number.isFinite(Number(ev.temp_c))
            ? `${displayValue(Number(Number(ev.temp_c).toFixed(1)))} °C`
            : '—');
        const transCell = element('td', 'tabular-nums',
          `${displayValue(ev.from_mhz ?? '—')} → ${displayValue(ev.to_mhz ?? '—')} MHz`);

        const kindKey = stabEventKindKeys.get(ev.kind);
        const reasonKey = stabReasonKeys.get(ev.reason);
        const kindText = kindKey ? t(kindKey) : String(ev.kind ?? '—');
        const reasonText = reasonKey && ev.reason !== 'ok' ? ` · ${t(reasonKey)}` : '';
        const eventCell = element('td', '', `${kindText}${reasonText}`);

        tr.append(timeCell, chipCell, tempCell, transCell, eventCell);
        eventsBody.append(tr);
      }
    }
  }
}

function renderStabilizationView(rebuildForm = false) {
  const authCard = $('stab-auth-card');
  const unavail = $('stab-unavailable');
  const workspace = $('stab-workspace');
  if (authCard) authCard.hidden = !stabAuthRequired;
  if (unavail) unavail.hidden = stabAuthRequired || stabAvailable;
  if (workspace) workspace.hidden = stabAuthRequired || !stabAvailable;
  if (typeof installedViews === 'object') {
    installedViews.stabilization = stabAvailable || stabAuthRequired;
  }
  if (!stabAvailable || !stabData) return;

  renderStabProfileSelect();
  renderStabPresetsCard();
  if (rebuildForm) {
    renderStabGlobalForm();
    renderStabBoardCards();
  } else {
    updateStabScannerButtons();
  }
  renderStabLiveStatus();

  const saveBtn = $('stab-save-btn');
  if (saveBtn) saveBtn.disabled = stabSaving || (!stabSelectedProfile && !stabEditingPresetId);
}

function validateStabConfig(cfg) {
  const checkThresholds = (rec, thr, fast) => Number.isInteger(rec)
    && Number.isInteger(thr)
    && Number.isInteger(fast)
    && rec >= 30 && rec < thr && thr < fast && fast <= 99;

  if (!checkThresholds(cfg.recover_below_c, cfg.throttle_from_c, cfg.fast_throttle_from_c)) {
    return t('stabErrThresholds');
  }
  if (!Number.isInteger(cfg.step_down_mhz) || cfg.step_down_mhz < 1 || cfg.step_down_mhz > 500) {
    return t('stabValidationError');
  }
  if (!Number.isInteger(cfg.step_down_interval_secs) || cfg.step_down_interval_secs < 1 || cfg.step_down_interval_secs > 3600) {
    return t('stabValidationError');
  }
  if (!Number.isInteger(cfg.fast_heat_stop_secs) || cfg.fast_heat_stop_secs < 1 || cfg.fast_heat_stop_secs > 3600) {
    return t('stabValidationError');
  }
  if (!Number.isInteger(cfg.recover_hold_secs) || cfg.recover_hold_secs < 1 || cfg.recover_hold_secs > 86400) {
    return t('stabValidationError');
  }
  if (!Number.isInteger(cfg.recover_step_mhz) || cfg.recover_step_mhz < 1 || cfg.recover_step_mhz > 500) {
    return t('stabValidationError');
  }
  if (!Number.isInteger(cfg.min_freq_mhz) || cfg.min_freq_mhz < 100 || cfg.min_freq_mhz > 2000) {
    return t('stabValidationError');
  }
  for (const ov of Object.values(cfg.board_overrides || {})) {
    const rec = ov.recover_below_c ?? cfg.recover_below_c;
    const thr = ov.throttle_from_c ?? cfg.throttle_from_c;
    const fast = ov.fast_throttle_from_c ?? cfg.fast_throttle_from_c;
    if (!checkThresholds(rec, thr, fast)) {
      return t('stabErrThresholds');
    }
  }
  return null;
}

function buildStabConfigObject() {
  if (!stabDraft) return null;
  const overrides = {};
  for (const [key, ov] of Object.entries(stabDraft.board_overrides || {})) {
    if (!ov || typeof ov !== 'object') continue;
    const clean = {};
    for (const [k, v] of Object.entries(ov)) {
      if (v === null || v === undefined || v === '') continue;
      if (k === 'safe_frequencies_mhz') {
        const ladder = normalizeFreqLadder(v);
        if (ladder.length) clean.safe_frequencies_mhz = ladder;
      } else {
        clean[k] = v;
      }
    }
    overrides[String(key)] = clean;
  }
  return {
    enabled: Boolean(stabDraft.enabled),
    recover_below_c: Math.round(Number(stabDraft.recover_below_c)),
    throttle_from_c: Math.round(Number(stabDraft.throttle_from_c)),
    fast_throttle_from_c: Math.round(Number(stabDraft.fast_throttle_from_c)),
    step_down_mhz: Math.round(Number(stabDraft.step_down_mhz)),
    step_down_interval_secs: Math.round(Number(stabDraft.step_down_interval_secs)),
    fast_heat_stop_secs: Math.round(Number(stabDraft.fast_heat_stop_secs)),
    recover_hold_secs: Math.round(Number(stabDraft.recover_hold_secs)),
    recover_step_mhz: Math.round(Number(stabDraft.recover_step_mhz)),
    min_freq_mhz: Math.round(Number(stabDraft.min_freq_mhz)),
    throttle_neighbors_on_sustained_heat: Boolean(stabDraft.throttle_neighbors_on_sustained_heat),
    safe_frequencies_mhz: normalizeFreqLadder(stabDraft.safe_frequencies_mhz),
    board_overrides: overrides
  };
}

function buildStabPayload() {
  const cfg = buildStabConfigObject();
  if (!cfg || !stabSelectedProfile) return null;
  return {
    profile_name: stabSelectedProfile,
    stabilization_preset_id: null,
    stabilization: cfg
  };
}

async function loadStabilization(authenticate = false) {
  if (stabLoading) return;
  stabLoading = true;
  try {
    const data = await stabRequest('GET', undefined, authenticate ? '?authenticate=1' : '');
    stabAuthRequired = false;
    stabAvailable = data?.available !== false;
    stabData = data;
    if ($('stab-auth-message')) text('stab-auth-message', '');
    const needsSeed = !stabDraft || !stabFormSeededProfile;
    if (needsSeed && !stabDirty) {
      seedStabDraftFromProfile(stabSelectedProfile, true);
      renderStabilizationView(true);
    } else {
      if (!stabSelectedProfile) seedStabDraftFromProfile(null, false);
      renderStabilizationView(false);
    }
    if (authenticate && typeof refreshAfterSignIn === 'function') {
      refreshAfterSignIn();
    }
  } catch (error) {
    if (error?.status === 401) {
      stabAuthRequired = true;
      stabAvailable = false;
      if (authenticate && $('stab-auth-message')) {
        text('stab-auth-message', t('updateSignInFailed'));
      }
      renderStabilizationView(false);
    } else {
      stabAuthRequired = false;
      stabAvailable = false;
      renderStabilizationView(false);
    }
  } finally {
    stabLoading = false;
    if (typeof renderConnection === 'function') renderConnection();
  }
}

async function saveStabilization() {
  if (stabEditingPresetId) {
    await updateActiveStabPreset();
    return;
  }
  if (stabSaving || !stabAvailable || !stabSelectedProfile) return;
  const payload = buildStabPayload();
  if (!payload) return;
  const err = validateStabConfig(payload.stabilization);
  if (err) {
    text('stab-save-message', err);
    return;
  }
  stabSaving = true;
  text('stab-save-message', '');
  renderStabilizationView(false);
  try {
    const updated = await stabRequest('POST', payload);
    stabData = updated;
    stabAvailable = updated?.available !== false;
    seedStabDraftFromProfile(stabSelectedProfile, true);
    markStabDirty(false);
    renderStabilizationView(true);
    const liveApplied = updated?.live_applied === true
      || (updated?.mining_active === true && updated?.active_profile_name === stabSelectedProfile);
    text('stab-save-message', liveApplied
      ? t('stabSavedLive')
      : t('stabSavedProfile', { name: stabSelectedProfile }));
  } catch (error) {
    if (error?.status === 401) {
      stabAuthRequired = true;
      stabAvailable = false;
    }
    text('stab-save-message', error?.message || t('errorUnavailable'));
  } finally {
    stabSaving = false;
    renderStabilizationView(false);
  }
}

async function bindStabPresetToProfile(presetId) {
  if (stabSaving || !stabAvailable || !stabSelectedProfile) return;
  stabSaving = true;
  if ($('stab-preset-message')) text('stab-preset-message', '');
  renderStabilizationView(false);
  try {
    const payload = {
      profile_name: stabSelectedProfile,
      stabilization_preset_id: presetId || null
    };
    if (!presetId) {
      const cfg = buildStabConfigObject();
      if (cfg) payload.stabilization = cfg;
    }
    const updated = await stabRequest('POST', payload);
    stabData = updated;
    stabAvailable = updated?.available !== false;
    stabEditingPresetId = null;
    seedStabDraftFromProfile(stabSelectedProfile, true);
    markStabDirty(false);
    renderStabilizationView(true);
    if ($('stab-preset-message')) {
      text('stab-preset-message', presetId ? t('stabPresetBoundSaved') : t('stabPresetUnboundSaved'));
    }
  } catch (error) {
    if ($('stab-preset-message')) text('stab-preset-message', error?.message || t('errorUnavailable'));
  } finally {
    stabSaving = false;
    renderStabilizationView(false);
  }
}

async function saveAsNewStabPreset() {
  if (stabSaving || !stabAvailable) return;
  const nameInput = $('stab-new-preset-name');
  const name = (nameInput?.value ?? '').trim();
  if (!name || name.length > 64) {
    if ($('stab-preset-message')) text('stab-preset-message', t('stabPresetNameRequired'));
    return;
  }
  const cfg = buildStabConfigObject();
  if (!cfg) return;
  const err = validateStabConfig(cfg);
  if (err) {
    if ($('stab-preset-message')) text('stab-preset-message', err);
    return;
  }
  const id = makeStabPresetId(name);
  stabSaving = true;
  if ($('stab-preset-message')) text('stab-preset-message', '');
  renderStabilizationView(false);
  try {
    const updated = await stabRequest('POST', {
      action: 'save_preset',
      preset: { id, name, config: cfg }
    });
    stabData = updated;
    stabAvailable = updated?.available !== false;
    if (nameInput) nameInput.value = '';
    stabEditingPresetId = id;
    seedStabDraftFromProfile(stabSelectedProfile, true);
    markStabDirty(false);
    renderStabilizationView(true);
    if ($('stab-preset-message')) text('stab-preset-message', t('stabPresetSaved', { name }));
  } catch (error) {
    if ($('stab-preset-message')) text('stab-preset-message', error?.message || t('errorUnavailable'));
  } finally {
    stabSaving = false;
    renderStabilizationView(false);
  }
}

async function updateActiveStabPreset() {
  if (stabSaving || !stabAvailable || !stabEditingPresetId) return;
  const existing = getStabPresets().find(p => p.id === stabEditingPresetId);
  if (!existing) return;
  const cfg = buildStabConfigObject();
  if (!cfg) return;
  const err = validateStabConfig(cfg);
  if (err) {
    text('stab-save-message', err);
    return;
  }
  stabSaving = true;
  text('stab-save-message', '');
  if ($('stab-preset-message')) text('stab-preset-message', '');
  renderStabilizationView(false);
  try {
    const updated = await stabRequest('POST', {
      action: 'save_preset',
      preset: { id: existing.id, name: existing.name, config: cfg }
    });
    stabData = updated;
    stabAvailable = updated?.available !== false;
    seedStabDraftFromProfile(stabSelectedProfile, true);
    markStabDirty(false);
    renderStabilizationView(true);
    const msg = t('stabPresetUpdated', { name: existing.name });
    text('stab-save-message', msg);
    if ($('stab-preset-message')) text('stab-preset-message', msg);
  } catch (error) {
    text('stab-save-message', error?.message || t('errorUnavailable'));
  } finally {
    stabSaving = false;
    renderStabilizationView(false);
  }
}

async function deleteActiveStabPreset() {
  if (stabSaving || !stabAvailable || !stabEditingPresetId) return;
  const existing = getStabPresets().find(p => p.id === stabEditingPresetId);
  if (!existing) return;
  if (!window.confirm(t('stabPresetConfirmDelete', { name: existing.name }))) return;
  stabSaving = true;
  if ($('stab-preset-message')) text('stab-preset-message', '');
  renderStabilizationView(false);
  try {
    const updated = await stabRequest('POST', {
      action: 'delete_preset',
      preset_id: existing.id
    });
    stabData = updated;
    stabAvailable = updated?.available !== false;
    stabEditingPresetId = null;
    seedStabDraftFromProfile(stabSelectedProfile, true);
    markStabDirty(false);
    renderStabilizationView(true);
    if ($('stab-preset-message')) text('stab-preset-message', t('stabPresetDeleted', { name: existing.name }));
  } catch (error) {
    if ($('stab-preset-message')) text('stab-preset-message', error?.message || t('errorUnavailable'));
  } finally {
    stabSaving = false;
    renderStabilizationView(false);
  }
}

function bindStabilization() {
  const signIn = $('stab-sign-in-btn');
  if (signIn) {
    signIn.addEventListener('click', () => {
      if ($('stab-auth-message')) text('stab-auth-message', '');
      if (typeof triggerSignIn === 'function') void triggerSignIn('stab-auth-message');
      else void loadStabilization(true);
    });
  }

  const profileSelect = $('stab-profile-select');
  if (profileSelect) {
    profileSelect.addEventListener('change', () => {
      const next = profileSelect.value;
      if (!next) return;
      stabEditingPresetId = null;
      text('stab-save-message', '');
      if ($('stab-preset-message')) text('stab-preset-message', '');
      seedStabDraftFromProfile(next, true);
      renderStabilizationView(true);
    });
  }

  const profilePresetBind = $('stab-profile-preset-select');
  if (profilePresetBind) {
    profilePresetBind.addEventListener('change', () => {
      void bindStabPresetToProfile(profilePresetBind.value);
    });
  }

  const saveAsPresetBtn = $('stab-save-as-preset-btn');
  if (saveAsPresetBtn) {
    saveAsPresetBtn.addEventListener('click', () => void saveAsNewStabPreset());
  }

  const updatePresetBtn = $('stab-update-preset-btn');
  if (updatePresetBtn) {
    updatePresetBtn.addEventListener('click', () => void updateActiveStabPreset());
  }

  const deletePresetBtn = $('stab-delete-preset-btn');
  if (deletePresetBtn) {
    deletePresetBtn.addEventListener('click', () => void deleteActiveStabPreset());
  }

  const backToProfileBtn = $('stab-back-to-profile-btn');
  if (backToProfileBtn) {
    backToProfileBtn.addEventListener('click', () => {
      stabEditingPresetId = null;
      if ($('stab-preset-message')) text('stab-preset-message', '');
      seedStabDraftFromProfile(stabSelectedProfile, true);
      renderStabilizationView(true);
    });
  }

  const enabledCb = $('stab-enabled');
  if (enabledCb) {
    enabledCb.addEventListener('change', () => {
      if (!stabDraft) stabDraft = stabDefaultConfig();
      stabDraft.enabled = enabledCb.checked;
      markStabDirty(true);
    });
  }

  const neighborsCb = $('stab-neighbors');
  if (neighborsCb) {
    neighborsCb.addEventListener('change', () => {
      if (!stabDraft) stabDraft = stabDefaultConfig();
      stabDraft.throttle_neighbors_on_sustained_heat = neighborsCb.checked;
      markStabDirty(true);
    });
  }

  const numericFieldMap = [
    ['stab-recover-below', 'recover_below_c'],
    ['stab-throttle-from', 'throttle_from_c'],
    ['stab-fast-throttle-from', 'fast_throttle_from_c'],
    ['stab-step-down-mhz', 'step_down_mhz'],
    ['stab-step-down-interval', 'step_down_interval_secs'],
    ['stab-fast-heat-stop', 'fast_heat_stop_secs'],
    ['stab-recover-hold', 'recover_hold_secs'],
    ['stab-recover-step-mhz', 'recover_step_mhz'],
    ['stab-min-freq', 'min_freq_mhz']
  ];
  for (const [id, field] of numericFieldMap) {
    const el = $(id);
    if (!el) continue;
    el.addEventListener('input', () => {
      if (!stabDraft) stabDraft = stabDefaultConfig();
      const num = Number(el.value);
      if (Number.isFinite(num)) stabDraft[field] = Math.round(num);
      markStabDirty(true);
    });
  }

  const globalInput = $('stab-global-ladder-input');
  const applyGlobalLadderInput = () => {
    if (!globalInput) return;
    const added = parseFreqLadderInput(globalInput.value);
    if (!added.length) return;
    if (!stabDraft) stabDraft = stabDefaultConfig();
    stabDraft.safe_frequencies_mhz = normalizeFreqLadder([...(stabDraft.safe_frequencies_mhz ?? []), ...added]);
    globalInput.value = '';
    markStabDirty(true);
    renderStabGlobalLadderOnly();
  };
  if (globalInput) {
    globalInput.addEventListener('keydown', event => {
      if (event.key === 'Enter') {
        event.preventDefault();
        applyGlobalLadderInput();
      }
    });
  }

  const globalAddBtn = $('stab-global-ladder-add');
  if (globalAddBtn) {
    globalAddBtn.addEventListener('click', applyGlobalLadderInput);
  }

  const globalScannerBtn = $('stab-global-ladder-scanner');
  if (globalScannerBtn) {
    globalScannerBtn.addEventListener('click', () => {
      const freqs = getScannerWorkingFreqs('global');
      if (!freqs.length) return;
      if (!stabDraft) stabDraft = stabDefaultConfig();
      stabDraft.safe_frequencies_mhz = normalizeFreqLadder(freqs);
      markStabDirty(true);
      renderStabGlobalLadderOnly();
    });
  }

  const globalClearBtn = $('stab-global-ladder-clear');
  if (globalClearBtn) {
    globalClearBtn.addEventListener('click', () => {
      if (!stabDraft) stabDraft = stabDefaultConfig();
      stabDraft.safe_frequencies_mhz = [];
      markStabDirty(true);
      renderStabGlobalLadderOnly();
    });
  }

  const saveBtn = $('stab-save-btn');
  if (saveBtn) {
    saveBtn.addEventListener('click', () => void saveStabilization());
  }
}
