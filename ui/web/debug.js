// Hardware -> Debug diagnostics dashboard (/overview/debug).
(() => {
  const snapshotPath = '/api/v1/debug/snapshot';
  const inventoryPath = '/api/v1/debug/inventory';
  const solutionsPath = '/api/v1/catalog/solutions';

  let debugSnapshot = null;
  let debugInventory = null;
  let debugAuthRequired = false;
  let debugDisabled = false;
  let debugLoading = false;
  let debugEnabling = false;
  let debugAlerts = [];
  let debugReportVisible = false;

  const SENSITIVE_KEY_RE = /(password|passwd|secret|token|authorization|cookie|private_key|api_key)/i;
  const LATENCY_STAGES = [
    { key: 'control_step', aliases: ['control_step', 'control_loop', 'control', 'tick'], labelKey: 'debugStageControlStep' },
    { key: 'pool_recv', aliases: ['pool_recv', 'pool_wait', 'stratum_wait', 'pool_messages', 'stratum_recv'], labelKey: 'debugStagePoolWait' },
    { key: 'driver_send_job', aliases: ['driver_send_job', 'send_job', 'job_dispatch', 'driver_job', 'dispatch_job'], labelKey: 'debugStageDriverSendJob' },
    { key: 'driver_read_results', aliases: ['driver_read_results', 'read_results', 'driver_read', 'uart_read', 'poll_results'], labelKey: 'debugStageDriverReadResults' },
    { key: 'verify_equihash', aliases: ['verify_equihash', 'equihash_verify', 'verify_solution', 'verify', 'verifier'], labelKey: 'debugStageVerifyEquihash' },
    { key: 'share_submit', aliases: ['share_submit', 'submit_share', 'pool_submit', 'stratum_submit'], labelKey: 'debugStageShareSubmit' },
    { key: 'pool_ack', aliases: ['pool_ack', 'share_ack', 'pool_confirm', 'stratum_ack', 'pool_response'], labelKey: 'debugStagePoolAck' }
  ];

  function timeoutSignal(ms) {
    return typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(ms) : undefined;
  }

  async function fetchDebugEndpoint(path) {
    const response = await fetch(path, {
      cache: 'no-store',
      credentials: 'same-origin',
      signal: timeoutSignal(10000),
      headers: { Accept: 'application/json' }
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      throw Object.assign(new Error(), {
        status: response.status,
        code: typeof data?.error === 'string' ? data.error : data?.error?.code,
        data
      });
    }
    return data;
  }

  function formatNumber(val) {
    if (val === null || val === undefined || Number.isNaN(Number(val))) return '—';
    return displayValue(val);
  }

  function formatLatencyMs(val) {
    if (val === null || val === undefined) return '—';
    const num = Number(val);
    if (!Number.isFinite(num) || num < 0) return '—';
    if (num >= 100) return displayValue(Math.round(num));
    if (num >= 10) return displayValue(Number(num.toFixed(1)));
    return displayValue(Number(num.toFixed(2)));
  }

  function pickMs(obj, msKeys, usKeys) {
    if (!obj || typeof obj !== 'object') return null;
    for (const k of msKeys) {
      if (obj[k] !== null && obj[k] !== undefined && Number.isFinite(Number(obj[k]))) return Number(obj[k]);
    }
    for (const k of usKeys) {
      if (obj[k] !== null && obj[k] !== undefined && Number.isFinite(Number(obj[k]))) return Number(obj[k]) / 1000;
    }
    return null;
  }

  function resolveLatencyMap(snap) {
    const raw = snap?.latencies || snap?.call_latencies || snap?.timings || snap?.diagnostics?.latencies;
    const map = new Map();
    if (Array.isArray(raw)) {
      for (const item of raw) {
        const key = String(item?.stage || item?.name || item?.id || '').trim().toLowerCase();
        if (key) map.set(key, item);
      }
    } else if (raw && typeof raw === 'object') {
      for (const [k, v] of Object.entries(raw)) {
        if (v && typeof v === 'object') map.set(String(k).trim().toLowerCase(), v);
      }
    }
    return map;
  }

  function renderLatencies(snap) {
    const tbody = $('debug-latencies-body');
    if (!tbody) return;
    tbody.replaceChildren();
    const map = resolveLatencyMap(snap);
    const consumed = new Set();

    const appendRow = (label, entry) => {
      const calls = Number(entry?.calls ?? entry?.count ?? entry?.samples ?? 0);
      const hasCalls = Number.isFinite(calls) && calls > 0;
      const avg = hasCalls ? pickMs(entry, ['avg_ms', 'mean_ms', 'avg', 'mean'], ['avg_us', 'mean_us']) : null;
      const p50 = hasCalls ? pickMs(entry, ['p50_ms', 'p50', 'p50_le_ms'], ['p50_us']) : null;
      const p95 = hasCalls ? pickMs(entry, ['p95_ms', 'p95', 'p95_le_ms'], ['p95_us']) : null;
      const p99 = hasCalls ? pickMs(entry, ['p99_ms', 'p99', 'p99_le_ms'], ['p99_us']) : null;
      const max = hasCalls ? pickMs(entry, ['max_ms', 'max'], ['max_us']) : null;

      const tr = element('tr');
      tr.append(
        element('td', 'debug-stage-cell', label),
        element('td', 'num-cell', formatNumber(Number.isFinite(calls) ? calls : 0)),
        element('td', 'num-cell', formatLatencyMs(avg)),
        element('td', 'num-cell', formatLatencyMs(p50)),
        element('td', 'num-cell', formatLatencyMs(p95)),
        element('td', 'num-cell', formatLatencyMs(p99)),
        element('td', 'num-cell', formatLatencyMs(max))
      );
      tbody.append(tr);
    };

    for (const stage of LATENCY_STAGES) {
      let found = null;
      for (const alias of stage.aliases) {
        if (map.has(alias)) {
          found = map.get(alias);
          consumed.add(alias);
          break;
        }
      }
      appendRow(t(stage.labelKey), found);
    }

    for (const [key, entry] of map.entries()) {
      if (consumed.has(key)) continue;
      appendRow(entry.label || key, entry);
    }
  }

  function renderRunDiagnostics(snap) {
    const list = $('debug-run-diagnostics-list');
    if (!list) return;
    list.replaceChildren();

    const diag = snap?.diagnostics || {};
    const boards = Array.isArray(snap?.boards) ? snap.boards : [];
    const poolFallback = typeof getLastPoolStats === 'function' ? getLastPoolStats() : null;

    // 1. Pool
    const pool = snap?.pool || diag.pool || {};
    const accepted = Number(pool.accepted ?? pool.accepted_shares ?? poolFallback?.accepted ?? 0);
    const rejected = Number(pool.rejected ?? pool.rejected_shares ?? poolFallback?.rejected ?? 0);
    const rejectReason = typeof (pool.last_reject_reason ?? pool.reject_reason) === 'string'
      ? String(pool.last_reject_reason ?? pool.reject_reason).trim() : '';
    const poolDetail = rejectReason
      ? t('debugDiagPoolDetailReason', {
        accepted: formatNumber(accepted),
        rejected: formatNumber(rejected),
        reason: rejectReason
      })
      : t('debugDiagPoolDetail', {
        accepted: formatNumber(accepted),
        rejected: formatNumber(rejected)
      });

    // 2. Equihash verification
    let chipInvalidTotal = 0;
    for (const b of boards) {
      for (const c of (Array.isArray(b.chips) ? b.chips : [])) {
        chipInvalidTotal += Number(c.invalid_total ?? c.hw_errors ?? 0) || 0;
      }
    }
    const eq = snap?.equihash || diag.equihash || {};
    const invalidProofs = Number(eq.invalid_proofs ?? eq.invalid_total ?? snap?.invalid_proofs ?? chipInvalidTotal) || 0;

    // 3. UART transport
    let boardFrameFaults = 0;
    let boardRxOverflows = 0;
    let boardExpired = 0;
    for (const b of boards) {
      boardFrameFaults += Number(b?.uart_rx?.frame_faults ?? 0) || 0;
      boardRxOverflows += Number(b?.uart_rx?.full_fifo_samples ?? b?.uart_rx?.rx_overflows ?? 0) || 0;
      boardExpired += Number(b?.solution_assembly?.expired_groups ?? 0) || 0;
    }
    const uart = snap?.uart || diag.uart || {};
    const badCrc = Number(uart.bad_crc ?? uart.crc_errors ?? uart.frame_faults ?? boardFrameFaults) || 0;
    const rxOverflows = Number(uart.rx_overflows ?? uart.fifo_overflows ?? uart.full_fifo_samples ?? boardRxOverflows) || 0;
    const uartTotal = badCrc + rxOverflows;

    // 4. Sensor polling
    const sensors = snap?.sensors || diag.sensors || snap?.temp_sensors || {};
    const sRetries = Number(sensors.retries ?? 0) || 0;
    const sBusy = Number(sensors.busy ?? 0) || 0;
    const sTimeouts = Number(sensors.timeouts ?? 0) || 0;
    const sLate = Number(sensors.late ?? sensors.late_responses ?? 0) || 0;
    const sensorsTotal = sRetries + sBusy + sTimeouts + sLate;

    // 5. Stale solutions
    const staleCount = Number(
      snap?.stale_solutions ?? diag.stale_solutions ?? pool.stale ?? pool.stale_shares ?? boardExpired
    ) || 0;

    // 6. Thermal control
    const thermal = snap?.thermal || diag.thermal || {};
    const chipLimit = thermal.chip_limit_c ?? thermal.max_chip_temp_c ?? snap?.chip_temp_limit_c ?? 85;
    const pcbLimit = thermal.pcb_limit_c ?? thermal.max_pcb_temp_c ?? snap?.pcb_temp_limit_c ?? 75;
    const thermalTrips = Number(thermal.trips ?? thermal.thermal_trips ?? snap?.thermal_trips ?? 0) || 0;

    const rows = [
      {
        title: t('debugDiagPoolTitle'),
        detail: poolDetail,
        count: rejected,
        tone: rejected > 0 ? 'warn' : 'good'
      },
      {
        title: t('debugDiagEquihashTitle'),
        detail: t('debugDiagEquihashDetail', { invalid: formatNumber(invalidProofs) }),
        count: invalidProofs,
        tone: invalidProofs > 0 ? 'warn' : 'good'
      },
      {
        title: t('debugDiagUartTitle'),
        detail: t('debugDiagUartDetail', { crc: formatNumber(badCrc), overflow: formatNumber(rxOverflows) }),
        count: uartTotal,
        tone: uartTotal > 0 ? 'warn' : 'good'
      },
      {
        title: t('debugDiagSensorsTitle'),
        detail: t('debugDiagSensorsDetail', {
          retries: formatNumber(sRetries),
          busy: formatNumber(sBusy),
          timeouts: formatNumber(sTimeouts),
          late: formatNumber(sLate)
        }),
        count: sensorsTotal,
        tone: sensorsTotal > 0 ? 'warn' : 'good'
      },
      {
        title: t('debugDiagStaleTitle'),
        detail: t('debugDiagStaleDetail', { count: formatNumber(staleCount) }),
        count: staleCount,
        tone: staleCount > 0 ? 'warn' : 'good'
      },
      {
        title: t('debugDiagThermalTitle'),
        detail: t('debugDiagThermalDetail', {
          chipLimit: formatNumber(chipLimit),
          pcbLimit: formatNumber(pcbLimit),
          trips: formatNumber(thermalTrips)
        }),
        count: thermalTrips,
        tone: thermalTrips > 0 ? 'danger' : 'good'
      }
    ];

    for (const item of rows) {
      const li = element('li', 'debug-diag-row');
      const dot = element('span', `debug-diag-dot is-${item.tone}`);
      dot.setAttribute('aria-hidden', 'true');
      const copy = element('div', 'debug-diag-copy');
      copy.append(
        element('strong', '', item.title),
        element('span', 'muted', item.detail)
      );
      const val = element('span', `debug-diag-counter tabular-nums${item.count > 0 ? ` is-${item.tone}` : ''}`, formatNumber(item.count));
      li.append(dot, copy, val);
      list.append(li);
    }
  }

  function redactSensitive(value) {
    if (Array.isArray(value)) return value.map(redactSensitive);
    if (value && typeof value === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(value)) {
        out[k] = SENSITIVE_KEY_RE.test(k) ? '[REDACTED]' : redactSensitive(v);
      }
      return out;
    }
    return value;
  }

  function buildSanitizedReportJson() {
    const bundle = {
      exported_at: new Date().toISOString(),
      snapshot: redactSensitive(debugSnapshot),
      inventory: redactSensitive(debugInventory)
    };
    return JSON.stringify(bundle, null, 2);
  }

  function renderReportPreview() {
    const wrap = $('debug-report-preview-wrap');
    const pre = $('debug-report-pre');
    const btn = $('debug-view-report-btn');
    if (wrap) wrap.hidden = !debugReportVisible;
    if (btn) btn.textContent = t(debugReportVisible ? 'debugHideReportBtn' : 'debugViewReportBtn');
    if (debugReportVisible && pre && debugSnapshot) {
      pre.textContent = buildSanitizedReportJson();
    }
  }

  function renderRuntimeSummary(snap) {
    text('debug-ticket-bits', snap.active_ticket_bits != null ? `${snap.active_ticket_bits} bit` : '—');
    const mode = snap.cooling_mode;
    text('debug-cooling-mode', mode === 'external_air_no_tach'
      ? t('coolingModeExternalShort') : mode === 'standard' ? t('coolingModeStandardShort') : (mode || '—'));
    text('debug-voltage-avail', snap.voltage_available === true
      ? t('debugYes') : snap.voltage_available === false ? t('debugFixedVoltage') : '—');
    const v = snap.verifier || {};
    text('debug-verifier-queued', formatNumber(v.queued ?? 0));
    text('debug-verifier-completed', formatNumber(v.completed ?? 0));
    text('debug-verifier-fallback', formatNumber(v.inline_fallback ?? 0));

    const errBanner = $('debug-last-error');
    if (errBanner) {
      const err = typeof snap.last_error === 'string' ? snap.last_error.trim() : '';
      errBanner.hidden = !err;
      if (err) text('debug-last-error-text', err);
    }
    debugAlerts = [];
    if (typeof snap.last_error === 'string' && snap.last_error.trim()) {
      debugAlerts.push({
        id: 'debug-last-error',
        severity: 'danger',
        title: t('overviewErrorTitle'),
        message: snap.last_error.trim(),
        href: '/overview/debug',
        goto: 'debug'
      });
    }
    if (Array.isArray(snap.alerts)) {
      for (const a of snap.alerts) {
        const msg = typeof a === 'string' ? a : (a?.message || a?.detail || '');
        if (msg) {
          debugAlerts.push({
            id: a?.id || msg,
            severity: a?.severity === 'error' || a?.severity === 'critical' ? 'danger' : 'warning',
            title: a?.title || t('debugTitle'),
            message: msg,
            href: '/overview/debug',
            goto: 'debug'
          });
        }
      }
    }
    if (typeof renderHeaderAlerts === 'function') renderHeaderAlerts();
  }

  function renderChipTable(snap) {
    const tbody = $('debug-chips-body');
    if (!tbody) return;
    tbody.replaceChildren();
    const boards = Array.isArray(snap.boards) ? snap.boards : [];
    let count = 0;
    for (const board of boards) {
      const boardLabel = board.board != null ? `#${Number(board.board) + 1}` : (board.label || '—');
      const chips = Array.isArray(board.chips) ? board.chips : [];
      for (const chip of chips) {
        count++;
        const row = element('tr');
        const bCell = element('td', 'tabular-nums', boardLabel);
        const cCell = element('td', 'tabular-nums', chip.chip_addr != null ? String(chip.chip_addr) : (chip.label || '—'));
        const freqCell = element('td', 'num-cell', chip.frequency_mhz != null ? `${displayValue(chip.frequency_mhz)}` : '—');
        const tempCell = element('td', 'num-cell', chip.temperature_c != null ? `${displayValue(Number(chip.temperature_c).toFixed(1))} °C` : '—');
        const validTotal = element('td', 'num-cell', formatNumber(chip.valid_total ?? chip.valid_solutions ?? 0));
        const validHour = element('td', 'num-cell', formatNumber(chip.valid_hour ?? 0));
        const target = element('td', 'num-cell', formatNumber(chip.meets_target ?? 0));

        const invTotal = Number(chip.invalid_total ?? chip.hw_errors ?? 0);
        const hwCell = element('td', invTotal > 0 ? 'num-cell hw-err-cell' : 'num-cell', formatNumber(invTotal));
        const dupCell = element('td', 'num-cell', formatNumber(chip.invalid_duplicate_indices ?? 0));
        const colCell = element('td', 'num-cell', formatNumber(chip.invalid_collision ?? 0));
        const nzrCell = element('td', 'num-cell', formatNumber(chip.invalid_nonzero_root ?? 0));
        const ordCell = element('td', 'num-cell', formatNumber(chip.invalid_ordering ?? 0));

        row.append(bCell, cCell, freqCell, tempCell, validTotal, validHour, target, hwCell, dupCell, colCell, nzrCell, ordCell);
        tbody.append(row);
      }
    }
    if (!count) tableMessage(tbody, 12, t('debugNoChips'));
  }

  function renderBoardDiagnostics(snap) {
    const container = $('debug-boards-diagnostics');
    if (!container) return;
    container.replaceChildren();
    const boards = Array.isArray(snap.boards) ? snap.boards : [];
    if (!boards.length) {
      container.append(element('p', 'muted', t('debugNoBoards')));
      return;
    }

    for (const board of boards) {
      const card = element('article', 'panel settings-card debug-board-card');
      const head = element('div', 'panel-heading');
      const title = element('h3', '', `${t('board')} #${Number(board.board ?? 0) + 1}`);
      const statusTag = element('span', `tag ${board.active ? 'tag-good' : ''}`.trim(),
        t(board.active ? 'debugBoardActive' : 'debugBoardInactive'));
      head.append(title, statusTag);

      const body = element('div', 'settings-body debug-board-grid');

      const rx = board.uart_rx || {};
      const rxBox = element('div', 'debug-subbox');
      rxBox.append(element('h4', '', t('debugUartRxTitle')));
      const rxList = element('dl', 'settings-pairs debug-kv');
      for (const [label, val] of [
        ['polls', rx.polls],
        ['received_bytes', rx.received_bytes],
        ['max_available_bytes', rx.max_available_bytes],
        ['full_fifo_samples', rx.full_fifo_samples],
        ['near_full_samples', rx.near_full_samples],
        ['frame_faults', rx.frame_faults],
        ['max_poll_gap_us', rx.max_poll_gap_us]
      ]) {
        const div = element('div');
        div.append(element('dt', '', label), element('dd', 'tabular-nums', formatNumber(val ?? 0)));
        rxList.append(div);
      }
      rxBox.append(rxList);

      const asm = board.solution_assembly || {};
      const asmBox = element('div', 'debug-subbox');
      asmBox.append(element('h4', '', t('debugAssemblyTitle')));
      const asmList = element('dl', 'settings-pairs debug-kv');
      for (const [label, val] of [
        ['received_fragments', asm.received_fragments],
        ['complete_groups', asm.complete_groups],
        ['expired_groups', asm.expired_groups],
        ['conflicted_groups', asm.conflicted_groups],
        ['pending_groups', asm.pending_groups]
      ]) {
        const div = element('div');
        div.append(element('dt', '', label), element('dd', 'tabular-nums', formatNumber(val ?? 0)));
        asmList.append(div);
      }
      asmBox.append(asmList);

      body.append(rxBox, asmBox);
      card.append(head, body);
      container.append(card);
    }
  }

  function flattenInventory(obj, prefix = '') {
    const pairs = [];
    if (!obj || typeof obj !== 'object') return pairs;
    for (const [key, value] of Object.entries(obj)) {
      const fullKey = prefix ? `${prefix}.${key}` : key;
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        pairs.push(...flattenInventory(value, fullKey));
      } else if (Array.isArray(value)) {
        pairs.push([fullKey, value.map(v => typeof v === 'object' ? JSON.stringify(v) : String(v)).join(', ') || '—']);
      } else {
        pairs.push([fullKey, value === null || value === undefined ? '—' : String(value)]);
      }
    }
    return pairs;
  }

  function renderInventory(inv) {
    const list = $('debug-inventory-list');
    if (!list) return;
    list.replaceChildren();
    const pairs = flattenInventory(inv);
    if (!pairs.length) {
      const row = element('div');
      row.append(element('dt', '', t('debugInventoryTitle')), element('dd', 'muted', t('noReadings')));
      list.append(row);
      return;
    }
    for (const [k, v] of pairs) {
      const row = element('div');
      row.append(element('dt', '', k), element('dd', 'tabular-nums', v));
      list.append(row);
    }
  }

  function renderDebugPage() {
    const authCard = $('debug-auth-card');
    const disabledCard = $('debug-disabled-card');
    const workspace = $('debug-workspace');
    if (!workspace) return;

    if (authCard) authCard.hidden = !debugAuthRequired;
    if (disabledCard) disabledCard.hidden = !debugDisabled;
    const enableBtn = $('debug-enable-btn');
    if (enableBtn) enableBtn.disabled = debugEnabling;
    workspace.hidden = debugAuthRequired || debugDisabled || debugSnapshot === null;

    if (!debugSnapshot) return;
    renderLatencies(debugSnapshot);
    renderRunDiagnostics(debugSnapshot);
    renderReportPreview();
    renderRuntimeSummary(debugSnapshot);
    renderChipTable(debugSnapshot);
    renderBoardDiagnostics(debugSnapshot);
    renderInventory(debugInventory);
  }

  async function loadDebugPage(authenticate = false) {
    if (debugLoading) return;
    debugLoading = true;
    try {
      const suffix = authenticate ? '?authenticate=1' : '';
      const snap = await fetchDebugEndpoint(snapshotPath + suffix);
      let inv = null;
      try {
        inv = await fetchDebugEndpoint(inventoryPath);
      } catch {
        inv = null;
      }
      debugAuthRequired = false;
      debugDisabled = false;
      debugSnapshot = snap;
      debugInventory = inv;
      if (typeof installedViews !== 'undefined') installedViews.debug = true;
      text('debug-auth-message', '');
      text('debug-enable-message', '');
    } catch (error) {
      if (error.status === 401) {
        debugAuthRequired = true;
        debugDisabled = false;
        debugSnapshot = null;
        if (authenticate) text('debug-auth-message', t('updateSignInFailed'));
      } else if (error.status === 503 && error.code === 'module_unavailable') {
        debugAuthRequired = false;
        debugDisabled = true;
        debugSnapshot = null;
      } else {
        debugAuthRequired = false;
        debugDisabled = false;
      }
    } finally {
      debugLoading = false;
      renderDebugPage();
    }
  }

  async function enableDebugModule() {
    if (debugEnabling) return;
    debugEnabling = true;
    renderDebugPage();
    text('debug-enable-message', '');
    try {
      const response = await fetch(solutionsPath, {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        signal: timeoutSignal(10000),
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'debug-diagnostics', enabled: true })
      });
      if (!response.ok) {
        text('debug-enable-message', response.status === 401 || response.status === 403
          ? t('updateSignInFailed') : t('errorUnavailable'));
        return;
      }
      if (typeof loadAuthStatus === 'function') void loadAuthStatus(false);
      await loadDebugPage(false);
    } catch {
      text('debug-enable-message', t('errorUnavailable'));
    } finally {
      debugEnabling = false;
      renderDebugPage();
    }
  }

  function exportDebugJson() {
    if (!debugSnapshot || typeof Blob === 'undefined' || typeof URL === 'undefined' || !URL.createObjectURL) return;
    const blob = new Blob([buildSanitizedReportJson()], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `una-debug-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function copyDebugReportJson() {
    if (!debugSnapshot) return;
    const payload = buildSanitizedReportJson();
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(payload);
      } else {
        const ta = document.createElement('textarea');
        ta.value = payload;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      }
      if ($('debug-report-status')) text('debug-report-status', t('debugReportCopied'));
    } catch {
      if ($('debug-report-status')) text('debug-report-status', t('debugReportCopyFailed'));
    }
  }

  function bindDebug() {
    const signIn = $('debug-sign-in-btn');
    if (signIn) signIn.addEventListener('click', () => void triggerSignIn('debug-auth-message'));
    const enableBtn = $('debug-enable-btn');
    if (enableBtn) enableBtn.addEventListener('click', () => void enableDebugModule());
    const refreshBtn = $('debug-refresh-btn');
    if (refreshBtn) refreshBtn.addEventListener('click', () => void loadDebugPage(false));
    const exportBtn = $('debug-export-json');
    if (exportBtn) exportBtn.addEventListener('click', exportDebugJson);
    const viewBtn = $('debug-view-report-btn');
    if (viewBtn) {
      viewBtn.addEventListener('click', () => {
        debugReportVisible = !debugReportVisible;
        renderReportPreview();
      });
    }
    const copyBtn = $('debug-copy-report-btn');
    if (copyBtn) copyBtn.addEventListener('click', () => void copyDebugReportJson());
    const downloadBtn = $('debug-download-report-btn');
    if (downloadBtn) downloadBtn.addEventListener('click', exportDebugJson);
  }

  window.loadDebugPage = loadDebugPage;
  window.getDebugAlerts = () => debugAlerts;
  window.bindDebug = bindDebug;
})();
