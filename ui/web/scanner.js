'use strict';
// Frequency & Voltage Scanner UI (/overview/scanner) backed by /api/v1/scanner/*.
const scannerApiBase = '/api/v1/scanner';
const scannerStateKeys = new Map([
  ['idle', 'scannerStateIdle'],
  ['running', 'scannerStateRunning'],
  ['completed', 'scannerStateCompleted'],
  ['stopped', 'scannerStateStopped'],
  ['aborted_thermal', 'scannerStateThermal'],
  ['failed', 'scannerStateFailed']
]);
const scannerStepStatusKeys = new Map([
  ['ok', 'scannerStepOk'],
  ['thermal_limit', 'scannerStepThermal'],
  ['unstable', 'scannerStepUnstable'],
  ['failed', 'scannerStepFailed']
]);
const scannerPhaseMeta = new Map([
  ['warming_up', { key: 'scannerPhaseWarmingUp', cls: 'tag tag-warning' }],
  ['measuring', { key: 'scannerPhaseMeasuring', cls: 'tag tag-good' }],
  ['cooling_down', { key: 'scannerPhaseCoolingDown', cls: 'tag tag-info' }],
  ['idle', { key: 'scannerPhaseIdle', cls: 'tag' }]
]);
const scannerChartMetricMeta = {
  hashrate: { labelKey: 'scannerChartMetricHashrate', color: 'var(--accent, #7be2ba)', decimals: 1 },
  efficiency: { labelKey: 'scannerChartMetricEfficiency', color: 'var(--status-good-ink, #4cd99b)', decimals: 1 },
  power: { labelKey: 'scannerChartMetricPower', color: 'var(--theme-warning, #edbc72)', decimals: 0 },
  temp: { labelKey: 'scannerChartMetricTemp', color: '#67a8e5', decimals: 1 }
};

let scannerAuthRequired = false;
let scannerAvailable = false;
let scannerStatus = null;
let scannerReports = [];
let scannerActiveReport = null;
let scannerLoading = false;
let scannerSending = false;
let scannerConfigSeeded = false;
let scannerPrevState = null;
let scannerFastTimer = null;
let scannerLiveChartMetric = 'hashrate';
let scannerDetailChartMetric = 'hashrate';
let scannerPendingDeleteId = null;
const scannerLiveExpanded = new Set();
const scannerDetailExpanded = new Set();
const SCANNER_SORT_COLS = ['freq', 'voltage', 'hashrate', 'power', 'efficiency', 'temp', 'shares', 'solutions', 'hw', 'status'];
const SCANNER_SORT_DEFAULT_DESC = new Set(['hashrate', 'shares', 'solutions']);
const SCANNER_STEP_STATUS_ORDER = new Map([
  ['ok', 0],
  ['thermal_limit', 1],
  ['unstable', 2],
  ['failed', 3]
]);
const SCANNER_FILTER_FIELDS = [
  { key: 'freqMin', idSuffix: 'freq-min', labelKey: 'scannerFilterFreqMin', step: '1', min: '0' },
  { key: 'freqMax', idSuffix: 'freq-max', labelKey: 'scannerFilterFreqMax', step: '1', min: '0' },
  { key: 'minHashrate', idSuffix: 'min-hashrate', labelKey: 'scannerFilterMinHashrate', step: 'any', min: '0' },
  { key: 'maxPower', idSuffix: 'max-power', labelKey: 'scannerFilterMaxPower', step: '1', min: '0', wrapSuffix: 'power-wrap' },
  { key: 'maxEfficiency', idSuffix: 'max-efficiency', labelKey: 'scannerFilterMaxEfficiency', step: 'any', min: '0', wrapSuffix: 'eff-wrap' },
  { key: 'maxTemp', idSuffix: 'max-temp', labelKey: 'scannerFilterMaxTemp', step: 'any' },
  { key: 'minShares', idSuffix: 'min-shares', labelKey: 'scannerFilterMinShares', step: '1', min: '0' },
  { key: 'minSolutions', idSuffix: 'min-solutions', labelKey: 'scannerFilterMinSolutions', step: '1', min: '0' },
  { key: 'maxHw', idSuffix: 'max-hw', labelKey: 'scannerFilterMaxHw', step: '1', min: '0' }
];

function defaultScannerFilters() {
  return {
    freqMin: '',
    freqMax: '',
    minHashrate: '',
    maxPower: '',
    maxEfficiency: '',
    maxTemp: '',
    minShares: '',
    minSolutions: '',
    maxHw: '',
    status: 'all'
  };
}

function defaultScannerSort() {
  return { col: null, dir: null };
}

const scannerScopeState = {
  live: {
    chipSelections: new Map(),
    profileName: '',
    profileNameEdited: false,
    selectedStepKeys: new Set(),
    filters: defaultScannerFilters(),
    sort: defaultScannerSort()
  },
  detail: {
    chipSelections: new Map(),
    profileName: '',
    profileNameEdited: false,
    selectedStepKeys: new Set(),
    filters: defaultScannerFilters(),
    sort: defaultScannerSort(),
    reportId: null
  }
};

function resetScannerScopeState(scope, reportId = null) {
  const st = scannerScopeState[scope];
  if (!st) return;
  st.chipSelections.clear();
  st.profileName = '';
  st.profileNameEdited = false;
  st.selectedStepKeys.clear();
  st.filters = defaultScannerFilters();
  st.sort = defaultScannerSort();
  if (scope === 'detail') st.reportId = reportId;
  syncScannerFilterInputs(scope);
  syncScannerSortHeaders(scope);
}

function makeScannerPresetId(prefix, name, existingIds) {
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

function defaultScanProfileName(minFreq, maxFreq) {
  if (minFreq == null && maxFreq == null) return 'Scan Profile';
  const lo = minFreq ?? maxFreq;
  const hi = maxFreq ?? minFreq;
  const raw = lo === hi ? `Scan ${lo} MHz` : `Scan ${lo}-${hi} MHz`;
  return raw.slice(0, 64);
}

function formatDurationSeconds(totalSeconds) {
  const secs = Math.max(0, Math.round(Number(totalSeconds) || 0));
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function formatScanDate(unixSeconds) {
  if (!Number.isFinite(unixSeconds) || unixSeconds <= 0) return '—';
  if (unixSeconds < 1_000_000_000) return t('scannerPreNtpTime');
  try {
    return new Intl.DateTimeFormat(uiLocale, {
      dateStyle: 'medium',
      timeStyle: 'short'
    }).format(new Date(unixSeconds * 1000));
  } catch {
    return new Date(unixSeconds * 1000).toISOString();
  }
}

async function scannerRequest(path, body, rawBody = false, methodOverride = null) {
  const options = {
    cache: 'no-store',
    credentials: 'same-origin',
    signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined,
    headers: { Accept: 'application/json' }
  };
  if (methodOverride) {
    options.method = methodOverride;
  }
  if (body !== undefined) {
    options.method = methodOverride || 'POST';
    options.headers['Content-Type'] = 'application/json';
    options.body = rawBody ? body : JSON.stringify(body);
  }
  const response = await fetch(scannerApiBase + path, options);
  if (response.status === 401) throw Object.assign(new Error(t('updateSignInFailed')), { status: 401 });
  if (response.status === 409) throw Object.assign(new Error(t('scannerStartConflict')), { status: 409 });
  if (response.status === 400) {
    let msg = '';
    try {
      const errData = await response.json();
      if (typeof errData?.error === 'string' && errData.error.trim()) {
        msg = errData.error.trim();
      }
    } catch {
      // Fallback to localized validation error
    }
    throw Object.assign(new Error(msg || t('scannerValidationError')), { status: 400 });
  }
  if (response.status === 404 || response.status === 503) {
    throw Object.assign(new Error(t('errorUnavailable')), { status: response.status });
  }
  if (!response.ok) throw Object.assign(new Error(t('errorUnavailable')), { status: response.status });
  return response.json();
}

function scannerBoardCheckboxes() {
  return Array.from(document.querySelectorAll('#scanner-boards-checks input[type="checkbox"]'));
}

function renderScannerBoardChecks(count) {
  const container = $('scanner-boards-checks');
  if (!container) return;
  const total = Math.max(1, Math.min(8, Number(count) || 3));
  if (container.children.length === total) return;
  container.replaceChildren();
  for (let i = 0; i < total; i++) {
    const label = element('label', 'checkbox-inline');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = true;
    cb.dataset.boardIndex = String(i);
    cb.addEventListener('change', updateScannerEstimate);
    label.append(cb, document.createTextNode(` ${t('scannerBoardN', { n: displayValue(i + 1) })}`));
    container.append(label);
  }
}

function seedScannerConfig(caps, cfg) {
  if (!caps) return;
  renderScannerBoardChecks(caps.board_count ?? 3);
  const fMin = $('scanner-freq-min');
  const fMax = $('scanner-freq-max');
  const fStep = $('scanner-freq-step');
  const dur = $('scanner-step-duration');
  const temp = $('scanner-max-temp');
  if (fMin) {
    fMin.min = String(caps.freq_min_mhz ?? 100);
    fMin.max = String(caps.freq_max_mhz ?? 2000);
    if (!scannerConfigSeeded) {
      fMin.value = String(cfg?.freq_min_mhz ?? Math.max(caps.freq_min_mhz ?? 450, 550));
    }
  }
  if (fMax) {
    fMax.min = String(caps.freq_min_mhz ?? 100);
    fMax.max = String(caps.freq_max_mhz ?? 2000);
    if (!scannerConfigSeeded) {
      fMax.value = String(cfg?.freq_max_mhz ?? Math.min(caps.freq_max_mhz ?? 900, 800));
    }
  }
  if (fStep && !scannerConfigSeeded) {
    fStep.value = String(cfg?.freq_step_mhz ?? caps.default_step_mhz ?? 25);
  }
  if (dur && !scannerConfigSeeded) {
    dur.value = String(cfg?.step_duration_secs ?? 60);
  }
  if (temp && !scannerConfigSeeded) {
    temp.value = String(cfg?.max_temp_c ?? 80);
  }
  const voltSupported = caps.voltage_supported === true;
  const voltBlock = $('scanner-voltage-block');
  const voltNote = $('scanner-voltage-fixed-note');
  if (voltBlock) voltBlock.hidden = !voltSupported;
  if (voltNote) voltNote.hidden = voltSupported;
  if (voltSupported) {
    const vMin = $('scanner-volt-min');
    const vMax = $('scanner-volt-max');
    const vStep = $('scanner-volt-step');
    if (vMin) {
      if (caps.voltage_min_mv) vMin.min = String(caps.voltage_min_mv);
      if (caps.voltage_max_mv) vMin.max = String(caps.voltage_max_mv);
      if (!scannerConfigSeeded) vMin.value = String(cfg?.voltage_min_mv ?? caps.voltage_min_mv ?? 800);
    }
    if (vMax) {
      if (caps.voltage_min_mv) vMax.min = String(caps.voltage_min_mv);
      if (caps.voltage_max_mv) vMax.max = String(caps.voltage_max_mv);
      if (!scannerConfigSeeded) vMax.value = String(cfg?.voltage_max_mv ?? caps.voltage_max_mv ?? 880);
    }
    if (vStep && !scannerConfigSeeded) {
      vStep.value = String(cfg?.voltage_step_mv ?? 10);
    }
  }
  const autoResume = $('scanner-auto-resume');
  if (autoResume && !scannerConfigSeeded) {
    autoResume.checked = cfg?.auto_resume !== false;
  }
  scannerConfigSeeded = true;
  updateScannerEstimate();
}

function readScannerConfigPayload() {
  const caps = scannerStatus?.capabilities ?? {};
  const freqMin = Number($('scanner-freq-min')?.value);
  const freqMax = Number($('scanner-freq-max')?.value);
  const freqStep = Number($('scanner-freq-step')?.value);
  const stepDuration = Number($('scanner-step-duration')?.value);
  const maxTemp = Number($('scanner-max-temp')?.value);
  const fanAuto = $('scanner-fan-auto')?.checked ?? true;
  const fanPercent = fanAuto ? null : Number($('scanner-fan-percent')?.value);
  const boards = scannerBoardCheckboxes().map(cb => cb.checked);

  if (!Number.isInteger(freqMin) || !Number.isInteger(freqMax) || !Number.isInteger(freqStep)
      || freqMin <= 0 || freqStep <= 0 || freqMin > freqMax) {
    return null;
  }
  if (!Number.isInteger(stepDuration) || stepDuration < 15 || stepDuration > 3600) return null;
  if (!Number.isFinite(maxTemp) || maxTemp < 55 || maxTemp > 85) return null;
  if (!boards.length || !boards.some(Boolean)) return null;
  if (fanPercent !== null && (!Number.isInteger(fanPercent) || fanPercent < 35 || fanPercent > 100)) {
    return null;
  }

  let voltMin = null;
  let voltMax = null;
  let voltStep = null;
  if (caps.voltage_supported === true) {
    const rawMin = ($('scanner-volt-min')?.value ?? '').trim();
    const rawMax = ($('scanner-volt-max')?.value ?? '').trim();
    const rawStep = ($('scanner-volt-step')?.value ?? '').trim();
    if (rawMin || rawMax || rawStep) {
      voltMin = Number(rawMin);
      voltMax = Number(rawMax);
      voltStep = Number(rawStep);
      if (!Number.isInteger(voltMin) || !Number.isInteger(voltMax) || !Number.isInteger(voltStep)
          || voltMin <= 0 || voltStep <= 0 || voltMin > voltMax) {
        return null;
      }
    }
  }

  return {
    freq_min_mhz: freqMin,
    freq_max_mhz: freqMax,
    freq_step_mhz: freqStep,
    voltage_min_mv: voltMin,
    voltage_max_mv: voltMax,
    voltage_step_mv: voltStep,
    step_duration_secs: stepDuration,
    max_temp_c: maxTemp,
    boards,
    fan_percent: fanPercent,
    auto_resume: Boolean($('scanner-auto-resume')?.checked ?? true)
  };
}

function updateScannerEstimate() {
  const el = $('scanner-estimate');
  if (!el) return;
  const caps = scannerStatus?.capabilities ?? {};
  const payload = readScannerConfigPayload();
  if (!payload) {
    el.textContent = '';
    el.classList.remove('scanner-estimate-warning');
    return;
  }
  const freqSteps = Math.floor((payload.freq_max_mhz - payload.freq_min_mhz) / payload.freq_step_mhz) + 1;
  const voltSteps = caps.voltage_supported === true && payload.voltage_min_mv !== null
    ? Math.floor((payload.voltage_max_mv - payload.voltage_min_mv) / payload.voltage_step_mv) + 1
    : 1;
  const totalSteps = freqSteps * voltSteps;
  const totalSecs = totalSteps * payload.step_duration_secs;
  if (totalSteps > 128) {
    el.classList.add('scanner-estimate-warning');
    el.textContent = t('scannerTooManySteps', { steps: displayValue(totalSteps) });
  } else {
    el.classList.remove('scanner-estimate-warning');
    el.textContent = t('scannerEstimate', {
      steps: displayValue(totalSteps),
      duration: formatDurationSeconds(totalSecs)
    });
  }
}

function isBestStep(step, best) {
  if (!step || !best) return false;
  if (Number.isInteger(best.index) && Number.isInteger(step.index)) {
    return step.index === best.index;
  }
  return step.freq_mhz === best.freq_mhz && (step.voltage_mv ?? null) === (best.voltage_mv ?? null);
}

function scannerStepKey(step, idx) {
  if (Number.isInteger(step?.index)) return String(step.index);
  return `${step?.freq_mhz ?? idx}_${step?.voltage_mv ?? ''}_${idx}`;
}

function scannerSvgEl(tag, attrs = {}, textContent = null) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== null && v !== undefined) el.setAttribute(k, String(v));
  }
  if (textContent !== null) el.textContent = String(textContent);
  return el;
}

