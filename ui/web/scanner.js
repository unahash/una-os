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
    fan_percent: fanPercent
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

  if (prog.live_power_w != null && Number.isFinite(Number(prog.live_power_w))) {
    const pParts = [`${displayValue(Math.round(Number(prog.live_power_w)))} ${t('unitW')}`];
    if (prog.live_efficiency_j_per_ksol != null && Number.isFinite(Number(prog.live_efficiency_j_per_ksol)) && Number(prog.live_efficiency_j_per_ksol) > 0) {
      pParts.push(`${displayValue(Number(Number(prog.live_efficiency_j_per_ksol).toFixed(1)))} ${t('unitJPerKsol')}`);
    }
    text('scanner-live-kpi-power', pParts.join(' · '));
  } else {
    text('scanner-live-kpi-power', '—');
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

function renderScannerStepsTable(tbodyId, steps, bestPerf, bestEff = null, expandedSet = null) {
  const tbody = $(tbodyId);
  if (!tbody) return;
  tbody.replaceChildren();
  if (!Array.isArray(steps) || !steps.length) {
    tableMessage(tbody, 10, t('scannerNoSteps'));
    return;
  }
  for (let idx = 0; idx < steps.length; idx++) {
    const step = steps[idx];
    const tr = element('tr');
    const isPerf = isBestStep(step, bestPerf);
    const isEco = isBestStep(step, bestEff);
    if (isPerf || isEco) {
      tr.className = isPerf && isEco
        ? 'scanner-best-row scanner-eco-row'
        : isPerf ? 'scanner-best-row' : 'scanner-eco-row';
    }

    const hasBoards = Array.isArray(step.boards) && step.boards.length > 0;
    const key = scannerStepKey(step, idx);
    const isExpanded = hasBoards && expandedSet ? expandedSet.has(key) : false;

    const freqCell = element('td');
    if (hasBoards && expandedSet) {
      const toggleBtn = element('button', 'scanner-expand-btn', isExpanded ? '▾' : '▸');
      toggleBtn.type = 'button';
      toggleBtn.setAttribute('aria-expanded', isExpanded ? 'true' : 'false');
      toggleBtn.setAttribute('aria-label', t('scannerExpandStepBoards'));
      toggleBtn.addEventListener('click', () => {
        if (expandedSet.has(key)) expandedSet.delete(key);
        else expandedSet.add(key);
        renderScannerStepsTable(tbodyId, steps, bestPerf, bestEff, expandedSet);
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

    tr.append(freqCell, voltCell, hrCell, powerCell, effCell, tempCell, sharesCell, solCell, hwCell, statusCell);
    tbody.append(tr);

    if (isExpanded) {
      const detailTr = element('tr', 'scanner-step-detail-row');
      const detailTd = element('td');
      detailTd.colSpan = 10;
      const grid = element('div', 'scanner-step-boards-grid');
      renderBoardBreakdownCards(step.boards, grid);
      detailTd.append(grid);
      detailTr.append(detailTd);
      tbody.append(detailTr);
    }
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
  renderScannerStepsTable('scanner-live-steps', scannerStatus.steps, bestPerf, bestEff, scannerLiveExpanded);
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
  renderScannerStepsTable('scanner-report-detail-steps', rep.steps, bestPerf, bestEff, scannerDetailExpanded);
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
    renderScannerReportDetail();
  });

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
