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
let pinnedChipKey = null;
let hoveredChipKey = null;
let chipPopoverHideTimer = null;
let latestChipAnomalies = [];

function formatTempValue(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return null;
  const num = Number(value);
  const rounded = Number(num.toFixed(1));
  return displayValue(rounded);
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

function analyzeChips(boards) {
  const byKey = new Map();
  const anomalies = [];

  for (const board of boards) {
    const boardTemp = board.values?.temperature != null && Number.isFinite(Number(board.values.temperature))
      ? Number(board.values.temperature) : null;
    const chips = board.chips || [];
    chips.forEach((chip, idx) => {
      const key = `${board.id}:${chip.id}`;
      const chipNum = idx + 1;
      const rawAddr = chip.values?.address ?? chip.values?.chip_addr ?? chip.label?.match(/\d+/)?.[0] ?? null;
      const hwAddr = rawAddr !== null && rawAddr !== undefined && String(rawAddr).trim() !== ''
        ? String(rawAddr).trim() : null;
      const displayTitle = `${board.label} · ${t('chipNumberLabel', { index: String(chipNum) })}`;

      const freqRaw = chip.values?.frequency_mhz;
      const freq = freqRaw != null && Number.isFinite(Number(freqRaw)) ? Number(freqRaw) : null;
      const tempRaw = chip.values?.temperature;
      const temp = tempRaw != null && Number.isFinite(Number(tempRaw)) ? Number(tempRaw) : boardTemp;
      const localRaw = chip.values?.local_temp_c ?? chip.values?.local_temperature;
      const localTemp = localRaw != null && Number.isFinite(Number(localRaw)) ? Number(localRaw) : null;
      const validRaw = chip.values?.valid_solutions ?? chip.values?.valid_total;
      const validTotal = validRaw != null && Number.isFinite(Number(validRaw)) ? Number(validRaw) : null;
      const hourRaw = chip.values?.valid_hour;
      const validHour = hourRaw != null && Number.isFinite(Number(hourRaw)) ? Number(hourRaw) : null;
      const hwRaw = chip.values?.hw_errors;
      const hwErrors = hwRaw != null && Number.isFinite(Number(hwRaw)) ? Number(hwRaw) : null;
      const responding = chip.values?.responding;

      const backendStatus = chip.values?.status ?? chip.status;
      const backendWarning = chip.values?.warning ?? chip.warning ?? '';
      const warningCodes = chip.values?.warning_codes ?? chip.warning_codes ?? null;
      const hadWarningInput = hasWarningInput(warningCodes, backendWarning);
      let status;
      let reason = localizeWarningReason(warningCodes, backendWarning);

      if (backendStatus === 'ok' || backendStatus === 'warning' || backendStatus === 'offline') {
        if (backendStatus === 'warning' && hadWarningInput && !reason) {
          status = 'ok';
        } else {
          status = backendStatus;
          if (status === 'offline' && !reason) reason = t('chipStatusNoData');
        }
      } else if (responding === false || (freq === 0 && validTotal === null)) {
        status = 'offline';
        reason = reason || t('chipStatusNoData');
      } else if (temp !== null && temp >= 80) {
        status = 'warning';
        reason = reason || t('chipWarnTempHighVal', { temp: displayValue(Number(temp.toFixed(1))) });
      } else {
        status = 'ok';
      }

      const info = {
        key, board, chip, chipNum, hwAddr, displayTitle,
        status, reason, freq, temp, localTemp, validTotal, validHour, hwErrors
      };
      byKey.set(key, info);
      if (status === 'warning') {
        anomalies.push({
          id: `chip-${key}`,
          severity: 'warning',
          title: displayTitle,
          message: reason || t('chipStatusAttention'),
          href: '/overview/hashboards',
          goto: 'boards'
        });
      }
    });
  }

  latestChipAnomalies = anomalies;
  return byKey;
}

function getChipAnomalyAlerts() {
  return latestChipAnomalies;
}

function boardAggregateStatus(board, chipMap) {
  const chips = board.chips || [];
  const infos = chips.map(chip => chipMap.get(`${board.id}:${chip.id}`));
  const hasWarn = infos.some(i => i?.status === 'warning');
  const allOffline = chips.length === 0 || infos.every(i => i?.status === 'offline');
  return allOffline ? 'offline' : hasWarn ? 'warning' : 'ok';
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

function renderBoardCards(cards, schema, boards, chipMap) {
  if (!cards) return;
  cards.replaceChildren();
  const rateField = schema?.fields?.find(f => f.id === 'hashrate');
  const tempField = schema?.fields?.find(f => f.id === 'temperature');
  const resolvedMap = chipMap || analyzeChips(boards);

  for (const board of boards) {
    const status = boardAggregateStatus(board, resolvedMap);
    const card = element('article', `board-card overview-board-card status-${status}`);
    card.dataset.board = board.id;

    const header = element('header');
    const title = element('div', 'board-name');
    title.append(icon('chip'), element('span', '', board.label));
    const statusTag = element(
      'span',
      `tag ${status === 'ok' ? 'tag-good' : status === 'warning' ? 'tag-warning' : ''}`.trim(),
      t(status === 'ok' ? 'chipStatusRunning' : status === 'warning' ? 'chipStatusAttention' : 'chipStatusNoData')
    );
    header.append(title, statusTag);
    card.append(header);

    const body = element('div', 'overview-board-body');
    const tempVal = fieldValue(board.values, 'temperature');
    const tempText = formatTempValue(tempVal);
    const tempBox = element('div', 'overview-board-temp tabular-nums');
    tempBox.append(element('strong', '', tempText ?? '—'));
    if (tempText !== null) {
      tempBox.append(element('small', '', tempField?.unit || '°C'));
    }

    const meta = element('div', 'overview-board-meta tabular-nums');
    meta.append(element('span', 'overview-board-chips', t('chipCount', { count: displayValue(board.chips.length) })));
    const rateVal = fieldValue(board.values, 'hashrate');
    if (rateVal !== null && Number.isFinite(Number(rateVal))) {
      const formatted = formatBoardHashrate(rateVal, rateField?.unit || 'Sol/s');
      meta.append(element('span', 'overview-board-rate', `${formatted.text} ${formatted.unit}`.trim()));
    }

    body.append(tempBox, meta);
    card.append(body);
    cards.append(card);
  }
}

function positionChipPopover(popover, pill) {
  const panel = $('boards-schematic-panel');
  if (!popover?.style || !pill || !panel) return;
  if (typeof pill.getBoundingClientRect !== 'function' || typeof panel.getBoundingClientRect !== 'function') return;
  const isMobile = typeof matchMedia === 'function' && matchMedia('(max-width: 760px)').matches;
  if (isMobile) {
    popover.style.top = '';
    popover.style.left = '';
    return;
  }
  const pRect = pill.getBoundingClientRect();
  const cRect = panel.getBoundingClientRect();
  if (typeof pRect?.left !== 'number' || typeof cRect?.left !== 'number') return;
  const popWidth = Math.min(284, Math.max(220, (cRect.width || 900) - 16));
  const pillCenter = (pRect.left - cRect.left) + ((pRect.width || 72) / 2);
  const maxLeft = Math.max(0, (cRect.width || 900) - popWidth);
  const left = Math.max(0, Math.min(maxLeft, pillCenter - (popWidth / 2)));
  const top = (pRect.bottom - cRect.top) + 10;
  popover.style.top = `${Math.round(top)}px`;
  popover.style.left = `${Math.round(left)}px`;
  if (typeof popover.style.setProperty === 'function') {
    const arrowX = Math.max(18, Math.min(popWidth - 18, pillCenter - left));
    popover.style.setProperty('--popover-arrow-x', `${Math.round(arrowX)}px`);
  }
}

function hideChipPopover(force = false) {
  if (chipPopoverHideTimer) {
    window.clearTimeout(chipPopoverHideTimer);
    chipPopoverHideTimer = null;
  }
  if (!force && pinnedChipKey) return;
  if (force) pinnedChipKey = null;
  hoveredChipKey = null;
  const popover = $('chip-popover');
  if (popover) popover.hidden = true;
  const grid = $('hashboard-schematic-grid');
  if (grid) {
    for (const el of grid.querySelectorAll('.chip-pill.is-selected')) el.classList.remove('is-selected');
  }
}

function scheduleHideChipPopover() {
  if (pinnedChipKey) return;
  if (chipPopoverHideTimer) window.clearTimeout(chipPopoverHideTimer);
  chipPopoverHideTimer = window.setTimeout(() => {
    chipPopoverHideTimer = null;
    if (!pinnedChipKey) hideChipPopover(false);
  }, 120);
}

function showChipPopover(info, pill) {
  const popover = $('chip-popover');
  if (!popover || !info) return;
  if (chipPopoverHideTimer) {
    window.clearTimeout(chipPopoverHideTimer);
    chipPopoverHideTimer = null;
  }
  text('chip-popover-title', info.displayTitle);
  const addrEl = $('chip-popover-addr');
  if (addrEl) {
    const showAddr = info.hwAddr !== null && info.hwAddr !== String(info.chipNum);
    addrEl.hidden = !showAddr;
    if (showAddr) addrEl.textContent = `#${info.hwAddr}`;
  }
  const dot = $('chip-popover-dot');
  if (dot) dot.className = `chip-dot dot-${info.status}`;
  const statusBase = t(info.status === 'warning'
    ? 'chipStatusAttention' : info.status === 'offline' ? 'chipStatusNoData' : 'chipStatusRunning');
  const statusLine = info.status !== 'ok' && info.reason && info.reason !== statusBase
    ? `${statusBase} · ${info.reason}` : statusBase;
  const statusEl = $('chip-popover-status');
  if (statusEl) {
    statusEl.textContent = statusLine;
    statusEl.className = `chip-popover-status status-${info.status}`;
  }

  const tempFmt = formatTempValue(info.temp);
  text('chip-popover-temp', tempFmt !== null ? `${tempFmt} °C` : '—');
  const localRow = $('chip-popover-local-row');
  const localFmt = formatTempValue(info.localTemp);
  if (localRow) localRow.hidden = localFmt === null;
  if (localFmt !== null) text('chip-popover-local', `${localFmt} °C`);
  text('chip-popover-freq', info.freq !== null ? `${displayValue(info.freq)} MHz` : '—');
  text('chip-popover-valid', info.validTotal !== null ? displayValue(info.validTotal) : '—');
  text('chip-popover-hour', info.validHour !== null ? displayValue(info.validHour) : '—');

  const grid = $('hashboard-schematic-grid');
  if (grid) {
    for (const el of grid.querySelectorAll('.chip-pill.is-selected')) el.classList.remove('is-selected');
  }
  if (pill) pill.classList.add('is-selected');
  popover.hidden = false;
  positionChipPopover(popover, pill);
}

function renderBoardSchematic(boards, chipMap) {
  const grid = $('hashboard-schematic-grid');
  if (!grid) return;
  grid.replaceChildren();

  const activeKey = pinnedChipKey || hoveredChipKey;
  let activeInfo = null;
  let activePill = null;

  for (const board of boards) {
    const chips = board.chips || [];
    const boardStatus = boardAggregateStatus(board, chipMap);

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

    const tempFmt = formatTempValue(board.values?.temperature);
    const rateVal = board.values?.hashrate;
    const rateFmt = rateVal != null && Number.isFinite(Number(rateVal)) ? formatBoardHashrate(rateVal, 'Sol/s') : null;
    const metaParts = [t('chipCount', { count: displayValue(chips.length) })];
    if (tempFmt !== null) {
      metaParts.push(`${t('boardMaxTempPrefix')} ${tempFmt} °C`);
    }
    if (rateFmt) {
      metaParts.push(`${rateFmt.text} ${rateFmt.unit}`);
    }
    const meta = element('div', 'schematic-board-meta tabular-nums', metaParts.join(' · '));

    const pills = element('div', 'schematic-chip-grid');
    chips.forEach((chip, idx) => {
      const info = chipMap.get(`${board.id}:${chip.id}`);
      const pillStatus = info?.status || 'ok';
      const labelNum = String(info?.chipNum ?? (idx + 1));
      const pill = element('button', `chip-pill chip-pill-${pillStatus}`);
      pill.type = 'button';
      pill.dataset.chipKey = `${board.id}:${chip.id}`;
      pill.setAttribute('aria-label', info?.displayTitle || `${board.label} · ${labelNum}`);
      if (activeKey === pill.dataset.chipKey) {
        pill.classList.add('is-selected');
        activeInfo = info;
        activePill = pill;
      }
      pill.append(element('i', 'chip-dot'), element('span', 'tabular-nums', labelNum));

      pill.addEventListener('mouseenter', () => {
        if (!pinnedChipKey) {
          hoveredChipKey = info.key;
          showChipPopover(info, pill);
        }
      });
      pill.addEventListener('mouseleave', () => {
        scheduleHideChipPopover();
      });
      pill.addEventListener('focus', () => {
        if (!pinnedChipKey) {
          hoveredChipKey = info.key;
          showChipPopover(info, pill);
        }
      });
      pill.addEventListener('blur', () => {
        scheduleHideChipPopover();
      });
      pill.addEventListener('click', event => {
        event.stopPropagation();
        if (pinnedChipKey === info.key) {
          hideChipPopover(true);
        } else {
          pinnedChipKey = info.key;
          hoveredChipKey = info.key;
          showChipPopover(info, pill);
        }
      });
      pills.append(pill);
    });

    card.append(head, meta, pills);
    grid.append(card);
  }

  if (activeInfo && activePill) {
    showChipPopover(activeInfo, activePill);
  } else if (!activeInfo) {
    hideChipPopover(true);
  }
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
  const chips = boards.flatMap(board => board.chips.map((chip, idx) => ({ board, chip, idx })));
  const resolvedMap = chipMap || analyzeChips(boardModel.boards);
  const last = Math.max(0, Math.ceil(chips.length / boardPageSize) - 1);
  boardPage = Math.min(boardPage, last);
  const start = boardPage * boardPageSize;
  const end = Math.min(start + boardPageSize, chips.length);
  let prevBoardId = null;
  chipTable.replaceChildren(...chips.slice(start, end).map(({ board, chip, idx }, sliceIdx) => {
    const info = resolvedMap.get(`${board.id}:${chip.id}`);
    const isGroupStart = sliceIdx > 0 && board.id !== prevBoardId;
    prevBoardId = board.id;
    const row = element('tr', isGroupStart ? 'board-group-start' : '');
    row.dataset.chip = chip.id;
    const chipLabel = info?.displayTitle || `${board.label} · ${t('chipNumberLabel', { index: String(idx + 1) })}`;
    const name = element('th', '', chipLabel);
    name.scope = 'row';
    row.append(name);

    const addrText = info?.hwAddr != null ? `#${info.hwAddr}` : '—';
    const tempFmt = formatTempValue(info?.temp);
    const localFmt = formatTempValue(info?.localTemp);
    const freqText = info?.freq != null ? `${displayValue(info.freq)} MHz` : '—';
    const validText = info?.validTotal != null ? displayValue(info.validTotal) : null;
    const hourText = info?.validHour != null ? displayValue(info.validHour) : null;
    const validHourText = validText !== null && hourText !== null
      ? `${validText} / ${hourText}`
      : (validText ?? hourText ?? '—');

    row.append(
      element('td', 'num-cell', addrText),
      element('td', 'num-cell', freqText),
      element('td', 'num-cell', tempFmt !== null ? `${tempFmt} °C` : '—'),
      element('td', 'num-cell', localFmt !== null ? `${localFmt} °C` : '—'),
      element('td', 'num-cell', validHourText)
    );

    const statusCell = element('td', 'status-cell');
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
    return row;
  }));
  if (!chips.length) tableMessage(chipTable, 7, t('noChipData'));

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
  if (boardViewMode !== 'schematic') hideChipPopover(true);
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
  if (typeof syncHeaderDeviceIdentity === 'function') syncHeaderDeviceIdentity();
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

  const chipMap = hasBoards ? analyzeChips(boards) : new Map();
  renderBoardCards($('board-cards'), data.schema, boards, chipMap);
  const hashboardCards = $('hashboard-cards');
  if (hashboardCards) {
    hashboardCards.hidden = true;
    hashboardCards.replaceChildren();
  }

  if (!hasBoards) {
    boardTopologyKey = undefined;
    latestChipAnomalies = [];
    hideChipPopover(true);
    chipTable.replaceChildren();
    if (typeof renderHeaderAlerts === 'function') renderHeaderAlerts();
    return;
  }

  renderBoardSchematic(boards, chipMap);
  renderBoardFansAndCooling();
  setBoardViewMode(boardViewMode);
  if (typeof renderHeaderAlerts === 'function') renderHeaderAlerts();

  text('board-device-name', adapter);
  text('board-device-count', t('boardCount', { count }));
  const key = JSON.stringify([data.adapter.id, boards.map(board => [board.id, board.label])]);
  if (key !== boardTopologyKey) {
    boardTopologyKey = key;
    const selected = boardFilter.value;
    boardFilter.replaceChildren(new Option(t('allBoards'), ''), ...boards.map(board => new Option(board.label, board.id)));
    boardFilter.value = boards.some(board => board.id === selected) ? selected : '';
    boardPage = 0;
    const headings = [
      { label: t('boardChip'), cls: '' },
      { label: t('boardsColAddr'), cls: 'num-cell' },
      { label: t('profileFrequency'), cls: 'num-cell' },
      { label: t('boardsColChipTemp'), cls: 'num-cell' },
      { label: t('boardsColLocalTemp'), cls: 'num-cell' },
      { label: t('boardsColValidHour'), cls: 'num-cell' },
      { label: t('scannerColStatus'), cls: 'status-col' }
    ];
    $('chip-table-heading').replaceChildren(...headings.map(({ label, cls }) => {
      const cell = element('th', cls, label);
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
const chipPopoverEl = $('chip-popover');
if (chipPopoverEl) {
  chipPopoverEl.addEventListener('mouseenter', () => {
    if (chipPopoverHideTimer) {
      window.clearTimeout(chipPopoverHideTimer);
      chipPopoverHideTimer = null;
    }
  });
  chipPopoverEl.addEventListener('mouseleave', () => {
    scheduleHideChipPopover();
  });
}
document.addEventListener('click', event => {
  if (!pinnedChipKey) return;
  const pop = $('chip-popover');
  const target = event.target;
  if (pop && !pop.contains(target) && !target?.closest?.('.chip-pill')) {
    hideChipPopover(true);
  }
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && (pinnedChipKey || hoveredChipKey)) {
    hideChipPopover(true);
  }
});