function renderBoardBreakdownCards(boards, container) {
  container.replaceChildren();
  if (!Array.isArray(boards) || !boards.length) return;
  for (const b of boards) {
    const card = element('div', 'scanner-board-mini-card');
    const head = element('div', 'scanner-board-mini-head');
    head.append(
      element('span', 'scanner-board-mini-title', t('scannerBoardN', { n: displayValue(b.board ?? '?') })),
      element('strong', 'tabular-nums', Number.isFinite(Number(b.hashrate_ksol))
        ? `${displayValue(Number(Number(b.hashrate_ksol).toFixed(1)))} kSol/s` : '—')
    );

    const meta = element('div', 'scanner-board-mini-meta tabular-nums');
    if (b.max_temp_c != null && Number.isFinite(Number(b.max_temp_c))) {
      meta.append(element('span', '', `${displayValue(Number(Number(b.max_temp_c).toFixed(1)))} °C`));
    }
    if (b.pcb_temp_c != null && Number.isFinite(Number(b.pcb_temp_c))) {
      meta.append(element('span', '', t('scannerPcbShort', { temp: displayValue(Number(Number(b.pcb_temp_c).toFixed(1))) })));
    }
    if (b.valid_solutions != null) {
      meta.append(element('span', '', t('scannerBoardSolutionsLabel', { n: displayValue(b.valid_solutions) })));
    }
    if (Number(b.hw_errors) > 0) {
      meta.append(element('span', 'hw-err-text', `HW: ${displayValue(b.hw_errors)}`));
    }

    card.append(head, meta);

    if (Array.isArray(b.chips) && b.chips.length > 0) {
      const chipsWrap = element('div', 'scanner-chip-pills');
      for (const ch of b.chips) {
        const hw = Number(ch.hw_errors ?? 0);
        const sol = ch.valid_solutions != null ? Number(ch.valid_solutions) : null;
        const warn = hw > 0 || (sol !== null && sol === 0);
        const pill = element('div', warn ? 'scanner-chip-pill is-warn tabular-nums' : 'scanner-chip-pill tabular-nums');
        const label = t('scannerChipShort', { n: displayValue(ch.chip ?? '?') });
        const parts = [];
        if (ch.pll_mhz != null) parts.push(`${displayValue(ch.pll_mhz)} MHz`);
        if (ch.temp_c != null && Number.isFinite(Number(ch.temp_c))) {
          parts.push(`${displayValue(Number(Number(ch.temp_c).toFixed(0)))} °C`);
        }
        if (sol !== null) parts.push(`${displayValue(sol)} ${t('scannerSolutionsShort')}`);
        if (hw > 0) parts.push(`${displayValue(hw)} HW`);
        pill.append(
          element('strong', '', `${label}:`),
          element('span', '', parts.join(' · ') || '—')
        );
        chipsWrap.append(pill);
      }
      card.append(chipsWrap);
    }
    container.append(card);
  }
}

function renderScannerLiveStepPanel(running, prog) {
  const panel = $('scanner-live-step-panel');
  if (!panel) return;
  if (!running || !prog) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;

  const freqParts = [];
  if (prog.current_freq_mhz != null) freqParts.push(`${displayValue(prog.current_freq_mhz)} MHz`);
  if (prog.current_voltage_mv != null) freqParts.push(`${displayValue(prog.current_voltage_mv)} mV`);
  text('scanner-live-freq-badge', freqParts.join(' · ') || '—');

  const phaseEl = $('scanner-live-phase-badge');
  if (phaseEl) {
    const phaseMeta = scannerPhaseMeta.get(prog.step_phase) ?? scannerPhaseMeta.get('idle');
    phaseEl.textContent = phaseMeta ? t(phaseMeta.key) : String(prog.step_phase ?? '—');
    phaseEl.className = phaseMeta ? phaseMeta.cls : 'tag';
  }

  const stepElapsed = Math.max(0, Number(prog.step_elapsed_secs ?? 0));
  const stepDuration = Math.max(1, Number(prog.step_duration_secs ?? scannerStatus?.config?.step_duration_secs ?? 60));
  text('scanner-live-step-timer', `${formatDurationSeconds(stepElapsed)} / ${formatDurationSeconds(stepDuration)}`);
  const stepFill = $('scanner-step-progress-fill');
  if (stepFill) {
    stepFill.style.width = `${Math.min(100, Math.max(0, Math.round((stepElapsed / stepDuration) * 100)))}%`;
  }

  text('scanner-live-kpi-hashrate', prog.live_hashrate_ksol != null && Number.isFinite(Number(prog.live_hashrate_ksol))
    ? `${displayValue(Number(Number(prog.live_hashrate_ksol).toFixed(1)))} kSol/s` : '—');

  const powerEl = $('scanner-live-kpi-power');
  if (powerEl) {
    powerEl.replaceChildren();
    if (prog.live_power_w != null && Number.isFinite(Number(prog.live_power_w))) {
      powerEl.append(element('span', 'scanner-live-kpi-main', `${displayValue(Math.round(Number(prog.live_power_w)))} ${t('unitW')}`));
      if (prog.live_efficiency_j_per_ksol != null && Number.isFinite(Number(prog.live_efficiency_j_per_ksol)) && Number(prog.live_efficiency_j_per_ksol) > 0) {
        powerEl.append(element('span', 'scanner-live-kpi-sub', `${displayValue(Number(Number(prog.live_efficiency_j_per_ksol).toFixed(1)))} ${t('unitJPerKsol')}`));
      }
    } else {
      powerEl.textContent = '—';
    }
  }

  text('scanner-live-kpi-temp', prog.live_max_temp_c != null && Number.isFinite(Number(prog.live_max_temp_c))
    ? `${displayValue(Number(Number(prog.live_max_temp_c).toFixed(1)))} °C` : '—');

  text('scanner-live-kpi-shares', `${displayValue(prog.live_accepted_shares ?? 0)} / ${displayValue(prog.live_rejected_shares ?? 0)}`);
  text('scanner-live-kpi-solutions', `${displayValue(prog.live_valid_solutions ?? 0)} / ${displayValue(prog.live_hw_errors ?? 0)}`);

  const boardsEl = $('scanner-live-boards');
  if (boardsEl) {
    const liveBoards = Array.isArray(prog.live_boards) ? prog.live_boards : [];
    boardsEl.hidden = liveBoards.length === 0;
    renderBoardBreakdownCards(liveBoards, boardsEl);
  }
}

function scannerMetricValue(step, metric) {
  if (!step) return null;
  if (metric === 'hashrate') {
    const v = Number(step.avg_hashrate_ksol);
    return Number.isFinite(v) ? v : null;
  }
  if (metric === 'efficiency') {
    const v = Number(step.efficiency_j_per_ksol);
    return Number.isFinite(v) && v > 0 ? v : null;
  }
  if (metric === 'power') {
    const raw = step.power_w ?? step.avg_power_w;
    const v = raw != null ? Number(raw) : NaN;
    return Number.isFinite(v) && v > 0 ? v : null;
  }
  if (metric === 'temp') {
    const v = Number(step.max_temp_c);
    return Number.isFinite(v) ? v : null;
  }
  return null;
}

function formatScannerTooltip(step) {
  const parts = [`${displayValue(step.freq_mhz)} MHz`];
  if (step.voltage_mv != null) parts.push(`${displayValue(step.voltage_mv)} mV`);
  if (Number.isFinite(Number(step.avg_hashrate_ksol))) {
    parts.push(`${displayValue(Number(Number(step.avg_hashrate_ksol).toFixed(1)))} kSol/s`);
  }
  const pwr = step.power_w ?? step.avg_power_w;
  if (pwr != null && Number.isFinite(Number(pwr))) {
    parts.push(`${displayValue(Math.round(Number(pwr)))} ${t('unitW')}`);
  }
  if (step.efficiency_j_per_ksol != null && Number.isFinite(Number(step.efficiency_j_per_ksol)) && Number(step.efficiency_j_per_ksol) > 0) {
    parts.push(`${displayValue(Number(Number(step.efficiency_j_per_ksol).toFixed(1)))} ${t('unitJPerKsol')}`);
  }
  if (Number.isFinite(Number(step.max_temp_c))) {
    parts.push(`${displayValue(Number(Number(step.max_temp_c).toFixed(1)))} °C`);
  }
  parts.push(`${displayValue(step.accepted_shares ?? 0)}/${displayValue(step.rejected_shares ?? 0)}`);
  if (step.valid_solutions != null) {
    parts.push(`${displayValue(step.valid_solutions)} ${t('scannerSolutionsShort')}`);
  }
  return parts.join(' · ');
}

