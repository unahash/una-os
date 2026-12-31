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
    const bundle = {
      exported_at: new Date().toISOString(),
      snapshot: debugSnapshot,
      inventory: debugInventory
    };
    const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `una-debug-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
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
  }

  window.loadDebugPage = loadDebugPage;
  window.getDebugAlerts = () => debugAlerts;
  window.bindDebug = bindDebug;
})();
