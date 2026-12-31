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
  try {
    return new Intl.DateTimeFormat(uiLocale, {
      dateStyle: 'medium',
      timeStyle: 'short'
    }).format(new Date(unixSeconds * 1000));
  } catch {
    return new Date(unixSeconds * 1000).toISOString();
  }
}

async function scannerRequest(path, body, rawBody = false) {
  const options = {
    cache: 'no-store',
    credentials: 'same-origin',
    signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined,
    headers: { Accept: 'application/json' }
  };
  if (body !== undefined) {
    options.method = 'POST';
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

function renderScannerStepsTable(tbodyId, steps, bestPerf, bestEff = null) {
  const tbody = $(tbodyId);
  if (!tbody) return;
  tbody.replaceChildren();
  if (!Array.isArray(steps) || !steps.length) {
    tableMessage(tbody, 9, t('scannerNoSteps'));
    return;
  }
  for (const step of steps) {
    const tr = element('tr');
    const isPerf = isBestStep(step, bestPerf);
    const isEco = isBestStep(step, bestEff);
    if (isPerf || isEco) {
      tr.className = isPerf && isEco
        ? 'scanner-best-row scanner-eco-row'
        : isPerf ? 'scanner-best-row' : 'scanner-eco-row';
    }

    const freqCell = element('td');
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
    const hwCell = element('td', 'num-cell', displayValue(step.hw_errors ?? 0));

    const statusCell = element('td');
    const statusKey = scannerStepStatusKeys.get(step.status);
    const statusTag = element('span', step.status === 'ok' ? 'tag' : 'tag danger',
      statusKey ? t(statusKey) : String(step.status ?? '—'));
    statusCell.append(statusTag);

    tr.append(freqCell, voltCell, hrCell, powerCell, effCell, tempCell, sharesCell, hwCell, statusCell);
    tbody.append(tr);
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

  renderScannerStepsTable('scanner-live-steps', scannerStatus.steps, bestPerf, bestEff);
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
    const btn = element('button', 'secondary-button', t('scannerReportInspect'));
    btn.type = 'button';
    btn.addEventListener('click', () => void openScannerReport(rep.id));
    actCell.append(btn);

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
  renderScannerStepsTable('scanner-report-detail-steps', rep.steps, bestPerf, bestEff);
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
    renderScannerReportDetail();
    $('scanner-report-detail-card')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (error) {
    text('scanner-detail-message', error?.message || t('errorUnavailable'));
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
  const rows = [
    ['index', 'freq_mhz', 'voltage_mv', 'duration_secs', 'avg_hashrate_ksol', 'peak_hashrate_ksol',
      'power_w', 'efficiency_j_per_ksol', 'sol_per_w',
      'max_temp_c', 'avg_temp_c', 'accepted_shares', 'rejected_shares', 'hw_errors', 'status', 'score']
  ];
  for (const s of scannerActiveReport.steps ?? []) {
    const eff = s.efficiency_j_per_ksol;
    const solPerW = s.sol_per_w ?? (eff && Number(eff) > 0 ? Number((1000 / Number(eff)).toFixed(3)) : '');
    rows.push([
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
      s.hw_errors ?? 0,
      s.status ?? '',
      s.score ?? ''
    ]);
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
    renderScannerReportDetail();
  });
}