function renderScannerSweepChart(prefix, steps, bestPerf, bestEff = null) {
  const wrap = $(`scanner-${prefix}-chart-wrap`);
  const svg = $(`scanner-${prefix}-chart`);
  const tabsEl = $(`scanner-${prefix}-chart-tabs`);
  const legendEl = $(`scanner-${prefix}-chart-legend`);
  const tooltipEl = $(`scanner-${prefix}-chart-tooltip`);
  if (!wrap || !svg) return;

  if (!Array.isArray(steps) || steps.length < 2) {
    wrap.hidden = true;
    svg.replaceChildren();
    if (tooltipEl) tooltipEl.hidden = true;
    return;
  }

  const hasPower = steps.some(s => scannerMetricValue(s, 'power') !== null);
  const hasEff = steps.some(s => scannerMetricValue(s, 'efficiency') !== null);
  let metric = prefix === 'live' ? scannerLiveChartMetric : scannerDetailChartMetric;
  if (metric === 'power' && !hasPower) metric = 'hashrate';
  if (metric === 'efficiency' && !hasEff) metric = 'hashrate';
  if (prefix === 'live') scannerLiveChartMetric = metric;
  else scannerDetailChartMetric = metric;

  if (tabsEl) {
    for (const btn of Array.from(tabsEl.children)) {
      const m = btn.dataset?.chartMetric;
      if (m === 'power') btn.hidden = !hasPower;
      else if (m === 'efficiency') btn.hidden = !hasEff;
      const active = m === metric;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    }
  }

  const sorted = steps
    .map((step, idx) => ({ step, idx, yVal: scannerMetricValue(step, metric) }))
    .filter(p => Number.isFinite(Number(p.step.freq_mhz)) && p.yVal !== null)
    .sort((a, b) => (Number(a.step.freq_mhz) - Number(b.step.freq_mhz))
      || (Number(a.step.voltage_mv ?? 0) - Number(b.step.voltage_mv ?? 0))
      || (a.idx - b.idx));

  if (sorted.length < 2) {
    wrap.hidden = true;
    svg.replaceChildren();
    if (tooltipEl) tooltipEl.hidden = true;
    return;
  }

  wrap.hidden = false;
  svg.replaceChildren();
  if (tooltipEl) tooltipEl.hidden = true;

  const meta = scannerChartMetricMeta[metric] ?? scannerChartMetricMeta.hashrate;
  const W = 640;
  const H = 210;
  const padL = 54;
  const padR = 20;
  const padT = 18;
  const padB = 34;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const freqs = sorted.map(p => Number(p.step.freq_mhz));
  const yVals = sorted.map(p => p.yVal);
  const minX = Math.min(...freqs);
  const maxX = Math.max(...freqs);
  const rawMinY = Math.min(...yVals);
  const rawMaxY = Math.max(...yVals);
  const yPad = rawMaxY === rawMinY ? Math.max(1, Math.abs(rawMaxY) * 0.1) : (rawMaxY - rawMinY) * 0.12;
  const minY = Math.max(0, rawMinY - yPad);
  const maxY = rawMaxY + yPad;

  const xPos = (freq, i) => {
    if (maxX === minX) return padL + (i / Math.max(1, sorted.length - 1)) * plotW;
    return padL + ((freq - minX) / (maxX - minX)) * plotW;
  };
  const yPos = val => padT + plotH - ((val - minY) / Math.max(1e-6, maxY - minY)) * plotH;

  // Horizontal grid + Y labels
  const yTicks = 4;
  for (let i = 0; i <= yTicks; i++) {
    const frac = i / yTicks;
    const val = minY + (maxY - minY) * frac;
    const y = yPos(val);
    svg.append(scannerSvgEl('line', {
      x1: padL, x2: W - padR, y1: y.toFixed(1), y2: y.toFixed(1),
      class: 'scanner-chart-grid'
    }));
    svg.append(scannerSvgEl('text', {
      x: padL - 8, y: (y + 3.5).toFixed(1),
      'text-anchor': 'end',
      class: 'scanner-chart-axis'
    }, displayValue(Number(val.toFixed(meta.decimals)))));
  }

  // X labels (up to 6 evenly spaced)
  const maxXLabels = Math.min(6, sorted.length);
  const labelIndices = new Set();
  for (let i = 0; i < maxXLabels; i++) {
    labelIndices.add(Math.round((i / Math.max(1, maxXLabels - 1)) * (sorted.length - 1)));
  }
  for (const idx of labelIndices) {
    const p = sorted[idx];
    const x = xPos(Number(p.step.freq_mhz), idx);
    svg.append(scannerSvgEl('text', {
      x: x.toFixed(1), y: H - 10,
      'text-anchor': 'middle',
      class: 'scanner-chart-axis'
    }, `${displayValue(p.step.freq_mhz)}`));
  }

  const coords = sorted.map((p, i) => ({
    x: xPos(Number(p.step.freq_mhz), i),
    y: yPos(p.yVal),
    step: p.step,
    yVal: p.yVal
  }));

  const lineD = coords.map((c, i) => `${i === 0 ? 'M' : 'L'}${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
  const baseY = (padT + plotH).toFixed(1);
  const areaD = `${lineD} L${coords[coords.length - 1].x.toFixed(1)},${baseY} L${coords[0].x.toFixed(1)},${baseY} Z`;

  svg.append(scannerSvgEl('path', { d: areaD, fill: meta.color, class: 'scanner-chart-area' }));
  svg.append(scannerSvgEl('path', { d: lineD, stroke: meta.color, class: 'scanner-chart-line' }));

  const showTip = step => {
    if (!tooltipEl) return;
    tooltipEl.textContent = formatScannerTooltip(step);
    tooltipEl.hidden = false;
  };
  const hideTip = () => {
    if (tooltipEl) tooltipEl.hidden = true;
  };

  for (const c of coords) {
    const isPerf = isBestStep(c.step, bestPerf);
    const isEco = isBestStep(c.step, bestEff);
    const dotCls = isPerf ? 'scanner-chart-dot scanner-dot-perf'
      : isEco ? 'scanner-chart-dot scanner-dot-eco'
      : 'scanner-chart-dot';
    const dot = scannerSvgEl('circle', {
      cx: c.x.toFixed(1),
      cy: c.y.toFixed(1),
      r: isPerf || isEco ? 6 : 4,
      fill: meta.color,
      class: dotCls,
      tabindex: '0',
      role: 'button',
      'aria-label': formatScannerTooltip(c.step)
    });
    dot.addEventListener('mouseenter', () => showTip(c.step));
    dot.addEventListener('focus', () => showTip(c.step));
    dot.addEventListener('click', () => showTip(c.step));
    dot.addEventListener('mouseleave', hideTip);
    dot.addEventListener('blur', hideTip);
    svg.append(dot);
  }

  if (legendEl) {
    legendEl.replaceChildren();
    legendEl.append(element('span', '', t(meta.labelKey)));
    if (bestPerf) {
      legendEl.append(element('span', 'mini-badge badge-perf', `${t('scannerBadgePerformance')}: ${displayValue(bestPerf.freq_mhz)} MHz`));
    }
    if (bestEff) {
      legendEl.append(element('span', 'mini-badge badge-eco', `${t('scannerBadgePowerSave')}: ${displayValue(bestEff.freq_mhz)} MHz`));
    }
  }
}

function computeNumericMedian(values) {
  const sorted = values.filter(v => Number.isFinite(v)).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

function isScannerAdmin() {
  return typeof authState === 'undefined'
    || authState !== 'authenticated'
    || authStatus?.role === 'admin';
}

function computePerChipBest(steps) {
  if (!Array.isArray(steps) || !steps.length) return null;
  const withBoards = steps.filter(s => s && Array.isArray(s.boards) && s.boards.length > 0);
  if (!withBoards.length) return null;
  const okSteps = withBoards.filter(s => s.status === 'ok');
  const candidates = okSteps.length ? okSteps : withBoards;

  const boardsMap = new Map();
  const optionsMap = new Map(); // boardNum -> Map(chipNum -> Map(freqInt -> option))

  for (const step of withBoards) {
    const rawFreq = Number(step.freq_mhz);
    if (!Number.isFinite(rawFreq)) continue;
    const freqInt = Math.round(rawFreq);
    if (freqInt < 100 || freqInt > 2000) continue;
    const stepVolt = step.voltage_mv != null && Number.isFinite(Number(step.voltage_mv)) ? Number(step.voltage_mv) : null;
    for (const b of step.boards) {
      const boardNum = Number(b?.board);
      if (!Number.isInteger(boardNum) || boardNum < 1 || !Array.isArray(b.chips)) continue;
      if (!optionsMap.has(boardNum)) optionsMap.set(boardNum, new Map());
      const bOpts = optionsMap.get(boardNum);
      for (const ch of b.chips) {
        const chipNum = Number(ch?.chip);
        if (!Number.isInteger(chipNum) || chipNum < 1) continue;
        if (!bOpts.has(chipNum)) bOpts.set(chipNum, new Map());
        const cOpts = bOpts.get(chipNum);
        const cSol = ch.valid_solutions != null && Number.isFinite(Number(ch.valid_solutions)) ? Number(ch.valid_solutions) : null;
        const cHw = ch.hw_errors != null && Number.isFinite(Number(ch.hw_errors)) ? Number(ch.hw_errors) : 0;
        const cTemp = ch.temp_c != null && Number.isFinite(Number(ch.temp_c)) ? Number(ch.temp_c) : null;
        const cPll = ch.pll_mhz != null && Number.isFinite(Number(ch.pll_mhz)) ? Number(ch.pll_mhz) : freqInt;
        const nextOpt = {
          freq_mhz: freqInt,
          pll_mhz: cPll,
          voltage_mv: stepVolt,
          valid_solutions: cSol,
          hw_errors: cHw,
          temp_c: cTemp,
          status: step.status ?? null
        };
        const prev = cOpts.get(freqInt);
        if (!prev) {
          cOpts.set(freqInt, nextOpt);
        } else {
          const prevOk = prev.status === 'ok';
          const nextOk = nextOpt.status === 'ok';
          const pSol = prev.valid_solutions ?? -Infinity;
          const nSol = nextOpt.valid_solutions ?? -Infinity;
          const pTemp = prev.temp_c ?? Infinity;
          const nTemp = nextOpt.temp_c ?? Infinity;
          if ((nextOk && !prevOk)
            || (nextOk === prevOk && nSol > pSol)
            || (nextOk === prevOk && nSol === pSol && nextOpt.hw_errors < prev.hw_errors)
            || (nextOk === prevOk && nSol === pSol && nextOpt.hw_errors === prev.hw_errors && nTemp < pTemp)) {
            cOpts.set(freqInt, nextOpt);
          }
        }
      }
    }
  }

  for (const step of candidates) {
    const stepFreq = Number(step.freq_mhz);
    const stepVolt = step.voltage_mv != null && Number.isFinite(Number(step.voltage_mv)) ? Number(step.voltage_mv) : null;
    const stepHr = Number.isFinite(Number(step.avg_hashrate_ksol)) ? Number(step.avg_hashrate_ksol) : -Infinity;

    for (const b of step.boards) {
      const boardNum = Number(b?.board);
      if (!Number.isInteger(boardNum) || boardNum < 1) continue;
      if (!boardsMap.has(boardNum)) {
        boardsMap.set(boardNum, { board: boardNum, bestBoard: null, chipsMap: new Map() });
      }
      const entry = boardsMap.get(boardNum);

      const bHr = b.hashrate_ksol != null && Number.isFinite(Number(b.hashrate_ksol)) ? Number(b.hashrate_ksol) : -Infinity;
      const bSol = b.valid_solutions != null && Number.isFinite(Number(b.valid_solutions)) ? Number(b.valid_solutions) : -Infinity;
      const bHw = b.hw_errors != null && Number.isFinite(Number(b.hw_errors)) ? Number(b.hw_errors) : Infinity;
      const bTemp = b.max_temp_c != null && Number.isFinite(Number(b.max_temp_c)) ? Number(b.max_temp_c) : Infinity;

      const curBest = entry.bestBoard;
      const isBetterBoard = !curBest
        || bHr > curBest._hr
        || (bHr === curBest._hr && bSol > curBest._sol)
        || (bHr === curBest._hr && bSol === curBest._sol && bHw < curBest._hw)
        || (bHr === curBest._hr && bSol === curBest._sol && bHw === curBest._hw && bTemp < curBest._temp);
      if (isBetterBoard) {
        entry.bestBoard = {
          freq_mhz: Number.isFinite(stepFreq) ? Math.round(stepFreq) : null,
          voltage_mv: stepVolt,
          hashrate_ksol: Number.isFinite(bHr) ? bHr : null,
          max_temp_c: Number.isFinite(bTemp) ? bTemp : null,
          valid_solutions: Number.isFinite(bSol) ? bSol : null,
          hw_errors: Number.isFinite(bHw) ? bHw : 0,
          _hr: bHr,
          _sol: bSol,
          _hw: bHw,
          _temp: bTemp
        };
      }

      if (Array.isArray(b.chips)) {
        for (const ch of b.chips) {
          const chipNum = Number(ch?.chip);
          if (!Number.isInteger(chipNum) || chipNum < 1) continue;
          const cSol = ch.valid_solutions != null && Number.isFinite(Number(ch.valid_solutions)) ? Number(ch.valid_solutions) : -Infinity;
          const cHw = ch.hw_errors != null && Number.isFinite(Number(ch.hw_errors)) ? Number(ch.hw_errors) : Infinity;
          const cTemp = ch.temp_c != null && Number.isFinite(Number(ch.temp_c)) ? Number(ch.temp_c) : Infinity;
          const cPll = ch.pll_mhz != null && Number.isFinite(Number(ch.pll_mhz))
            ? Number(ch.pll_mhz)
            : (Number.isFinite(stepFreq) ? stepFreq : null);

          const prevChip = entry.chipsMap.get(chipNum);
          const isBetterChip = !prevChip
            || cSol > prevChip._sol
            || (cSol === prevChip._sol && cHw < prevChip._hw)
            || (cSol === prevChip._sol && cHw === prevChip._hw && cTemp < prevChip._temp)
            || (cSol === prevChip._sol && cHw === prevChip._hw && cTemp === prevChip._temp && stepHr > prevChip._stepHr);
          if (isBetterChip) {
            entry.chipsMap.set(chipNum, {
              chip: chipNum,
              freq_mhz: Number.isFinite(stepFreq) ? Math.round(stepFreq) : null,
              pll_mhz: cPll,
              voltage_mv: stepVolt,
              valid_solutions: Number.isFinite(cSol) ? cSol : null,
              hw_errors: Number.isFinite(cHw) ? cHw : 0,
              temp_c: Number.isFinite(cTemp) ? cTemp : null,
              _sol: cSol,
              _hw: cHw,
              _temp: cTemp,
              _stepHr: stepHr
            });
          }
        }
      }
    }
  }

  if (!boardsMap.size) return null;

  const boards = Array.from(boardsMap.values())
    .sort((a, b) => a.board - b.board)
    .map(entry => {
      const bOpts = optionsMap.get(entry.board);
      const chips = Array.from(entry.chipsMap.values())
        .sort((a, b) => a.chip - b.chip)
        .map(({ _sol, _hw, _temp, _stepHr, ...rest }) => {
          const optMap = bOpts?.get(rest.chip);
          const options = optMap
            ? Array.from(optMap.values()).sort((a, b) => a.freq_mhz - b.freq_mhz)
            : [];
          return { ...rest, options };
        });
      const bestBoard = entry.bestBoard
        ? (({ _hr, _sol, _hw, _temp, ...rest }) => rest)(entry.bestBoard)
        : null;
      return { board: entry.board, best: bestBoard, chips };
    });

  const allSolutions = [];
  const chipFreqs = [];
  const chipMatrix = [[null, null, null], [null, null, null], [null, null, null]];
  for (const b of boards) {
    for (const ch of b.chips) {
      if (ch.valid_solutions != null && Number.isFinite(ch.valid_solutions)) {
        allSolutions.push(ch.valid_solutions);
      }
      const rawMhz = ch.freq_mhz ?? ch.pll_mhz;
      const mhz = rawMhz != null && Number.isFinite(Number(rawMhz)) ? Math.round(Number(rawMhz)) : null;
      if (mhz != null && mhz >= 100 && mhz <= 2000) {
        chipFreqs.push(mhz);
        if (b.board >= 1 && b.board <= 3 && ch.chip >= 1 && ch.chip <= 3) {
          chipMatrix[b.board - 1][ch.chip - 1] = mhz;
        }
      }
    }
  }

  const globalSolMedian = allSolutions.length >= 2 ? computeNumericMedian(allSolutions) : null;
  for (const b of boards) {
    const boardSols = b.chips
      .map(ch => ch.valid_solutions)
      .filter(v => v != null && Number.isFinite(v));
    const boardSolMedian = boardSols.length >= 2 ? computeNumericMedian(boardSols) : null;
    const refMedian = Math.max(boardSolMedian ?? 0, globalSolMedian ?? 0);
    for (const ch of b.chips) {
      ch.is_weak = ch.valid_solutions != null && refMedian > 0 && ch.valid_solutions < refMedian * 0.6;
    }
  }

  const minFreq = chipFreqs.length ? Math.min(...chipFreqs) : null;
  const maxFreq = chipFreqs.length ? Math.max(...chipFreqs) : null;
  const medianFreq = chipFreqs.length ? Math.round(computeNumericMedian(chipFreqs)) : null;

  return {
    boards,
    chip_mhz: chipMatrix,
    min_freq_mhz: minFreq,
    max_freq_mhz: maxFreq,
    median_freq_mhz: medianFreq,
    has_chip_freqs: chipFreqs.length > 0
  };
}

function formatChipOptionLabel(opt) {
  const parts = [`${displayValue(opt.freq_mhz)} MHz`];
  if (opt.valid_solutions != null && Number.isFinite(opt.valid_solutions)) {
    parts.push(`${displayValue(opt.valid_solutions)} ${t('scannerSolutionsShort')}`);
  }
  if (opt.temp_c != null && Number.isFinite(opt.temp_c)) {
    parts.push(`${displayValue(Math.round(opt.temp_c))} °C`);
  }
  if (Number(opt.hw_errors) > 0) {
    parts.push(`${displayValue(opt.hw_errors)} HW`);
  }
  return parts.join(' · ');
}

function findNearestChipOptionFreq(options, targetFreq) {
  if (!Array.isArray(options) || !options.length) return null;
  const target = Math.round(Number(targetFreq));
  if (!Number.isFinite(target)) return null;
  if (options.some(o => o.freq_mhz === target)) return target;
  let best = options[0].freq_mhz;
  let bestDiff = Math.abs(best - target);
  for (let i = 1; i < options.length; i++) {
    const diff = Math.abs(options[i].freq_mhz - target);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = options[i].freq_mhz;
    }
  }
  return best;
}

function getSelectedChipFreqState(scope, summary) {
  const st = scannerScopeState[scope];
  const chipMatrix = [[null, null, null], [null, null, null], [null, null, null]];
  const freqs = [];
  if (!summary) {
    return { chip_mhz: chipMatrix, min_freq_mhz: null, max_freq_mhz: null, median_freq_mhz: null, has_chip_freqs: false };
  }
  for (const b of summary.boards) {
    for (const ch of b.chips) {
      const key = `${b.board}:${ch.chip}`;
      const autoFreq = ch.freq_mhz != null ? Math.round(Number(ch.freq_mhz)) : null;
      let chosen = st?.chipSelections.has(key) ? st.chipSelections.get(key) : null;
      if (chosen != null && ch.options?.length && !ch.options.some(o => o.freq_mhz === chosen)) {
        chosen = null;
      }
      if (chosen == null && autoFreq != null && autoFreq >= 100 && autoFreq <= 2000) {
        chosen = autoFreq;
        st?.chipSelections.set(key, chosen);
      }
      if (chosen != null && chosen >= 100 && chosen <= 2000) {
        freqs.push(chosen);
        if (b.board >= 1 && b.board <= 3 && ch.chip >= 1 && ch.chip <= 3) {
          chipMatrix[b.board - 1][ch.chip - 1] = chosen;
        }
      }
    }
  }
  const minFreq = freqs.length ? Math.min(...freqs) : null;
  const maxFreq = freqs.length ? Math.max(...freqs) : null;
  const medianFreq = freqs.length ? Math.round(computeNumericMedian(freqs)) : null;
  return {
    chip_mhz: chipMatrix,
    min_freq_mhz: minFreq,
    max_freq_mhz: maxFreq,
    median_freq_mhz: medianFreq,
    has_chip_freqs: freqs.length > 0
  };
}

function applyScannerQuickFill(scope, mode, summary, bestPerf, bestEff, steps) {
  const st = scannerScopeState[scope];
  if (!st || !summary) return;
  for (const b of summary.boards) {
    for (const ch of b.chips) {
      const key = `${b.board}:${ch.chip}`;
      let target = null;
      if (mode === 'chip') {
        target = ch.freq_mhz;
      } else if (mode === 'board') {
        target = b.best?.freq_mhz ?? ch.freq_mhz;
      } else if (mode === 'perf' && bestPerf?.freq_mhz != null) {
        target = bestPerf.freq_mhz;
      } else if (mode === 'eco' && bestEff?.freq_mhz != null) {
        target = bestEff.freq_mhz;
      }
      if (target != null) {
        const picked = ch.options?.length ? findNearestChipOptionFreq(ch.options, target) : Math.round(Number(target));
        if (picked != null && picked >= 100 && picked <= 2000) {
          st.chipSelections.set(key, picked);
        }
      }
    }
  }
  const sel = getSelectedChipFreqState(scope, summary);
  if (!st.profileNameEdited) {
    st.profileName = defaultScanProfileName(sel.min_freq_mhz, sel.max_freq_mhz);
  }
  const containerId = scope === 'live' ? 'scanner-live-chip-best' : 'scanner-detail-chip-best';
  const running = scope === 'live' && scannerStatus?.state === 'running';
  const messageId = scope === 'live' ? 'scanner-apply-message' : 'scanner-detail-message';
  renderPerChipBestCard(containerId, steps, { scope, running, bestPerf, bestEff, messageId });
}

function renderPerChipBestCard(containerId, steps, {
  scope = 'live',
  running = false,
  bestPerf = null,
  bestEff = null,
  messageId = 'scanner-apply-message'
} = {}) {
  const container = $(containerId);
  if (!container) return;
  const summary = computePerChipBest(steps);
  if (!summary || !summary.boards.length) {
    container.hidden = true;
    container.replaceChildren();
    return;
  }

  const st = scannerScopeState[scope];
  const selState = getSelectedChipFreqState(scope, summary);
  if (st && !st.profileNameEdited) {
    st.profileName = defaultScanProfileName(selState.min_freq_mhz, selState.max_freq_mhz);
  }

  container.hidden = false;
  container.replaceChildren();

  const head = element('div', 'scanner-chip-best-head');
  const heading = element('div', 'scanner-chip-best-heading');
  heading.append(
    element('h3', 'scanner-chip-best-title', t('scannerPerChipBestTitle')),
    element('p', 'scanner-chip-best-hint', t('scannerPerChipBestHint'))
  );
  head.append(heading);

  if (summary.has_chip_freqs) {
    const quick = element('div', 'scanner-chip-best-quick-actions');
    const makeQuickBtn = (labelKey, mode) => {
      const btn = element('button', 'pill-btn', t(labelKey));
      btn.type = 'button';
      btn.disabled = scannerSending;
      btn.addEventListener('click', () => applyScannerQuickFill(scope, mode, summary, bestPerf, bestEff, steps));
      return btn;
    };
    quick.append(
      makeQuickBtn('scannerQuickAutoPerChip', 'chip'),
      makeQuickBtn('scannerQuickAutoPerBoard', 'board')
    );
    if (bestPerf?.freq_mhz != null) {
      quick.append(makeQuickBtn('scannerQuickPerformance', 'perf'));
    }
    const hasPower = Array.isArray(steps) && steps.some(s => scannerMetricValue(s, 'power') !== null);
    if (bestEff?.freq_mhz != null && hasPower) {
      quick.append(makeQuickBtn('scannerQuickPowerSave', 'eco'));
    }
    head.append(quick);
  }
  container.append(head);

  const grid = element('div', 'scanner-chip-best-grid');
  for (const b of summary.boards) {
    const card = element('div', 'scanner-chip-best-board');
    const bHead = element('div', 'scanner-chip-best-board-head');
    const titleWrap = element('div', 'scanner-chip-best-board-title-wrap');
    titleWrap.append(element('span', 'scanner-board-mini-title', t('scannerBoardN', { n: displayValue(b.board) })));
    if (b.best?.freq_mhz != null) {
      titleWrap.append(element('span', 'scanner-chip-best-board-pill tabular-nums', `${displayValue(b.best.freq_mhz)} MHz`));
    }
    bHead.append(titleWrap);

    if (b.best) {
      const metaParts = [];
      if (b.best.hashrate_ksol != null && Number.isFinite(b.best.hashrate_ksol)) {
        metaParts.push(`${displayValue(Number(b.best.hashrate_ksol.toFixed(1)))} kSol/s`);
      }
      if (b.best.max_temp_c != null && Number.isFinite(b.best.max_temp_c)) {
        metaParts.push(`${displayValue(Math.round(b.best.max_temp_c))} °C`);
      }
      if (metaParts.length) {
        bHead.append(element('span', 'scanner-chip-best-board-meta tabular-nums', metaParts.join(' · ')));
      }
    }
    card.append(bHead);

    if (b.chips.length > 0) {
      const rows = element('div', 'scanner-chip-best-rows');
      for (const ch of b.chips) {
        const key = `${b.board}:${ch.chip}`;
        const autoFreq = ch.freq_mhz != null ? Math.round(Number(ch.freq_mhz)) : null;
        const selectedFreq = st?.chipSelections.get(key) ?? autoFreq;
        const row = element('div', ch.is_weak ? 'scanner-chip-best-row is-weak' : 'scanner-chip-best-row');

        const rowTop = element('div', 'scanner-chip-best-row-top');
        const main = element('div', 'scanner-chip-best-chip-main');
        const chipLabel = t('scannerChipShort', { n: displayValue(ch.chip) });
        main.append(element('strong', '', `${chipLabel}:`));
        if (autoFreq != null) {
          main.append(element('span', 'scanner-chip-best-freq-pill tabular-nums', `${displayValue(autoFreq)} MHz`));
        }
        if (ch.is_weak) {
          main.append(element('span', 'scanner-chip-best-weak-badge', t('scannerChipWeakBadge')));
        }
        rowTop.append(main);

        const metaParts = [];
        if (ch.valid_solutions != null && Number.isFinite(ch.valid_solutions)) {
          metaParts.push(`${displayValue(ch.valid_solutions)} ${t('scannerSolutionsShort')}`);
        }
        if (ch.temp_c != null && Number.isFinite(ch.temp_c)) {
          metaParts.push(`${displayValue(Math.round(ch.temp_c))} °C`);
        }
        if (Number(ch.hw_errors) > 0) {
          metaParts.push(`${displayValue(ch.hw_errors)} HW`);
        }
        rowTop.append(element('span', 'scanner-chip-best-chip-meta tabular-nums', metaParts.join(' · ') || '—'));
        row.append(rowTop);

        if (ch.options?.length > 0) {
          const select = document.createElement('select');
          select.className = selectedFreq === autoFreq
            ? 'scanner-chip-select is-auto-best tabular-nums'
            : 'scanner-chip-select tabular-nums';
          select.setAttribute('aria-label', t('scannerChipOptionAria', {
            board: displayValue(b.board),
            chip: displayValue(ch.chip)
          }));
          select.disabled = scannerSending;
          for (const opt of ch.options) {
            const optionEl = document.createElement('option');
            optionEl.value = String(opt.freq_mhz);
            optionEl.textContent = formatChipOptionLabel(opt);
            if (opt.freq_mhz === selectedFreq) optionEl.selected = true;
            select.append(optionEl);
          }
          if (selectedFreq != null) select.value = String(selectedFreq);
          select.addEventListener('change', () => {
            const val = Number(select.value);
            if (Number.isInteger(val) && val >= 100 && val <= 2000 && st) {
              st.chipSelections.set(key, val);
              select.classList.toggle('is-auto-best', val === autoFreq);
              const nextSel = getSelectedChipFreqState(scope, summary);
              if (!st.profileNameEdited) {
                st.profileName = defaultScanProfileName(nextSel.min_freq_mhz, nextSel.max_freq_mhz);
                const nameInput = container.querySelector('.scanner-chip-best-name-input');
                if (nameInput) nameInput.value = st.profileName;
              }
            }
          });
          row.append(select);
        }

        rows.append(row);
      }
      card.append(rows);
    }

    grid.append(card);
  }
  container.append(grid);

  if (!running && selState.has_chip_freqs && isScannerAdmin()) {
    const footer = element('div', 'scanner-chip-best-footer');
    const nameWrap = element('div', 'scanner-chip-best-name-wrap');
    const nameLabel = element('label', 'scanner-chip-best-name-label', t('scannerProfileNameLabel'));
    const inputId = `${containerId}-name`;
    nameLabel.setAttribute('for', inputId);
    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.id = inputId;
    nameInput.maxLength = 64;
    nameInput.className = 'scanner-chip-best-name-input';
    nameInput.value = st?.profileName || defaultScanProfileName(selState.min_freq_mhz, selState.max_freq_mhz);
    nameInput.disabled = scannerSending;
    nameInput.addEventListener('input', () => {
      if (st) {
        st.profileName = nameInput.value;
        st.profileNameEdited = true;
      }
    });
    nameWrap.append(nameLabel, nameInput);

    const actions = element('div', 'scanner-chip-best-footer-actions');
    const saveProfileBtn = element('button', 'primary-button btn-sm', t('scannerSaveAsProfileBtn'));
    saveProfileBtn.type = 'button';
    saveProfileBtn.disabled = scannerSending;
    saveProfileBtn.addEventListener('click', () => void saveScannerSelectionAsProfile(scope, summary, messageId));

    const savePresetBtn = element('button', 'secondary-button btn-sm', t('scannerSaveAsFreqPresetBtn'));
    savePresetBtn.type = 'button';
    savePresetBtn.disabled = scannerSending;
    savePresetBtn.addEventListener('click', () => void saveScannerSelectionAsFreqPreset(scope, summary, messageId));

    actions.append(saveProfileBtn, savePresetBtn);
    footer.append(nameWrap, actions);
    container.append(footer);
  }
}

async function fetchOperatingSettingsSnapshot() {
  const resp = await fetch('/api/v1/operating/settings', {
    cache: 'no-store',
    credentials: 'same-origin',
    signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined,
    headers: { Accept: 'application/json' }
  });
  if (resp.status === 401) throw new Error(t('updateSignInFailed'));
  if (!resp.ok) throw new Error(t('errorUnavailable'));
  const snapshot = await resp.json();
  if (!snapshot || !Number.isSafeInteger(snapshot.revision) || !snapshot.settings) {
    throw new Error(t('errorUnavailable'));
  }
  return snapshot;
}

async function postOperatingSettingsSnapshot(expectedRevision, nextSettings) {
  const resp = await fetch('/api/v1/operating/settings', {
    method: 'POST',
    cache: 'no-store',
    credentials: 'same-origin',
    signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined,
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      expected_revision: expectedRevision,
      settings: nextSettings
    })
  });
  if (resp.status === 401) throw new Error(t('updateSignInFailed'));
  if (resp.status === 409) throw new Error(t('profileConflict'));
  if (resp.status === 400) throw new Error(t('profileEditorValidationError'));
  if (!resp.ok) throw new Error(t('scannerApplyFailed'));
  return resp.json();
}

function resolveScannerSaveName(scope, selState) {
  const st = scannerScopeState[scope];
  const raw = (st?.profileName ?? '').trim() || defaultScanProfileName(selState.min_freq_mhz, selState.max_freq_mhz);
  if (!raw || raw.length > 64) return null;
  return raw;
}

async function saveScannerSelectionAsProfile(scope, summary, messageId) {
  if (!summary || scannerSending || !scannerAvailable) return;
  const sel = getSelectedChipFreqState(scope, summary);
  if (!sel.has_chip_freqs || !Number.isInteger(sel.median_freq_mhz) || sel.median_freq_mhz < 100 || sel.median_freq_mhz > 2000) {
    text(messageId, t('scannerPerChipNoChips'));
    return;
  }
  const profileName = resolveScannerSaveName(scope, sel);
  if (!profileName) {
    text(messageId, t('scannerProfileNameRequired'));
    return;
  }

  scannerSending = true;
  text(messageId, '');
  renderScannerStatus();
  renderScannerReportDetail();
  try {
    const snapshot = await fetchOperatingSettingsSnapshot();
    const existing = Array.isArray(snapshot.settings.templates) ? snapshot.settings.templates : [];
    const existingIdx = existing.findIndex(item => item?.name === profileName);
    const existingTemplate = existingIdx >= 0 ? existing[existingIdx] : null;
    const nextTemplate = {
      ...(existingTemplate || {}),
      name: profileName,
      frequency_preset_id: null,
      frequency_mhz: sel.median_freq_mhz,
      board_mhz: [null, null, null],
      chip_mhz: sel.chip_mhz,
      fan_percent: existingTemplate?.fan_percent ?? null
    };
    const nextTemplates = existingIdx >= 0
      ? existing.map((item, idx) => idx === existingIdx ? nextTemplate : item)
      : [...existing, nextTemplate];
    const nextSettings = {
      ...snapshot.settings,
      templates: nextTemplates,
      selected: profileName
    };
    const saved = await postOperatingSettingsSnapshot(snapshot.revision, nextSettings);
    text(messageId, t('scannerPerChipApplied', {
      name: profileName,
      revision: displayValue(saved?.revision ?? snapshot.revision + 1)
    }));
    if (typeof loadOperatingSettings === 'function') void loadOperatingSettings(false);
    if (typeof loadOperating === 'function') void loadOperating(false);
  } catch (error) {
    text(messageId, error?.message || t('scannerApplyFailed'));
  } finally {
    scannerSending = false;
    renderScannerStatus();
    renderScannerReportDetail();
  }
}

async function saveScannerSelectionAsFreqPreset(scope, summary, messageId) {
  if (!summary || scannerSending || !scannerAvailable) return;
  const sel = getSelectedChipFreqState(scope, summary);
  if (!sel.has_chip_freqs || !Number.isInteger(sel.median_freq_mhz) || sel.median_freq_mhz < 100 || sel.median_freq_mhz > 2000) {
    text(messageId, t('scannerPerChipNoChips'));
    return;
  }
  const presetName = resolveScannerSaveName(scope, sel);
  if (!presetName) {
    text(messageId, t('scannerProfileNameRequired'));
    return;
  }

  scannerSending = true;
  text(messageId, '');
  renderScannerStatus();
  renderScannerReportDetail();
  try {
    const snapshot = await fetchOperatingSettingsSnapshot();
    const existing = Array.isArray(snapshot.settings.frequency_presets) ? snapshot.settings.frequency_presets : [];
    const existingIdx = existing.findIndex(item => item?.name === presetName);
    const existingPreset = existingIdx >= 0 ? existing[existingIdx] : null;
    const id = existingPreset?.id || makeScannerPresetId('freq', presetName, existing.map(item => item?.id));
    const nextPreset = {
      id,
      name: presetName,
      frequency_mhz: sel.median_freq_mhz,
      board_mhz: [null, null, null],
      chip_mhz: sel.chip_mhz,
      fan_percent: existingPreset?.fan_percent ?? null,
      voltage_mv: snapshot.voltage_available === true ? (existingPreset?.voltage_mv ?? null) : null
    };
    const nextPresets = existingIdx >= 0
      ? existing.map((item, idx) => idx === existingIdx ? nextPreset : item)
      : [...existing, nextPreset];
    const templates = Array.isArray(snapshot.settings.templates) ? snapshot.settings.templates : [];
    const nextTemplates = templates.map(tpl => {
      if (tpl.frequency_preset_id !== id) return tpl;
      const updated = {
        ...tpl,
        frequency_mhz: nextPreset.frequency_mhz,
        board_mhz: nextPreset.board_mhz,
        chip_mhz: nextPreset.chip_mhz,
        fan_percent: nextPreset.fan_percent
      };
      if (snapshot.voltage_available === true) {
        updated.voltage_mv = nextPreset.voltage_mv;
      }
      return updated;
    });
    const nextSettings = {
      ...snapshot.settings,
      frequency_presets: nextPresets,
      templates: nextTemplates
    };
    const saved = await postOperatingSettingsSnapshot(snapshot.revision, nextSettings);
    text(messageId, t('scannerFreqPresetSaved', {
      name: presetName,
      revision: displayValue(saved?.revision ?? snapshot.revision + 1)
    }));
    if (typeof loadOperatingSettings === 'function') void loadOperatingSettings(false);
    if (typeof loadOperating === 'function') void loadOperating(false);
  } catch (error) {
    text(messageId, error?.message || t('scannerApplyFailed'));
  } finally {
    scannerSending = false;
    renderScannerStatus();
    renderScannerReportDetail();
  }
}

function scannerFiniteNum(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function parseOptionalFilterNumber(raw) {
  if (raw === null || raw === undefined) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
}

function countActiveScannerFilters(filters) {
  if (!filters) return 0;
  let count = 0;
  for (const field of SCANNER_FILTER_FIELDS) {
    if (parseOptionalFilterNumber(filters[field.key]) !== null) count++;
  }
  if (filters.status && filters.status !== 'all') count++;
  return count;
}

function scannerStepSortValue(step, col) {
  switch (col) {
    case 'freq': return scannerFiniteNum(step?.freq_mhz);
    case 'voltage': return scannerFiniteNum(step?.voltage_mv);
    case 'hashrate': return scannerFiniteNum(step?.avg_hashrate_ksol);
    case 'power': return scannerFiniteNum(step?.power_w ?? step?.avg_power_w);
    case 'efficiency': {
      const e = scannerFiniteNum(step?.efficiency_j_per_ksol);
      return e !== null && e > 0 ? e : null;
    }
    case 'temp': return scannerFiniteNum(step?.max_temp_c);
    case 'shares': return scannerFiniteNum(step?.accepted_shares ?? 0);
    case 'solutions': return scannerFiniteNum(step?.valid_solutions);
    case 'hw': return scannerFiniteNum(step?.hw_errors ?? 0);
    case 'status': {
      if (step?.status == null) return null;
      return SCANNER_STEP_STATUS_ORDER.get(step.status) ?? 99;
    }
    default: return null;
  }
}

function filterAndSortScannerSteps(steps, scope) {
  if (!Array.isArray(steps) || !steps.length) return [];
  const st = scannerScopeState[scope];
  const f = st?.filters ?? defaultScannerFilters();
  const sort = st?.sort ?? defaultScannerSort();
  const selectedSet = st?.selectedStepKeys;

  const freqMin = parseOptionalFilterNumber(f.freqMin);
  const freqMax = parseOptionalFilterNumber(f.freqMax);
  const minHashrate = parseOptionalFilterNumber(f.minHashrate);
  const maxPower = parseOptionalFilterNumber(f.maxPower);
  const maxEfficiency = parseOptionalFilterNumber(f.maxEfficiency);
  const maxTemp = parseOptionalFilterNumber(f.maxTemp);
  const minShares = parseOptionalFilterNumber(f.minShares);
  const minSolutions = parseOptionalFilterNumber(f.minSolutions);
  const maxHw = parseOptionalFilterNumber(f.maxHw);
  const statusFilter = f.status || 'all';

  const entries = [];
  for (let origIdx = 0; origIdx < steps.length; origIdx++) {
    const step = steps[origIdx];
    const key = scannerStepKey(step, origIdx);
    if (freqMin !== null) {
      const v = scannerFiniteNum(step?.freq_mhz);
      if (v === null || v < freqMin) continue;
    }
    if (freqMax !== null) {
      const v = scannerFiniteNum(step?.freq_mhz);
      if (v === null || v > freqMax) continue;
    }
    if (minHashrate !== null) {
      const v = scannerFiniteNum(step?.avg_hashrate_ksol);
      if (v === null || v < minHashrate) continue;
    }
    if (maxPower !== null) {
      const p = scannerFiniteNum(step?.power_w ?? step?.avg_power_w);
      if (p === null || p > maxPower) continue;
    }
    if (maxEfficiency !== null) {
      const e = scannerFiniteNum(step?.efficiency_j_per_ksol);
      if (e === null || e <= 0 || e > maxEfficiency) continue;
    }
    if (maxTemp !== null) {
      const v = scannerFiniteNum(step?.max_temp_c);
      if (v === null || v > maxTemp) continue;
    }
    if (minShares !== null) {
      const v = scannerFiniteNum(step?.accepted_shares ?? 0);
      if (v === null || v < minShares) continue;
    }
    if (minSolutions !== null) {
      const v = scannerFiniteNum(step?.valid_solutions);
      if (v === null || v < minSolutions) continue;
    }
    if (maxHw !== null) {
      const v = scannerFiniteNum(step?.hw_errors ?? 0);
      if (v === null || v > maxHw) continue;
    }
    if (statusFilter === 'ok' && step?.status !== 'ok') continue;
    if (statusFilter === 'issues' && step?.status === 'ok') continue;
    if (statusFilter === 'selected' && (!selectedSet || !selectedSet.has(key))) continue;

    entries.push({ step, origIdx, key });
  }

  if (sort.col && (sort.dir === 'asc' || sort.dir === 'desc')) {
    const dirMul = sort.dir === 'asc' ? 1 : -1;
    entries.sort((a, b) => {
      const av = scannerStepSortValue(a.step, sort.col);
      const bv = scannerStepSortValue(b.step, sort.col);
      const aMissing = av === null;
      const bMissing = bv === null;
      if (aMissing && bMissing) return a.origIdx - b.origIdx;
      if (aMissing) return 1;
      if (bMissing) return -1;
      if (av !== bv) return (av < bv ? -1 : 1) * dirMul;
      return a.origIdx - b.origIdx;
    });
  }

  return entries;
}

function getScannerScopeContext(scope) {
  if (scope === 'live') {
    return {
      tbodyId: 'scanner-live-steps',
      steps: scannerStatus?.steps ?? [],
      bestPerf: scannerStatus?.best_performance ?? scannerStatus?.best ?? null,
      bestEff: scannerStatus?.best_efficiency ?? null,
      expandedSet: scannerLiveExpanded,
      messageId: 'scanner-apply-message'
    };
  }
  return {
    tbodyId: 'scanner-report-detail-steps',
    steps: scannerActiveReport?.steps ?? [],
    bestPerf: scannerActiveReport?.best_performance ?? scannerActiveReport?.best ?? null,
    bestEff: scannerActiveReport?.best_efficiency ?? null,
    expandedSet: scannerDetailExpanded,
    messageId: 'scanner-detail-message'
  };
}

function rerenderScannerScopeTable(scope) {
  const ctx = getScannerScopeContext(scope);
  renderScannerStepsTable(ctx.tbodyId, ctx.steps, ctx.bestPerf, ctx.bestEff, ctx.expandedSet, scope, ctx.messageId);
}

function syncScannerFilterInputs(scope) {
  const st = scannerScopeState[scope];
  if (!st) return;
  const f = st.filters ?? defaultScannerFilters();
  for (const field of SCANNER_FILTER_FIELDS) {
    const input = $(`scanner-${scope}-filter-${field.idSuffix}`);
    if (input && input.value !== String(f[field.key] ?? '')) {
      input.value = String(f[field.key] ?? '');
    }
  }
  const statusSel = $(`scanner-${scope}-filter-status`);
  const nextStatus = f.status || 'all';
  if (statusSel && statusSel.value !== nextStatus) {
    statusSel.value = nextStatus;
  }
}

function syncScannerSortHeaders(scope) {
  const st = scannerScopeState[scope];
  const activeCol = st?.sort?.col ?? null;
  const activeDir = st?.sort?.dir ?? null;
  for (const col of SCANNER_SORT_COLS) {
    const th = $(`scanner-${scope}-sort-th-${col}`);
    const btn = $(`scanner-${scope}-sort-btn-${col}`);
    const ind = $(`scanner-${scope}-sort-ind-${col}`);
    const isActive = activeCol === col && (activeDir === 'asc' || activeDir === 'desc');
    if (th) {
      th.setAttribute('aria-sort', isActive ? (activeDir === 'asc' ? 'ascending' : 'descending') : 'none');
    }
    if (btn) {
      btn.classList.toggle('is-sorted', isActive);
    }
    if (ind) {
      ind.textContent = isActive ? (activeDir === 'asc' ? '▲' : '▼') : '⇅';
    }
  }
}

function toggleScannerSort(scope, col) {
  const st = scannerScopeState[scope];
  if (!st || !SCANNER_SORT_COLS.includes(col)) return;
  const initialDir = SCANNER_SORT_DEFAULT_DESC.has(col) ? 'desc' : 'asc';
  const oppositeDir = initialDir === 'desc' ? 'asc' : 'desc';
  if (st.sort.col !== col) {
    st.sort = { col, dir: initialDir };
  } else if (st.sort.dir === initialDir) {
    st.sort = { col, dir: oppositeDir };
  } else {
    st.sort = defaultScannerSort();
  }
  syncScannerSortHeaders(scope);
  rerenderScannerScopeTable(scope);
}

function ensureScannerFilterBar(scope) {
  const bar = $(`scanner-${scope}-filter-bar`);
  if (!bar) return null;
  if (bar.dataset?.mounted === '1') return bar;

  const st = scannerScopeState[scope];
  const header = element('div', 'scanner-filter-header');
  const titleWrap = element('div', 'scanner-filter-title-wrap');
  titleWrap.append(element('span', 'scanner-filter-title', t('scannerFilterTitle')));

  const countEl = element('span', 'scanner-filter-count tabular-nums', '');
  countEl.id = `scanner-${scope}-filter-count`;
  titleWrap.append(countEl);

  const activeBadge = element('span', 'scanner-filter-badge tabular-nums', '');
  activeBadge.id = `scanner-${scope}-filter-active`;
  activeBadge.hidden = true;
  titleWrap.append(activeBadge);

  const actions = element('div', 'scanner-filter-actions');
  const selectBtn = element('button', 'secondary-button btn-sm', t('scannerFilterSelectMatching'));
  selectBtn.type = 'button';
  selectBtn.id = `scanner-${scope}-filter-select-btn`;
  selectBtn.addEventListener('click', () => {
    const scopeSt = scannerScopeState[scope];
    if (!scopeSt || scannerSending) return;
    const ctx = getScannerScopeContext(scope);
    const visible = filterAndSortScannerSteps(ctx.steps, scope);
    for (const entry of visible) {
      scopeSt.selectedStepKeys.add(entry.key);
    }
    rerenderScannerScopeTable(scope);
  });

  const resetBtn = element('button', 'text-button btn-sm', t('scannerFilterReset'));
  resetBtn.type = 'button';
  resetBtn.id = `scanner-${scope}-filter-reset-btn`;
  resetBtn.addEventListener('click', () => {
    const scopeSt = scannerScopeState[scope];
    if (!scopeSt) return;
    scopeSt.filters = defaultScannerFilters();
    scopeSt.sort = defaultScannerSort();
    syncScannerFilterInputs(scope);
    syncScannerSortHeaders(scope);
    rerenderScannerScopeTable(scope);
  });
  actions.append(selectBtn, resetBtn);
  header.append(titleWrap, actions);

  const grid = element('div', 'scanner-filter-grid');
  for (const field of SCANNER_FILTER_FIELDS) {
    const wrap = element('label', 'scanner-filter-field');
    if (field.wrapSuffix) wrap.id = `scanner-${scope}-filter-${field.wrapSuffix}`;
    wrap.append(element('span', 'scanner-filter-label', t(field.labelKey)));

    const input = document.createElement('input');
    input.type = 'number';
    input.id = `scanner-${scope}-filter-${field.idSuffix}`;
    input.step = field.step;
    if (field.min !== undefined) input.min = field.min;
    input.setAttribute('inputmode', 'decimal');
    input.placeholder = '—';
    input.value = String(st?.filters?.[field.key] ?? '');
    input.addEventListener('input', () => {
      const scopeSt = scannerScopeState[scope];
      if (!scopeSt) return;
      scopeSt.filters[field.key] = input.value;
      rerenderScannerScopeTable(scope);
    });
    wrap.append(input);
    grid.append(wrap);
  }

  const statusWrap = element('label', 'scanner-filter-field');
  statusWrap.append(element('span', 'scanner-filter-label', t('scannerFilterStatus')));
  const statusSel = document.createElement('select');
  statusSel.id = `scanner-${scope}-filter-status`;
  const statusOptions = [
    ['all', 'scannerFilterStatusAll'],
    ['ok', 'scannerFilterStatusOk'],
    ['issues', 'scannerFilterStatusIssues'],
    ['selected', 'scannerFilterStatusSelected']
  ];
  for (const [val, labelKey] of statusOptions) {
    const opt = document.createElement('option');
    opt.value = val;
    opt.textContent = t(labelKey);
    statusSel.append(opt);
  }
  statusSel.value = st?.filters?.status || 'all';
  statusSel.addEventListener('change', () => {
    const scopeSt = scannerScopeState[scope];
    if (!scopeSt) return;
    scopeSt.filters.status = statusSel.value || 'all';
    rerenderScannerScopeTable(scope);
  });
  statusWrap.append(statusSel);
  grid.append(statusWrap);

  bar.replaceChildren(header, grid);
  if (!bar.dataset) bar.dataset = {};
  bar.dataset.mounted = '1';
  syncScannerSortHeaders(scope);
  return bar;
}

function updateScannerFilterBar(scope, steps, visibleEntries) {
  const bar = ensureScannerFilterBar(scope);
  if (!bar) return;
  const total = Array.isArray(steps) ? steps.length : 0;
  if (!total) {
    bar.hidden = true;
    return;
  }
  bar.hidden = false;

  const hasPower = steps.some(s => scannerFiniteNum(s?.power_w ?? s?.avg_power_w) !== null);
  const hasEff = steps.some(s => {
    const e = scannerFiniteNum(s?.efficiency_j_per_ksol);
    return e !== null && e > 0;
  });
  const powerWrap = $(`scanner-${scope}-filter-power-wrap`);
  if (powerWrap) powerWrap.hidden = !hasPower;
  const effWrap = $(`scanner-${scope}-filter-eff-wrap`);
  if (effWrap) effWrap.hidden = !hasEff;

  const shown = Array.isArray(visibleEntries) ? visibleEntries.length : 0;
  const countEl = $(`scanner-${scope}-filter-count`);
  if (countEl) {
    countEl.textContent = t('scannerFilterShowing', {
      shown: displayValue(shown),
      total: displayValue(total)
    });
  }

  const st = scannerScopeState[scope];
  const activeCount = countActiveScannerFilters(st?.filters);
  const activeBadge = $(`scanner-${scope}-filter-active`);
  if (activeBadge) {
    activeBadge.hidden = activeCount === 0;
    if (activeCount > 0) {
      activeBadge.textContent = t('scannerFilterActiveCount', { n: displayValue(activeCount) });
    }
  }

  const selectBtn = $(`scanner-${scope}-filter-select-btn`);
  if (selectBtn) {
    selectBtn.disabled = scannerSending || shown === 0;
  }
  const hasSort = Boolean(st?.sort?.col && st?.sort?.dir);
  const resetBtn = $(`scanner-${scope}-filter-reset-btn`);
  if (resetBtn) {
    resetBtn.disabled = activeCount === 0 && !hasSort;
  }
}

function getCheckedScannerSteps(scope, steps) {
  const st = scannerScopeState[scope];
  if (!st || !Array.isArray(steps) || !steps.length) return [];
  const checked = [];
  for (let idx = 0; idx < steps.length; idx++) {
    const step = steps[idx];
    if (st.selectedStepKeys.has(scannerStepKey(step, idx))) {
      checked.push(step);
    }
  }
  return checked;
}

function syncScannerSelectAllCheckbox(scope, visibleEntries) {
  const selectAll = $(`scanner-${scope}-select-all`);
  if (!selectAll) return;
  const st = scannerScopeState[scope];
  if (!Array.isArray(visibleEntries) || !visibleEntries.length || !st) {
    selectAll.checked = false;
    selectAll.indeterminate = false;
    selectAll.disabled = true;
    return;
  }
  selectAll.disabled = scannerSending;
  let checkedCount = 0;
  for (const entry of visibleEntries) {
    if (st.selectedStepKeys.has(entry.key)) checkedCount++;
  }
  selectAll.checked = checkedCount === visibleEntries.length;
  selectAll.indeterminate = checkedCount > 0 && checkedCount < visibleEntries.length;
}

function renderScannerBulkBar(scope, steps, bestPerf, bestEff, messageId) {
  const bar = $(`scanner-${scope}-bulk-bar`);
  if (!bar) return;
  const checked = getCheckedScannerSteps(scope, steps);
  if (!checked.length) {
    bar.hidden = true;
    bar.replaceChildren();
    return;
  }

  bar.hidden = false;
  bar.replaceChildren();
  bar.append(element('span', 'scanner-bulk-count tabular-nums', t('scannerBulkSelectedCount', { n: displayValue(checked.length) })));

  const actions = element('div', 'scanner-bulk-actions');
  const bestBtn = element('button', 'secondary-button btn-sm', t('scannerBulkBestFromSelected'));
  bestBtn.type = 'button';
  bestBtn.disabled = scannerSending;
  bestBtn.addEventListener('click', () => applyBulkBestFromSelected(scope, steps, bestPerf, bestEff, messageId));
  actions.append(bestBtn);

  if (isScannerAdmin()) {
    const ladderBtn = element('button', 'primary-button btn-sm', t('scannerBulkSaveStabLadder'));
    ladderBtn.type = 'button';
    ladderBtn.disabled = scannerSending;
    ladderBtn.addEventListener('click', () => void saveBulkStabLadder(scope, steps, messageId));
    actions.append(ladderBtn);
  }

  const clearBtn = element('button', 'text-button btn-sm', t('scannerBulkClearSelection'));
  clearBtn.type = 'button';
  clearBtn.disabled = scannerSending;
  clearBtn.addEventListener('click', () => {
    scannerScopeState[scope]?.selectedStepKeys.clear();
    if (scope === 'live') {
      renderScannerStepsTable('scanner-live-steps', steps, bestPerf, bestEff, scannerLiveExpanded, 'live', 'scanner-apply-message');
    } else {
      renderScannerStepsTable('scanner-report-detail-steps', steps, bestPerf, bestEff, scannerDetailExpanded, 'detail', 'scanner-detail-message');
    }
  });
  actions.append(clearBtn);
  bar.append(actions);
}

function applyBulkBestFromSelected(scope, steps, bestPerf, bestEff, messageId) {
  const checked = getCheckedScannerSteps(scope, steps);
  const subsetSummary = computePerChipBest(checked);
  if (!subsetSummary || !subsetSummary.has_chip_freqs) {
    text(messageId, t('scannerBulkNoBoardData'));
    return;
  }
  const st = scannerScopeState[scope];
  if (!st) return;
  for (const b of subsetSummary.boards) {
    for (const ch of b.chips) {
      if (ch.freq_mhz != null) {
        const mhz = Math.round(Number(ch.freq_mhz));
        if (mhz >= 100 && mhz <= 2000) {
          st.chipSelections.set(`${b.board}:${ch.chip}`, mhz);
        }
      }
    }
  }
  if (!st.profileNameEdited) {
    st.profileName = defaultScanProfileName(subsetSummary.min_freq_mhz, subsetSummary.max_freq_mhz);
  }
  const containerId = scope === 'live' ? 'scanner-live-chip-best' : 'scanner-detail-chip-best';
  const running = scope === 'live' && scannerStatus?.state === 'running';
  renderPerChipBestCard(containerId, steps, { scope, running, bestPerf, bestEff, messageId });
  $(containerId)?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
}

async function saveBulkStabLadder(scope, steps, messageId) {
  if (scannerSending || !scannerAvailable) return;
  const checked = getCheckedScannerSteps(scope, steps);
  const freqSet = new Set();
  for (const step of checked) {
    const f = Math.round(Number(step?.freq_mhz));
    if (Number.isInteger(f) && f >= 100 && f <= 2000) freqSet.add(f);
  }
  const freqsDesc = Array.from(freqSet).sort((a, b) => b - a);
  if (!freqsDesc.length) {
    text(messageId, t('scannerBulkNoFreqs'));
    return;
  }
  const maxF = freqsDesc[0];
  const minF = freqsDesc[freqsDesc.length - 1];
  const name = (maxF === minF ? `Scan ${maxF} MHz` : `Scan ${maxF}-${minF} MHz`).slice(0, 64);

  scannerSending = true;
  text(messageId, '');
  renderScannerStatus();
  renderScannerReportDetail();
  try {
    const getResp = await fetch('/api/v1/stabilization', {
      cache: 'no-store',
      credentials: 'same-origin',
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined,
      headers: { Accept: 'application/json' }
    });
    if (getResp.status === 401) throw new Error(t('updateSignInFailed'));
    if (getResp.status === 404 || getResp.status === 503) throw new Error(t('scannerStabLadderUnavailable'));
    if (!getResp.ok) throw new Error(t('scannerStabLadderFailed'));
    const existingData = await getResp.json();
    const existingPresets = Array.isArray(existingData?.stabilization_presets) ? existingData.stabilization_presets : [];
    const id = makeScannerPresetId('stab', name, existingPresets.map(p => p?.id));
    const baseCfg = (typeof stabDefaultConfig === 'function') ? stabDefaultConfig() : {
      enabled: true,
      recover_below_c: 80,
      throttle_from_c: 85,
      fast_throttle_from_c: 90,
      step_down_mhz: 10,
      step_down_interval_secs: 15,
      fast_heat_stop_secs: 15,
      recover_hold_secs: 120,
      recover_step_mhz: 25,
      min_freq_mhz: Math.min(500, minF),
      throttle_neighbors_on_sustained_heat: true,
      safe_frequencies_mhz: [],
      board_overrides: {}
    };
    baseCfg.safe_frequencies_mhz = freqsDesc;
    baseCfg.min_freq_mhz = Math.min(baseCfg.min_freq_mhz, minF);

    const postResp = await fetch('/api/v1/stabilization', {
      method: 'POST',
      cache: 'no-store',
      credentials: 'same-origin',
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined,
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'save_preset',
        preset: { id, name, config: baseCfg }
      })
    });
    if (postResp.status === 401) throw new Error(t('updateSignInFailed'));
    if (postResp.status === 404 || postResp.status === 503) throw new Error(t('scannerStabLadderUnavailable'));
    if (!postResp.ok) throw new Error(t('scannerStabLadderFailed'));
    text(messageId, t('scannerStabLadderSaved', {
      name,
      count: displayValue(freqsDesc.length)
    }));
    if (typeof loadStabilization === 'function') void loadStabilization(false);
  } catch (error) {
    text(messageId, error?.message || t('scannerStabLadderFailed'));
  } finally {
    scannerSending = false;
    renderScannerStatus();
    renderScannerReportDetail();
  }
}

function renderScannerStepsTable(tbodyId, steps, bestPerf, bestEff = null, expandedSet = null, scope = 'live', messageId = 'scanner-apply-message') {
  const tbody = $(tbodyId);
  if (!tbody) return;
  tbody.replaceChildren();
  const st = scannerScopeState[scope];
  syncScannerSortHeaders(scope);
  if (!Array.isArray(steps) || !steps.length) {
    tableMessage(tbody, 11, t('scannerNoSteps'));
    updateScannerFilterBar(scope, steps, []);
    syncScannerSelectAllCheckbox(scope, []);
    renderScannerBulkBar(scope, steps, bestPerf, bestEff, messageId);
    return;
  }
  const visibleEntries = filterAndSortScannerSteps(steps, scope);
  updateScannerFilterBar(scope, steps, visibleEntries);
  if (!visibleEntries.length) {
    tableMessage(tbody, 11, t('scannerFilterNoMatches'));
    syncScannerSelectAllCheckbox(scope, visibleEntries);
    renderScannerBulkBar(scope, steps, bestPerf, bestEff, messageId);
    return;
  }
  for (const entry of visibleEntries) {
    const step = entry.step;
    const key = entry.key;
    const tr = element('tr');
    const isPerf = isBestStep(step, bestPerf);
    const isEco = isBestStep(step, bestEff);
    if (isPerf || isEco) {
      tr.className = isPerf && isEco
        ? 'scanner-best-row scanner-eco-row'
        : isPerf ? 'scanner-best-row' : 'scanner-eco-row';
    }

    const hasBoards = Array.isArray(step.boards) && step.boards.length > 0;
    const isExpanded = hasBoards && expandedSet ? expandedSet.has(key) : false;

    const checkCell = element('td', 'scanner-select-col');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = st ? st.selectedStepKeys.has(key) : false;
    cb.disabled = scannerSending;
    cb.setAttribute('aria-label', t('scannerSelectStepAria', { freq: displayValue(step.freq_mhz) }));
    cb.addEventListener('change', () => {
      if (!st) return;
      if (cb.checked) st.selectedStepKeys.add(key);
      else st.selectedStepKeys.delete(key);
      if (st.filters?.status === 'selected') {
        rerenderScannerScopeTable(scope);
        return;
      }
      const currentVisible = filterAndSortScannerSteps(steps, scope);
      syncScannerSelectAllCheckbox(scope, currentVisible);
      renderScannerBulkBar(scope, steps, bestPerf, bestEff, messageId);
    });
    checkCell.append(cb);

    const freqCell = element('td');
    if (hasBoards && expandedSet) {
      const toggleBtn = element('button', 'scanner-expand-btn', isExpanded ? '▾' : '▸');
      toggleBtn.type = 'button';
      toggleBtn.setAttribute('aria-expanded', isExpanded ? 'true' : 'false');
      toggleBtn.setAttribute('aria-label', t('scannerExpandStepBoards'));
      toggleBtn.addEventListener('click', () => {
        if (expandedSet.has(key)) expandedSet.delete(key);
        else expandedSet.add(key);
        renderScannerStepsTable(tbodyId, steps, bestPerf, bestEff, expandedSet, scope, messageId);
      });
      freqCell.append(toggleBtn);
    }
    freqCell.append(element('strong', '', `${displayValue(step.freq_mhz)} MHz`));
    if (isPerf) {
      freqCell.append(document.createTextNode(' '), element('span', 'mini-badge badge-perf', t('scannerBadgePerformance')));
    }
    if (isEco) {
      freqCell.append(document.createTextNode(' '), element('span', 'mini-badge badge-eco', t('scannerBadgePowerSave')));
    }

    const voltCell = element('td', '', step.voltage_mv != null ? `${displayValue(step.voltage_mv)} mV` : '—');
    const hrCell = element('td', 'num-cell', Number.isFinite(Number(step.avg_hashrate_ksol))
      ? `${displayValue(Number(Number(step.avg_hashrate_ksol).toFixed(2)))} kSol/s` : '—');

    const powerVal = step.power_w ?? step.avg_power_w;
    const powerCell = element('td', 'num-cell', powerVal != null && Number.isFinite(Number(powerVal))
      ? `${displayValue(Math.round(Number(powerVal)))} ${t('unitW')}` : '—');

    const effVal = step.efficiency_j_per_ksol;
    const effCell = element('td', 'num-cell', effVal != null && Number.isFinite(Number(effVal)) && Number(effVal) > 0
      ? `${displayValue(Number(Number(effVal).toFixed(1)))} ${t('unitJPerKsol')}` : '—');
    if (effVal != null && Number.isFinite(Number(effVal)) && Number(effVal) > 0) {
      const solPerW = step.sol_per_w != null && Number.isFinite(Number(step.sol_per_w))
        ? Number(step.sol_per_w)
        : (1000 / Number(effVal));
      effCell.title = `${displayValue(Number(solPerW.toFixed(2)))} ${t('unitSolPerW')}`;
    }

    const tempCell = element('td', 'num-cell', Number.isFinite(Number(step.max_temp_c))
      ? `${displayValue(Number(Number(step.max_temp_c).toFixed(1)))} °C` : '—');
    const sharesCell = element('td', '', `${displayValue(step.accepted_shares ?? 0)} / ${displayValue(step.rejected_shares ?? 0)}`);
    const solCell = element('td', 'num-cell', step.valid_solutions != null ? displayValue(step.valid_solutions) : '—');
    const hwCell = element('td', 'num-cell', displayValue(step.hw_errors ?? 0));

    const statusCell = element('td');
    const statusKey = scannerStepStatusKeys.get(step.status);
    const statusTag = element('span', step.status === 'ok' ? 'tag' : 'tag danger',
      statusKey ? t(statusKey) : String(step.status ?? '—'));
    statusCell.append(statusTag);

    tr.append(checkCell, freqCell, voltCell, hrCell, powerCell, effCell, tempCell, sharesCell, solCell, hwCell, statusCell);
    tbody.append(tr);

    if (isExpanded) {
      const detailTr = element('tr', 'scanner-step-detail-row');
      const detailTd = element('td');
      detailTd.colSpan = 11;
      const grid = element('div', 'scanner-step-boards-grid');
      renderBoardBreakdownCards(step.boards, grid);
      detailTd.append(grid);
      detailTr.append(detailTd);
      tbody.append(detailTr);
    }
  }
  syncScannerSelectAllCheckbox(scope, visibleEntries);
  renderScannerBulkBar(scope, steps, bestPerf, bestEff, messageId);
}

function renderScannerResumeStatus(wrapId, pillId, errorId, data) {
  const wrap = $(wrapId);
  const pill = $(pillId);
  const err = $(errorId);
  const resumed = typeof data?.resumed_profile === 'string' ? data.resumed_profile.trim() : '';
  const resumeErr = typeof data?.resume_error === 'string' ? data.resume_error.trim() : '';
  if (pill) {
    pill.hidden = !resumed;
    if (resumed) pill.textContent = t('scannerResumedProfile', { profile: resumed });
  }
  if (err) {
    err.hidden = !resumeErr;
    if (resumeErr) err.textContent = t('scannerResumeFailed', { error: resumeErr });
  }
  if (wrap) {
    wrap.hidden = !resumed && !resumeErr;
  }
}

function renderScannerStatus() {
  const authCard = $('scanner-auth-card');
  const workspace = $('scanner-workspace');
  if (authCard) authCard.hidden = !scannerAuthRequired;
  if (workspace) workspace.hidden = !scannerAvailable || scannerAuthRequired;
  if (typeof installedViews === 'object') {
    installedViews.scanner = scannerAvailable || scannerAuthRequired;
  }
  if (!scannerStatus || !scannerAvailable) return;

  const caps = scannerStatus.capabilities;
  if (caps) {
    seedScannerConfig(caps, scannerStatus.config);
    text('scanner-capabilities-note', t('scannerCapabilitiesNote', {
      family: String(caps.family ?? '—').toUpperCase(),
      min: displayValue(caps.freq_min_mhz ?? 0),
      max: displayValue(caps.freq_max_mhz ?? 0)
    }));
  }

  const powerAvailable = Boolean(scannerStatus.power_meter_available ?? caps?.power_meter_available);
  const powerSource = String(scannerStatus.power_meter_source ?? caps?.power_meter_source ?? t('scannerPowerSourceDefault'));
  const powerPill = $('scanner-power-meter-pill');
  if (powerPill) {
    powerPill.hidden = !powerAvailable;
    if (powerAvailable) powerPill.textContent = t('scannerPowerMeterActive', { source: powerSource });
  }
  const powerHint = $('scanner-power-hint-bar');
  if (powerHint) powerHint.hidden = powerAvailable;

  const state = scannerStatus.state ?? 'idle';
  const running = state === 'running';
  const statePill = $('scanner-state-pill');
  if (statePill) {
    const key = scannerStateKeys.get(state);
    statePill.textContent = key ? t(key) : state;
    statePill.classList.toggle('danger', state === 'aborted_thermal' || state === 'failed');
  }

  const startBtn = $('scanner-start-btn');
  const stopBtn = $('scanner-stop-btn');
  if (startBtn) {
    startBtn.hidden = running;
    startBtn.disabled = scannerSending;
  }
  if (stopBtn) {
    stopBtn.hidden = !running;
    stopBtn.disabled = scannerSending;
  }

  const inputs = document.querySelectorAll('#scanner-config-form input, #scanner-config-form .pill-btn');
  for (const el of inputs) {
    if (el.id === 'scanner-fan-percent') {
      el.disabled = running || ($('scanner-fan-auto')?.checked ?? true);
    } else {
      el.disabled = running;
    }
  }

  const prog = scannerStatus.progress;
  const showProgress = running || (prog && prog.total_steps > 0);
  const progWrap = $('scanner-progress-wrap');
  if (progWrap) progWrap.hidden = !showProgress;
  if (showProgress && prog) {
    const total = Math.max(1, Number(prog.total_steps) || 1);
    const current = Math.min(total, Number(prog.current_step) || 0);
    const pct = Math.round((current / total) * 100);
    const fill = $('scanner-progress-fill');
    if (fill) fill.style.width = `${pct}%`;
    text('scanner-progress-step', t('scannerStepProgress', {
      current: displayValue(current),
      total: displayValue(total)
    }));
    const curParts = [];
    if (prog.current_freq_mhz != null) curParts.push(`${displayValue(prog.current_freq_mhz)} MHz`);
    if (prog.current_voltage_mv != null) curParts.push(`${displayValue(prog.current_voltage_mv)} mV`);
    text('scanner-progress-current', curParts.join(' · '));
    text('scanner-progress-elapsed', t('scannerElapsed', { time: formatDurationSeconds(prog.elapsed_secs) }));
    text('scanner-progress-remaining', t('scannerRemaining', { time: formatDurationSeconds(prog.remaining_secs) }));
  }

  renderScannerLiveStepPanel(running, prog);

  const errBanner = $('scanner-error-banner');
  if (errBanner) {
    errBanner.hidden = !scannerStatus.error;
    errBanner.textContent = scannerStatus.error || '';
  }
  renderScannerResumeStatus('scanner-resume-status', 'scanner-resumed-pill', 'scanner-resume-error', scannerStatus);

  const bestPerf = scannerStatus.best_performance ?? scannerStatus.best ?? null;
  const bestEff = scannerStatus.best_efficiency ?? null;
  const applyBestBtn = $('scanner-live-apply-best');
  if (applyBestBtn) {
    applyBestBtn.hidden = !bestPerf || running;
    applyBestBtn.disabled = scannerSending;
    if (bestPerf) {
      applyBestBtn.textContent = t('scannerApplyPerformanceFreq', { freq: displayValue(bestPerf.freq_mhz) });
    }
  }
  const applyEcoBtn = $('scanner-live-apply-eco');
  if (applyEcoBtn) {
    applyEcoBtn.hidden = !bestEff || running;
    applyEcoBtn.disabled = scannerSending;
    if (bestEff) {
      applyEcoBtn.textContent = t('scannerApplyPowerSaveFreq', { freq: displayValue(bestEff.freq_mhz) });
    }
  }

  renderScannerSweepChart('live', scannerStatus.steps, bestPerf, bestEff);
  renderPerChipBestCard('scanner-live-chip-best', scannerStatus.steps, {
    scope: 'live',
    running,
    bestPerf,
    bestEff,
    messageId: 'scanner-apply-message'
  });
  renderScannerStepsTable('scanner-live-steps', scannerStatus.steps, bestPerf, bestEff, scannerLiveExpanded, 'live', 'scanner-apply-message');
}

function renderScannerReports() {
  const empty = $('scanner-reports-empty');
  const wrap = $('scanner-reports-table-wrap');
  const tbody = $('scanner-reports-list');
  if (!tbody) return;
  tbody.replaceChildren();
  const hasReports = Array.isArray(scannerReports) && scannerReports.length > 0;
  if (empty) empty.hidden = hasReports;
  if (wrap) wrap.hidden = !hasReports;
  if (!hasReports) return;

  for (const rep of scannerReports) {
    const tr = element('tr');
    const dateCell = element('td', '', formatScanDate(rep.created_at_unix));
    const cfg = rep.config ?? {};
    const rangeParts = [];
    if (cfg.freq_min_mhz != null && cfg.freq_max_mhz != null) {
      rangeParts.push(`${displayValue(cfg.freq_min_mhz)}–${displayValue(cfg.freq_max_mhz)} MHz`);
    }
    if (cfg.voltage_min_mv != null && cfg.voltage_max_mv != null) {
      rangeParts.push(`${displayValue(cfg.voltage_min_mv)}–${displayValue(cfg.voltage_max_mv)} mV`);
    }
    const rangeCell = element('td', '', rangeParts.join(' · ') || `${displayValue(rep.step_count ?? 0)}`);

    const best = rep.best;
    let bestText = '—';
    if (best && best.freq_mhz != null) {
      const parts = [`${displayValue(best.freq_mhz)} MHz`];
      if (best.voltage_mv != null) parts.push(`${displayValue(best.voltage_mv)} mV`);
      if (Number.isFinite(best.avg_hashrate_ksol)) {
        parts.push(`${displayValue(Number(best.avg_hashrate_ksol.toFixed(1)))} kSol/s`);
      }
      if (Number.isFinite(best.max_temp_c)) {
        parts.push(`${displayValue(Number(best.max_temp_c.toFixed(1)))} °C`);
      }
      bestText = parts.join(' · ');
    }
    const bestCell = element('td', '', bestText);

    const stKey = scannerStateKeys.get(rep.state);
    const stCell = element('td');
    stCell.append(element('span', rep.state === 'completed' ? 'tag' : 'tag danger',
      stKey ? t(stKey) : String(rep.state ?? '—')));

    const actCell = element('td');
    const actionsWrap = element('div', 'scanner-report-actions');
    const btn = element('button', 'secondary-button btn-sm', t('scannerReportInspect'));
    btn.type = 'button';
    btn.disabled = scannerSending;
    btn.addEventListener('click', () => void openScannerReport(rep.id));
    actionsWrap.append(btn);

    if (scannerPendingDeleteId === rep.id) {
      const confirmBtn = element('button', 'secondary-button danger-button btn-sm', t('scannerReportDeleteConfirm'));
      confirmBtn.type = 'button';
      confirmBtn.disabled = scannerSending;
      confirmBtn.addEventListener('click', () => void deleteScannerReport(rep.id));
      const cancelBtn = element('button', 'text-button btn-sm', t('scannerReportDeleteCancel'));
      cancelBtn.type = 'button';
      cancelBtn.disabled = scannerSending;
      cancelBtn.addEventListener('click', () => {
        scannerPendingDeleteId = null;
        renderScannerReports();
      });
      actionsWrap.append(confirmBtn, cancelBtn);
    } else {
      const delBtn = element('button', 'text-button btn-sm scanner-delete-btn', t('scannerReportDelete'));
      delBtn.type = 'button';
      delBtn.disabled = scannerSending;
      delBtn.addEventListener('click', () => {
        scannerPendingDeleteId = rep.id;
        renderScannerReports();
      });
      actionsWrap.append(delBtn);
    }
    actCell.append(actionsWrap);

    tr.append(dateCell, rangeCell, bestCell, stCell, actCell);
    tbody.append(tr);
  }
}

function renderScannerReportDetail() {
  const card = $('scanner-report-detail-card');
  if (!card) return;
  if (!scannerActiveReport) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  const rep = scannerActiveReport;
  const metaParts = [formatScanDate(rep.created_at_unix)];
  if (rep.family) metaParts.push(String(rep.family).toUpperCase());
  if (rep.id) metaParts.push(rep.id);
  text('scanner-report-detail-meta', metaParts.join(' · '));
  renderScannerResumeStatus('scanner-report-resume-status', 'scanner-report-resumed-pill', 'scanner-report-resume-error', rep);
  const bestPerf = rep.best_performance ?? rep.best ?? null;
  const bestEff = rep.best_efficiency ?? null;
  const applyBtn = $('scanner-report-apply-best');
  if (applyBtn) {
    applyBtn.hidden = !bestPerf;
    applyBtn.disabled = scannerSending;
    if (bestPerf) {
      applyBtn.textContent = t('scannerApplyPerformanceFreq', { freq: displayValue(bestPerf.freq_mhz) });
    }
  }
  const applyEcoBtn = $('scanner-report-apply-eco');
  if (applyEcoBtn) {
    applyEcoBtn.hidden = !bestEff;
    applyEcoBtn.disabled = scannerSending;
    if (bestEff) {
      applyEcoBtn.textContent = t('scannerApplyPowerSaveFreq', { freq: displayValue(bestEff.freq_mhz) });
    }
  }
  renderScannerSweepChart('detail', rep.steps, bestPerf, bestEff);
  renderPerChipBestCard('scanner-detail-chip-best', rep.steps, {
    scope: 'detail',
    running: false,
    bestPerf,
    bestEff,
    messageId: 'scanner-detail-message'
  });
  renderScannerStepsTable('scanner-report-detail-steps', rep.steps, bestPerf, bestEff, scannerDetailExpanded, 'detail', 'scanner-detail-message');
}

function scheduleScannerFastPoll(running) {
  if (scannerFastTimer) {
    window.clearInterval(scannerFastTimer);
    scannerFastTimer = null;
  }
  if (running && main.dataset.view === 'scanner') {
    scannerFastTimer = window.setInterval(() => {
      if (main.dataset.view === 'scanner' && !document.hidden) {
        void loadScannerStatus(false);
      } else {
        scheduleScannerFastPoll(false);
      }
    }, 2000);
  }
}

async function loadScannerStatus(authenticate = false) {
  if (scannerLoading) return;
  scannerLoading = true;
  try {
    const data = await scannerRequest(authenticate ? '/status?authenticate=1' : '/status');
    const wasRunning = scannerPrevState === 'running';
    scannerAuthRequired = false;
    scannerAvailable = true;
    scannerStatus = data;
    scannerPrevState = data?.state ?? null;
    text('scanner-auth-message', '');
    renderScannerStatus();
    scheduleScannerFastPoll(data?.state === 'running');
    if (wasRunning && data?.state !== 'running') {
      void loadScannerReports();
    }
    if (authenticate && typeof refreshAfterSignIn === 'function') {
      refreshAfterSignIn();
    }
  } catch (error) {
    if (error?.status === 401) {
      scannerAuthRequired = true;
      scannerAvailable = false;
      scannerStatus = null;
      scheduleScannerFastPoll(false);
      if (authenticate) text('scanner-auth-message', t('updateSignInFailed'));
      renderScannerStatus();
    } else {
      scannerAuthRequired = false;
      scannerAvailable = false;
      scheduleScannerFastPoll(false);
      renderScannerStatus();
    }
  } finally {
    scannerLoading = false;
    if (typeof renderConnection === 'function') renderConnection();
  }
}

async function loadScannerReports() {
  if (!scannerAvailable || scannerAuthRequired) return;
  try {
    const data = await scannerRequest('/reports');
    if (Array.isArray(data?.reports)) {
      scannerReports = data.reports;
      renderScannerReports();
    }
  } catch {
    // Non-fatal; keep existing report list
  }
}

async function openScannerReport(id) {
  if (!id || scannerSending) return;
  text('scanner-detail-message', '');
  try {
    const report = await scannerRequest(`/reports/${encodeURIComponent(id)}`);
    scannerActiveReport = report;
    scannerDetailExpanded.clear();
    resetScannerScopeState('detail', report?.id ?? id);
    renderScannerReportDetail();
    $('scanner-report-detail-card')?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  } catch (error) {
    text('scanner-detail-message', error?.message || t('errorUnavailable'));
  }
}

async function deleteScannerReport(id) {
  if (!id || scannerSending) return;
  scannerSending = true;
  text('scanner-reports-message', '');
  renderScannerReports();
  try {
    await scannerRequest(`/reports/${encodeURIComponent(id)}`, undefined, false, 'DELETE');
    scannerPendingDeleteId = null;
    scannerReports = scannerReports.filter(rep => rep.id !== id);
    if (scannerActiveReport?.id === id) {
      scannerActiveReport = null;
      scannerDetailExpanded.clear();
      resetScannerScopeState('detail', null);
      renderScannerReportDetail();
    }
    text('scanner-reports-message', t('scannerReportDeleted'));
    renderScannerReports();
    void loadScannerReports();
  } catch (error) {
    text('scanner-reports-message', error?.message || t('scannerReportDeleteFailed'));
  } finally {
    scannerSending = false;
    renderScannerReports();
  }
}

async function startScanner(event) {
  event.preventDefault();
  if (scannerSending || !scannerAvailable) return;
  const payload = readScannerConfigPayload();
  if (!payload) {
    text('scanner-action-message', t('scannerValidationError'));
    return;
  }
  scannerSending = true;
  text('scanner-action-message', '');
  renderScannerStatus();
  try {
    const data = await scannerRequest('/start', payload);
    resetScannerScopeState('live');
    scannerLiveExpanded.clear();
    scannerStatus = data;
    scannerPrevState = data?.state ?? 'running';
    scheduleScannerFastPoll(true);
  } catch (error) {
    if (error?.status === 401) {
      scannerAuthRequired = true;
      scannerAvailable = false;
    }
    text('scanner-action-message', error?.message || t('errorUnavailable'));
  } finally {
    scannerSending = false;
    renderScannerStatus();
  }
}

async function stopScanner() {
  if (scannerSending || !scannerAvailable) return;
  scannerSending = true;
  text('scanner-action-message', '');
  renderScannerStatus();
  try {
    const data = await scannerRequest('/stop', {});
    scannerStatus = data;
    scannerPrevState = data?.state ?? 'stopped';
    scheduleScannerFastPoll(false);
    void loadScannerReports();
  } catch (error) {
    text('scanner-action-message', error?.message || t('errorUnavailable'));
  } finally {
    scannerSending = false;
    renderScannerStatus();
  }
}

async function applyScannerBest(best, messageId, mode = 'performance') {
  if (!best || scannerSending || !scannerAvailable) return;
  const labelPrefix = mode === 'power_save' ? 'Power Save' : 'Performance';
  const name = best.voltage_mv != null
    ? `${labelPrefix} ${best.freq_mhz} MHz / ${best.voltage_mv} mV`
    : `${labelPrefix} ${best.freq_mhz} MHz`;
  scannerSending = true;
  text(messageId, '');
  renderScannerStatus();
  renderScannerReportDetail();
  try {
    const result = await scannerRequest('/apply', {
      freq_mhz: best.freq_mhz,
      voltage_mv: best.voltage_mv ?? null,
      mode,
      name,
      profile_name: name,
      expected_revision: null
    });
    text(messageId, t('scannerApplied', {
      name: result?.profile_name || name,
      revision: displayValue(result?.revision ?? 0)
    }));
    if (typeof loadOperating === 'function') void loadOperating(false);
  } catch (error) {
    text(messageId, error?.message || t('scannerApplyFailed'));
  } finally {
    scannerSending = false;
    renderScannerStatus();
    renderScannerReportDetail();
  }
}

function triggerBlobDownload(filename, mime, content) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function exportActiveReportJson() {
  if (!scannerActiveReport) return;
  const id = scannerActiveReport.id || 'scan-report';
  triggerBlobDownload(`${id}.json`, 'application/json;charset=utf-8', JSON.stringify(scannerActiveReport, null, 2));
}

function exportActiveReportCsv() {
  if (!scannerActiveReport) return;
  const id = scannerActiveReport.id || 'scan-report';
  const steps = scannerActiveReport.steps ?? [];
  const boardNums = new Set();
  for (const s of steps) {
    if (Array.isArray(s.boards)) {
      for (const b of s.boards) {
        if (b?.board != null) boardNums.add(Number(b.board));
      }
    }
  }
  const sortedBoards = Array.from(boardNums).filter(Number.isFinite).sort((a, b) => a - b);
  const header = [
    'index', 'freq_mhz', 'voltage_mv', 'duration_secs', 'avg_hashrate_ksol', 'peak_hashrate_ksol',
    'power_w', 'efficiency_j_per_ksol', 'sol_per_w',
    'max_temp_c', 'avg_temp_c', 'accepted_shares', 'rejected_shares', 'valid_solutions', 'hw_errors', 'status', 'score'
  ];
  for (const bn of sortedBoards) {
    header.push(`board${bn}_ksol`, `board${bn}_max_temp_c`, `board${bn}_pcb_temp_c`, `board${bn}_solutions`, `board${bn}_hw_errors`);
  }
  const rows = [header];
  for (const s of steps) {
    const eff = s.efficiency_j_per_ksol;
    const solPerW = s.sol_per_w ?? (eff && Number(eff) > 0 ? Number((1000 / Number(eff)).toFixed(3)) : '');
    const row = [
      s.index ?? '',
      s.freq_mhz ?? '',
      s.voltage_mv ?? '',
      s.duration_secs ?? '',
      s.avg_hashrate_ksol ?? '',
      s.peak_hashrate_ksol ?? '',
      s.power_w ?? s.avg_power_w ?? '',
      eff ?? '',
      solPerW,
      s.max_temp_c ?? '',
      s.avg_temp_c ?? '',
      s.accepted_shares ?? 0,
      s.rejected_shares ?? 0,
      s.valid_solutions ?? '',
      s.hw_errors ?? 0,
      s.status ?? '',
      s.score ?? ''
    ];
    if (sortedBoards.length > 0) {
      const bMap = new Map((Array.isArray(s.boards) ? s.boards : []).map(b => [Number(b.board), b]));
      for (const bn of sortedBoards) {
        const b = bMap.get(bn);
        row.push(
          b?.hashrate_ksol ?? '',
          b?.max_temp_c ?? '',
          b?.pcb_temp_c ?? '',
          b?.valid_solutions ?? '',
          b?.hw_errors ?? ''
        );
      }
    }
    rows.push(row);
  }
  const csv = rows.map(r => r.map(v => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\n') + '\n';
  triggerBlobDownload(`${id}.csv`, 'text/csv;charset=utf-8', csv);
}

function bindScanner() {
  const signIn = $('scanner-sign-in-button');
  if (signIn) {
    signIn.addEventListener('click', () => {
      text('scanner-auth-message', '');
      if (typeof triggerSignIn === 'function') void triggerSignIn('scanner-auth-message');
      else void loadScannerStatus(true);
    });
  }
  const form = $('scanner-config-form');
  if (form) form.addEventListener('submit', event => void startScanner(event));

  const stopBtn = $('scanner-stop-btn');
  if (stopBtn) stopBtn.addEventListener('click', () => void stopScanner());

  const fanAuto = $('scanner-fan-auto');
  const fanInput = $('scanner-fan-percent');
  if (fanAuto && fanInput) {
    fanAuto.addEventListener('change', () => {
      fanInput.disabled = fanAuto.checked || scannerStatus?.state === 'running';
      updateScannerEstimate();
    });
  }

  for (const id of ['scanner-freq-min', 'scanner-freq-max', 'scanner-freq-step', 'scanner-step-duration',
    'scanner-max-temp', 'scanner-volt-min', 'scanner-volt-max', 'scanner-volt-step']) {
    const input = $(id);
    if (input) input.addEventListener('input', updateScannerEstimate);
  }

  for (const group of document.querySelectorAll('.pill-group[data-pill-target]')) {
    const targetId = group.dataset.pillTarget;
    for (const btn of group.querySelectorAll('.pill-btn[data-pill-value]')) {
      btn.addEventListener('click', () => {
        const input = $(targetId);
        if (!input || input.disabled) return;
        input.value = btn.dataset.pillValue;
        updateScannerEstimate();
      });
    }
  }

  const liveApply = $('scanner-live-apply-best');
  if (liveApply) {
    liveApply.addEventListener('click', () => {
      const target = scannerStatus?.best_performance ?? scannerStatus?.best;
      if (target) void applyScannerBest(target, 'scanner-apply-message', 'performance');
    });
  }
  const liveApplyEco = $('scanner-live-apply-eco');
  if (liveApplyEco) {
    liveApplyEco.addEventListener('click', () => {
      if (scannerStatus?.best_efficiency) {
        void applyScannerBest(scannerStatus.best_efficiency, 'scanner-apply-message', 'power_save');
      }
    });
  }

  const repApply = $('scanner-report-apply-best');
  if (repApply) {
    repApply.addEventListener('click', () => {
      const target = scannerActiveReport?.best_performance ?? scannerActiveReport?.best;
      if (target) void applyScannerBest(target, 'scanner-detail-message', 'performance');
    });
  }
  const repApplyEco = $('scanner-report-apply-eco');
  if (repApplyEco) {
    repApplyEco.addEventListener('click', () => {
      if (scannerActiveReport?.best_efficiency) {
        void applyScannerBest(scannerActiveReport.best_efficiency, 'scanner-detail-message', 'power_save');
      }
    });
  }

  $('scanner-export-json')?.addEventListener('click', exportActiveReportJson);
  $('scanner-export-csv')?.addEventListener('click', exportActiveReportCsv);
  $('scanner-close-detail')?.addEventListener('click', () => {
    scannerActiveReport = null;
    scannerDetailExpanded.clear();
    resetScannerScopeState('detail', null);
    renderScannerReportDetail();
  });

  const liveSelectAll = $('scanner-live-select-all');
  if (liveSelectAll) {
    liveSelectAll.addEventListener('change', () => {
      const steps = scannerStatus?.steps;
      const st = scannerScopeState.live;
      if (!Array.isArray(steps)) return;
      const visibleEntries = filterAndSortScannerSteps(steps, 'live');
      if (liveSelectAll.checked) {
        for (const entry of visibleEntries) st.selectedStepKeys.add(entry.key);
      } else {
        for (const entry of visibleEntries) st.selectedStepKeys.delete(entry.key);
      }
      const bestPerf = scannerStatus?.best_performance ?? scannerStatus?.best ?? null;
      const bestEff = scannerStatus?.best_efficiency ?? null;
      renderScannerStepsTable('scanner-live-steps', steps, bestPerf, bestEff, scannerLiveExpanded, 'live', 'scanner-apply-message');
    });
  }
  const detailSelectAll = $('scanner-detail-select-all');
  if (detailSelectAll) {
    detailSelectAll.addEventListener('change', () => {
      const steps = scannerActiveReport?.steps;
      const st = scannerScopeState.detail;
      if (!Array.isArray(steps)) return;
      const visibleEntries = filterAndSortScannerSteps(steps, 'detail');
      if (detailSelectAll.checked) {
        for (const entry of visibleEntries) st.selectedStepKeys.add(entry.key);
      } else {
        for (const entry of visibleEntries) st.selectedStepKeys.delete(entry.key);
      }
      const bestPerf = scannerActiveReport?.best_performance ?? scannerActiveReport?.best ?? null;
      const bestEff = scannerActiveReport?.best_efficiency ?? null;
      renderScannerStepsTable('scanner-report-detail-steps', steps, bestPerf, bestEff, scannerDetailExpanded, 'detail', 'scanner-detail-message');
    });
  }
  for (const scope of ['live', 'detail']) {
    ensureScannerFilterBar(scope);
    for (const col of SCANNER_SORT_COLS) {
      const btn = $(`scanner-${scope}-sort-btn-${col}`);
      if (btn) {
        btn.addEventListener('click', () => toggleScannerSort(scope, col));
      }
    }
    syncScannerSortHeaders(scope);
  }

  const liveTabs = $('scanner-live-chart-tabs');
  if (liveTabs) {
    for (const btn of Array.from(liveTabs.children)) {
      const m = btn.dataset?.chartMetric;
      if (!m) continue;
      btn.addEventListener('click', () => {
        scannerLiveChartMetric = m;
        const bestPerf = scannerStatus?.best_performance ?? scannerStatus?.best ?? null;
        const bestEff = scannerStatus?.best_efficiency ?? null;
        renderScannerSweepChart('live', scannerStatus?.steps, bestPerf, bestEff);
      });
    }
  }
  const detailTabs = $('scanner-detail-chart-tabs');
  if (detailTabs) {
    for (const btn of Array.from(detailTabs.children)) {
      const m = btn.dataset?.chartMetric;
      if (!m) continue;
      btn.addEventListener('click', () => {
        scannerDetailChartMetric = m;
        const bestPerf = scannerActiveReport?.best_performance ?? scannerActiveReport?.best ?? null;
        const bestEff = scannerActiveReport?.best_efficiency ?? null;
        renderScannerSweepChart('detail', scannerActiveReport?.steps, bestPerf, bestEff);
      });
    }
  }
}
