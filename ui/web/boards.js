const boardOverviewLink = $('overview-boards-link');
const boardFilter = $('board-table-filter');
const chipTable = $('chip-table');
const boardPageSize = 64;
let boardModel = null;
let boardTopologyKey;
let boardPage = 0;
let overviewCounts = {};
let topologyCounts = {};
let hashboardsUnavailable = false;
let boardViewMode = 'schematic';
let inspectedChipKey = null;
let latestChipAnomalies = [];

const numericChipFields = new Set([
  'frequency_mhz', 'valid_solutions', 'valid_hour', 'hw_errors', 'temperature', 'hashrate'
]);

function isNumericChipField(field) {
  return numericChipFields.has(field?.id) || Boolean(field?.unit);
}

function boardEmptyMessage() {
  return t(boardModel?.adapter?.name ? 'noBoardData' : 'connectBoards');
}

function formatBoardHashrate(val, unit) {
  if (!Number.isFinite(Number(val))) return { text: displayValue(val), unit: unit || '' };
  const num = Number(val);
  const u = typeof unit === 'string' ? unit.trim() : '';
  if (/^sol\/s$/i.test(u) && num >= 1000) {
    return { text: displayValue(Number((num / 1000).toFixed(1))), unit: 'kSol/s' };
  }
  return { text: displayValue(num), unit: u };
}

function computePeerMedian(values) {
  const nums = values.filter(v => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (!nums.length) return 0;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

function analyzeChips(boards) {
  const allValidHour = [];
  const allValidTotal = [];
  for (const board of boards) {
    for (const chip of board.chips || []) {
      const vh = Number(chip.values?.valid_hour);
      const vt = Number(chip.values?.valid_solutions ?? chip.values?.valid_total);
      if (Number.isFinite(vh) && vh > 0) allValidHour.push(vh);
      if (Number.isFinite(vt) && vt > 0) allValidTotal.push(vt);
    }
  }
  const medianHour = computePeerMedian(allValidHour);
  const medianTotal = computePeerMedian(allValidTotal);

  const byKey = new Map();
  const anomalies = [];

  for (const board of boards) {
    const boardTemp = Number(board.values?.temperature);
    for (const chip of board.chips || []) {
      const key = `${board.id}:${chip.id}`;
      const freq = Number(chip.values?.frequency_mhz);
      const temp = chip.values?.temperature != null ? Number(chip.values.temperature)
        : (Number.isFinite(boardTemp) ? boardTemp : null);
      const validTotal = Number(chip.values?.valid_solutions ?? chip.values?.valid_total);
      const validHour = Number(chip.values?.valid_hour);
      const hwErrors = Number(chip.values?.hw_errors ?? 0);
      const responding = chip.values?.responding;

      let status = chip.status || 'ok';
      let reason = chip.warning || '';

      if (responding === false || (Number.isFinite(freq) && freq === 0 && !Number.isFinite(validTotal))) {
        status = 'offline';
        reason = reason || t('chipStatusNoData');
      } else if (status === 'ok') {
        if (Number.isFinite(temp) && temp >= 80) {
          status = 'warning';
          reason = t('chipWarnTempHigh');
        } else if (Number.isFinite(hwErrors) && hwErrors >= 10) {
          status = 'warning';
          reason = t('chipWarnHwErrors');
        } else if (medianHour >= 10 && Number.isFinite(validHour) && validHour < medianHour * 0.7) {
          status = 'warning';
          reason = t('chipWarnOutputLow');
        } else if (medianHour < 10 && medianTotal >= 10 && Number.isFinite(validTotal) && validTotal < medianTotal * 0.7) {
          status = 'warning';
          reason = t('chipWarnOutputLow');
        } else if (Number.isFinite(hwErrors) && hwErrors > 0) {
          status = 'warning';
          reason = t('chipWarnHwErrors');
        }
      }

      const info = { key, board, chip, status, reason, freq, temp, validTotal, validHour, hwErrors };
      byKey.set(key, info);
      if (status === 'warning') {
        anomalies.push({
          id: `chip-${key}`,
          severity: 'warning',
          title: `${board.label} / ${chip.label}`,
          message: reason || t('chipStatusAttention'),
          href: '/overview/hashboards',
          goto: 'boards'
        });
      }
    }
  }

  latestChipAnomalies = anomalies;
  return byKey;
}

function getChipAnomalyAlerts() {
  return latestChipAnomalies;
}

function renderOverviewBoards() {
  const boards = overviewCounts.boards ?? topologyCounts.boards;
  const chips = overviewCounts.chips ?? topologyCounts.chips;
  text('overview-board-count', displayValue(boards));
  text('overview-chip-count', chips === undefined ? '' : t('chipCount', { count: displayValue(chips) }));

  const hasBoards = topologyCounts.boards !== undefined;
  const hasAggregates = overviewCounts.boards !== undefined || overviewCounts.chips !== undefined;
  const topology = hasBoards ? topologyCounts : overviewCounts;
  const showTopology = topology.boards !== undefined && topology.chips !== undefined;
  text('board-topology', showTopology ? t('boardTopology', {
    boards: displayValue(topology.boards),
    chips: displayValue(topology.chips)
  }) : '');
  $('board-topology').hidden = !showTopology;

  const note = $('board-connect-note');
  note.textContent = !hasBoards && hasAggregates ? t('aggregateBoardData') : boardEmptyMessage();
  note.hidden = hasBoards || (hashboardsUnavailable && !hasAggregates);
}

function renderSummaryBoardCounts(boards, chips) {
  overviewCounts = { boards, chips };
  renderOverviewBoards();
}

function renderBoardCards(cards, schema, boards) {
  if (!cards) return;
  cards.replaceChildren();
  for (const board of boards) {
    const card = element('article', 'board-card');
    card.dataset.board = board.id;
    const header = element('header');
    const title = element('div', 'board-name');
    title.append(icon('chip'), element('span', '', board.label));
    const badges = element('div', 'board-card-tags');
    const hwErr = Number(board.values?.hw_errors ?? 0);
    if (Number.isFinite(hwErr) && hwErr > 0) {
      badges.append(element('span', 'tag tag-warning tabular-nums', `HW ${displayValue(hwErr)}`));
    }
    badges.append(element('span', 'tag tabular-nums', t('chipCount', { count: displayValue(board.chips.length) })));
    header.append(title, badges);
    card.append(header);

    for (const field of schema.fields) {
      const row = element('div', 'board-quick-chip');
      const value = fieldValue(board.values, field.id);
      let shown = displayValue(value);
      let unit = value === null ? '' : (field.unit || '');
      if (field.id === 'hashrate' && value !== null) {
        const formatted = formatBoardHashrate(value, unit);
        shown = formatted.text;
        unit = formatted.unit;
      }
      const valNode = element('strong', field.id === 'hw_errors' && Number(value) > 0 ? 'tabular-nums hw-err-text' : 'tabular-nums', shown);
      row.append(element('span', '', field.label), valNode, element('span', 'board-quick-unit', unit));
      card.append(row);
    }
    cards.append(card);
  }
}

function renderChipInspector(info) {
  const strip = $('chip-inspector-strip');
  if (!strip) return;
  if (!info) {
    strip.hidden = true;
    return;
  }
  strip.hidden = false;
  text('chip-inspector-title', `${info.board.label} / ${info.chip.label}`);
  const statusEl = $('chip-inspector-status');
  if (statusEl) {
    statusEl.textContent = info.status === 'warning'
      ? t('chipStatusAttention') : info.status === 'offline' ? t('chipStatusNoData') : t('chipStatusRunning');
    statusEl.className = `tag ${info.status === 'warning' ? 'tag-warning' : info.status === 'ok' ? 'tag-good' : ''}`.trim();
  }
  text('chip-inspector-freq', Number.isFinite(info.freq) ? `${displayValue(info.freq)} MHz` : '—');
  text('chip-inspector-temp', Number.isFinite(info.temp) ? `${displayValue(Number(info.temp).toFixed(1))} °C` : '—');
  text('chip-inspector-valid', Number.isFinite(info.validTotal)
    ? `${displayValue(info.validTotal)}${Number.isFinite(info.validHour) ? ` (${displayValue(info.validHour)}/h)` : ''}`
    : '—');
  text('chip-inspector-hw', Number.isFinite(info.hwErrors) ? displayValue(info.hwErrors) : '—');
  const warnBox = $('chip-inspector-warning');
  if (warnBox) {
    warnBox.hidden = !info.reason || info.status === 'ok';
    if (info.reason) warnBox.textContent = info.reason;
  }
}

function renderBoardSchematic(boards, chipMap) {
  const grid = $('hashboard-schematic-grid');
  if (!grid) return;
  grid.replaceChildren();

  let selectedInfo = null;
  for (const board of boards) {
    const chips = board.chips || [];
    const boardInfos = chips.map(chip => chipMap.get(`${board.id}:${chip.id}`));
    const hasWarn = boardInfos.some(i => i?.status === 'warning');
    const allOffline = chips.length === 0 || boardInfos.every(i => i?.status === 'offline');
    const boardStatus = allOffline ? 'offline' : hasWarn ? 'warning' : 'ok';

    const card = element('article', `panel schematic-board-card status-${boardStatus}`);
    card.dataset.board = board.id;

    const head = element('div', 'schematic-board-head');
    const titleWrap = element('div', 'schematic-board-title');
    titleWrap.append(icon('chip'), element('strong', '', board.label));
    const statusBadge = element(
      'span',
      `tag ${boardStatus === 'ok' ? 'tag-good' : boardStatus === 'warning' ? 'tag-warning' : ''}`.trim(),
      t(boardStatus === 'ok' ? 'chipStatusRunning' : boardStatus === 'warning' ? 'chipStatusAttention' : 'chipStatusNoData')
    );
    head.append(titleWrap, statusBadge);

    const tempVal = board.values?.temperature;
    const rateVal = board.values?.hashrate;
    const rateFmt = rateVal != null ? formatBoardHashrate(rateVal, 'Sol/s') : null;
    const metaParts = [t('chipCount', { count: displayValue(chips.length) })];
    if (tempVal != null && Number.isFinite(Number(tempVal))) {
      metaParts.push(`${t('boardMaxTempPrefix')} ${displayValue(Number(tempVal).toFixed(1))} °C`);
    }
    if (rateFmt) {
      metaParts.push(`${rateFmt.text} ${rateFmt.unit}`);
    }
    const meta = element('div', 'schematic-board-meta tabular-nums', metaParts.join(' · '));

    const pills = element('div', 'schematic-chip-grid');
    chips.forEach((chip, idx) => {
      const info = chipMap.get(`${board.id}:${chip.id}`);
      const pillStatus = info?.status || 'ok';
      const labelNum = chip.label?.match(/\d+/)?.[0] || String(idx + 1);
      const pill = element('button', `chip-pill chip-pill-${pillStatus}`);
      pill.type = 'button';
      pill.dataset.chipKey = `${board.id}:${chip.id}`;
      if (inspectedChipKey === pill.dataset.chipKey) {
        pill.classList.add('is-selected');
        selectedInfo = info;
      }
      pill.append(element('i', 'chip-dot'), element('span', 'tabular-nums', labelNum));
      const inspect = () => {
        inspectedChipKey = info.key;
        for (const el of grid.querySelectorAll('.chip-pill.is-selected')) el.classList.remove('is-selected');
        pill.classList.add('is-selected');
        renderChipInspector(info);
      };
      pill.addEventListener('mouseenter', inspect);
      pill.addEventListener('focus', inspect);
      pill.addEventListener('click', inspect);
      pills.append(pill);
    });

    card.append(head, meta, pills);
    grid.append(card);
  }

  if (!selectedInfo && boards.length && boards[0].chips?.length) {
    const firstWarn = [...chipMap.values()].find(i => i.status === 'warning');
    selectedInfo = firstWarn || chipMap.get(`${boards[0].id}:${boards[0].chips[0].id}`);
  }
  renderChipInspector(selectedInfo);
}

function renderBoardFansAndCooling() {
  const panel = $('boards-fans-panel');
  const bars = $('boards-fan-bars');
  if (!panel || !bars) return;
  const cooling = typeof getCoolingSnapshot === 'function' ? getCoolingSnapshot() : null;
  const mode = cooling?.mode || cooling?.settings?.mode
    || (typeof authStatus !== 'undefined' ? authStatus?.cooling_mode : null);
  const fanPwm = cooling?.fan_pwm ?? (typeof deviceReadings !== 'undefined' ? deviceReadings.get('controller-fan-pwm')?.value : null);
  const channels = Array.isArray(cooling?.fans_rpm) && cooling.fans_rpm.length
    ? cooling.fans_rpm
    : (typeof deviceReadings !== 'undefined' && Number.isFinite(deviceReadings.get('controller-fan-speed')?.value)
      ? [deviceReadings.get('controller-fan-speed').value] : []);

  const hasInfo = Boolean(mode || channels.length || fanPwm != null);
  panel.hidden = !hasInfo;
  if (!hasInfo) return;

  text('boards-fans-pwm', fanPwm != null ? `${t('fanPwm')} · ${displayValue(fanPwm)}%` : t('controllerFans'));
  bars.replaceChildren();

  if (mode === 'external_air_no_tach') {
    const ext = element('div', 'fan-external-bar');
    ext.append(element('span', 'tag tag-good', t('coolingModeExternalShort')),
      element('span', '', t('boardsExternalCoolingBar')));
    bars.append(ext);
  } else if (channels.length) {
    const maxRpm = Math.max(6000, ...channels.map(v => Number(v) || 0));
    channels.forEach((rpm, idx) => {
      const val = Number(rpm) || 0;
      const pct = Math.max(0, Math.min(100, Math.round((val / maxRpm) * 100)));
      const row = element('div', 'fan-channel-row');
      const label = element('span', 'fan-channel-label', t('boardsFanChannelLabel', { index: String(idx + 1) }));
      const track = element('div', 'fan-bar-track');
      const fill = element('div', val > 0 ? 'fan-bar-fill' : 'fan-bar-fill is-zero');
      if (fill.style) fill.style.width = `${pct}%`;
      track.append(fill);
      const reading = element('strong', 'fan-channel-rpm tabular-nums', `${displayValue(val)} RPM`);
      row.append(label, track, reading);
      bars.append(row);
    });
  } else {
    bars.append(element('p', 'muted', t('fanSpeedNoData')));
  }

  const summary = $('boards-cooling-summary');
  if (summary) {
    const parts = [];
    if (mode) parts.push(`${t('coolingModeLabel')}: ${t(mode === 'external_air_no_tach' ? 'coolingModeExternalShort' : 'coolingModeStandardShort')}`);
    if (cooling?.settings?.min_fan_rpm) parts.push(`${t('coolingMinFanRpm')}: ${displayValue(cooling.settings.min_fan_rpm)}`);
    if (fanPwm != null) parts.push(`PWM: ${displayValue(fanPwm)}%`);
    summary.textContent = parts.join(' · ');
  }
}

function renderBoardTable(chipMap) {
  const selected = boardFilter.value;
  const boards = boardModel.boards.filter(board => !selected || board.id === selected);
  const chips = boards.flatMap(board => board.chips.map(chip => ({ board, chip })));
  const fields = boardModel.schema.chipFields;
  const resolvedMap = chipMap || analyzeChips(boardModel.boards);
  const last = Math.max(0, Math.ceil(chips.length / boardPageSize) - 1);
  boardPage = Math.min(boardPage, last);
  const start = boardPage * boardPageSize;
  const end = Math.min(start + boardPageSize, chips.length);
  chipTable.replaceChildren(...chips.slice(start, end).map(({ board, chip }) => {
    const info = resolvedMap.get(`${board.id}:${chip.id}`);
    const row = element('tr');
    row.dataset.chip = chip.id;
    const name = element('th', '', `${board.label} / ${chip.label}`);
    name.scope = 'row';
    row.append(name);

    const statusCell = element('td');
    const st = info?.status || 'ok';
    const badge = element(
      'span',
      `tag ${st === 'ok' ? 'tag-good' : st === 'warning' ? 'tag-warning' : ''}`.trim(),
      t(st === 'ok' ? 'chipStatusRunning' : st === 'warning' ? 'chipStatusAttention' : 'chipStatusNoData')
    );
    if (info?.reason) badge.title = info.reason;
    statusCell.append(badge);
    if (st === 'warning' && info?.reason) {
      statusCell.append(element('span', 'chip-table-warn', info.reason));
    }
    row.append(statusCell);

    for (const field of fields) {
      const value = fieldValue(chip.values, field.id);
      const display = displayValue(value);
      const numeric = isNumericChipField(field) || typeof value === 'number';
      const isHwWarn = field.id === 'hw_errors' && Number(value) > 0;
      const cls = [numeric ? 'num-cell' : '', isHwWarn ? 'hw-err-cell' : ''].filter(Boolean).join(' ');
      row.append(element('td', cls, value !== null && field.unit ? `${display} ${field.unit}` : display));
    }
    return row;
  }));
  if (!chips.length) tableMessage(chipTable, fields.length + 2, t('noChipData'));

  $('board-pagination').hidden = last === 0;
  $('board-page-previous').disabled = boardPage === 0;
  $('board-page-next').disabled = boardPage === last;
  const range = last ? t('boardRange', {
    start: displayValue(start + 1),
    end: displayValue(end),
    count: displayValue(chips.length)
  }) : '';
  if ($('board-page-range').textContent !== range) text('board-page-range', range);
}

function setBoardViewMode(mode) {
  boardViewMode = mode === 'table' ? 'table' : 'schematic';
  const schemPanel = $('boards-schematic-panel');
  const tablePanel = $('boards-table-panel');
  if (schemPanel) schemPanel.hidden = boardViewMode !== 'schematic';
  if (tablePanel) tablePanel.hidden = boardViewMode !== 'table';
  const schemBtn = $('boards-view-schematic');
  const tableBtn = $('boards-view-table');
  if (schemBtn) {
    schemBtn.classList.toggle('active', boardViewMode === 'schematic');
    schemBtn.setAttribute('aria-pressed', String(boardViewMode === 'schematic'));
  }
  if (tableBtn) {
    tableBtn.classList.toggle('active', boardViewMode === 'table');
    tableBtn.setAttribute('aria-pressed', String(boardViewMode === 'table'));
  }
}

function renderHashboards(data, unavailable = false) {
  boardModel = data;
  hashboardsUnavailable = unavailable;
  const boards = data.boards;
  const hasBoards = boards.length > 0;
  const count = displayValue(boards.length);
  const chips = boards.reduce((total, board) => total + board.chips.length, 0);
  const adapter = data.adapter?.name;
  topologyCounts = hasBoards ? { boards: boards.length, chips } : {};
  renderOverviewBoards();
  boardOverviewLink.hidden = !hasBoards;
  text('board-empty-note', boardEmptyMessage());
  $('board-empty-note').hidden = hasBoards || unavailable;
  $('board-details').hidden = !hasBoards;
  renderBoardCards($('board-cards'), data.schema, boards);
  renderBoardCards($('hashboard-cards'), data.schema, boards);

  if (!hasBoards) {
    boardTopologyKey = undefined;
    latestChipAnomalies = [];
    chipTable.replaceChildren();
    if (typeof renderHeaderAlerts === 'function') renderHeaderAlerts();
    return;
  }

  const chipMap = analyzeChips(boards);
  renderBoardSchematic(boards, chipMap);
  renderBoardFansAndCooling();
  setBoardViewMode(boardViewMode);
  if (typeof renderHeaderAlerts === 'function') renderHeaderAlerts();

  text('board-device-name', adapter);
  text('board-device-count', t('boardCount', { count }));
  const key = JSON.stringify([data.adapter.id, data.schema.chipFields, boards.map(board => [board.id, board.label])]);
  if (key !== boardTopologyKey) {
    boardTopologyKey = key;
    const selected = boardFilter.value;
    boardFilter.replaceChildren(new Option(t('allBoards'), ''), ...boards.map(board => new Option(board.label, board.id)));
    boardFilter.value = boards.some(board => board.id === selected) ? selected : '';
    boardPage = 0;
    const headings = [
      { label: t('boardChip'), numeric: false },
      { label: t('scannerColStatus'), numeric: false },
      ...data.schema.chipFields.map(field => ({ label: field.label, numeric: isNumericChipField(field) }))
    ];
    $('chip-table-heading').replaceChildren(...headings.map(({ label, numeric }) => {
      const cell = element('th', numeric ? 'num-cell' : '', label);
      cell.scope = 'col';
      return cell;
    }));
  }
  renderBoardTable(chipMap);
}

boardFilter.addEventListener('change', () => {
  boardPage = 0;
  renderBoardTable();
});
$('board-page-previous').addEventListener('click', () => {
  boardPage--;
  renderBoardTable();
});
$('board-page-next').addEventListener('click', () => {
  boardPage++;
  renderBoardTable();
});
if ($('boards-view-schematic')) {
  $('boards-view-schematic').addEventListener('click', () => setBoardViewMode('schematic'));
}
if ($('boards-view-table')) {
  $('boards-view-table').addEventListener('click', () => setBoardViewMode('table'));
}
