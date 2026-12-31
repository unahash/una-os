// The graph uses the web-r100 Summary chart and the platform's observation timestamps.
const overviewHistory = (() => {
  const metricIds = { temperature: 'max-chip-temperature', rate: 'hashrate', power: 'power' };
  const buttonIds = { temperature: 'chart-temperature', rate: 'chart-rate', power: 'chart-mode-power' };
  const colors = { temperature: '#72dfb8', rate: '#67a8e5', power: '#f0b86e' };
  const boardColors = ['#72dfb8', '#67a8e5', '#f0b86e'];
  const series = { temperature: [], rate: [], power: [] };
  const boardTemps = [[], [], []];
  const interrupted = { temperature: false, rate: false, power: false };
  const historyWindow = $('history-window');
  const svg = $('history-chart');
  const tooltip = $('chart-tooltip');
  const timeFormat = new Intl.DateTimeFormat(uiLocale, { hour: '2-digit', minute: '2-digit' });
  const axisFormat = new Intl.NumberFormat(uiLocale, { maximumSignificantDigits: 3 });
  const observationStamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i;
  const minute = 60_000;
  const hour = 60 * minute;
  const windowDurations = { '1h': hour, '4h': 4 * hour, '24h': 24 * hour, all: null };
  const maximumSamples = 4096;
  let activeWindow = '1h';
  let loadedWindow = null;
  let mode = 'temperature';
  let failed = false;
  let received = false;
  let telemetryModuleDisabled = false;
  let powerAvailable = false;
  let hoverState = null;

  function syncModeButtons() {
    for (const [key, id] of Object.entries(buttonIds)) {
      const button = $(id);
      if (!button) continue;
      if (key === 'power') button.hidden = !powerAvailable;
      button.classList.toggle('active', key === mode);
      button.setAttribute('aria-pressed', String(key === mode));
    }
  }

  function setPowerAvailable(available) {
    const next = Boolean(available);
    if (next === powerAvailable && $('chart-mode-power')?.hidden === !next) return;
    powerAvailable = next;
    if (!powerAvailable && mode === 'power') mode = 'temperature';
    syncModeButtons();
  }

  function formatStamp(ms, includeDate) {
    if (!includeDate) return timeFormat.format(ms);
    const dt = new Date(ms);
    const pad = n => String(n).padStart(2, '0');
    return `${pad(dt.getDate())}.${pad(dt.getMonth() + 1)} ${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
  }

  function currentRetentionMs() {
    return windowDurations[activeWindow] ?? Infinity;
  }

  function syncWindowButtons() {
    if (!historyWindow) return;
    if (historyWindow.tagName === 'SELECT') {
      historyWindow.value = activeWindow;
      return;
    }
    for (const btn of historyWindow.querySelectorAll('[data-history-window]')) {
      const active = btn.dataset.historyWindow === activeWindow;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    }
  }

  function setWindow(win, triggerFetch = true) {
    const next = Object.hasOwn(windowDurations, win) ? win : '1h';
    if (next === activeWindow && loadedWindow === next) {
      syncWindowButtons();
      return;
    }
    activeWindow = next;
    syncWindowButtons();
    render();
    if (triggerFetch && typeof window.loadTelemetryHistory === 'function') {
      void window.loadTelemetryHistory(true);
    }
  }

  function svgNode(name, attributes, value) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', name);
    for (const [key, attribute] of Object.entries(attributes)) node.setAttribute(key, attribute);
    if (value !== undefined) node.textContent = value;
    return node;
  }

  function plotLine(points, unit, x, y, colorOverride, areaBottom = null) {
    const color = colorOverride || colors[mode];
    let path = '', previous, isolated;
    let segPoints = [];
    function flushArea() {
      if (areaBottom === null || segPoints.length < 2) {
        segPoints = [];
        return;
      }
      const firstX = x(segPoints[0].at).toFixed(1);
      const lastX = x(segPoints[segPoints.length - 1].at).toFixed(1);
      const segD = segPoints.map((pt, idx) => `${idx === 0 ? 'M' : 'L'}${x(pt.at).toFixed(1)},${y(pt.value).toFixed(1)}`).join(' ');
      svg.append(svgNode('path', {
        d: `${segD} L${lastX},${areaBottom.toFixed(1)} L${firstX},${areaBottom.toFixed(1)} Z`,
        fill: color,
        'fill-opacity': '0.14',
        stroke: 'none',
        class: 'chart-area'
      }));
      segPoints = [];
    }
    function marker(point) {
      svg.append(svgNode('circle', { cx: x(point.at), cy: y(point.value), r: 3,
        fill: color, stroke: 'var(--theme-surface, #131d24)', 'stroke-width': 2 }));
    }
    for (const point of points) {
      if (point.unit !== unit) continue;
      const continued = previous && point.connected && previous.at === point.previous;
      if (isolated && !continued) marker(previous);
      if (!continued) flushArea();
      segPoints.push(point);
      path += `${continued ? 'L' : 'M'}${x(point.at).toFixed(1)},${y(point.value).toFixed(1)} `;
      previous = point;
      isolated = !continued;
    }
    flushArea();
    if (!path) return;
    svg.append(svgNode('path', { d: path.trim(), stroke: color, class: 'chart-line' }));
    marker(previous);
  }

  function render() {
    const moduleNote = $('history-module-note');
    if (moduleNote) moduleNote.hidden = !telemetryModuleDisabled;
    if (!received) return;

    const points = series[mode];
    const latestMain = points.at(-1);
    const latestBoardAt = mode === 'temperature'
      ? Math.max(0, ...boardTemps.map(arr => arr.at(-1)?.at ?? 0))
      : 0;
    const last = Math.max(Date.now(), latestMain?.at ?? 0, latestBoardAt);
    const durationMs = windowDurations[activeWindow];
    let first;
    if (durationMs != null) {
      first = last - durationMs;
    } else {
      const candidateStarts = [];
      if (mode === 'temperature') {
        for (const arr of boardTemps) {
          if (arr.length) candidateStarts.push(arr[0].at);
        }
      }
      if (points.length) candidateStarts.push(points[0].at);
      const earliestAll = candidateStarts.length ? Math.min(...candidateStarts) : NaN;
      first = Number.isFinite(earliestAll) ? Math.min(earliestAll, last - 5 * minute) : last - hour;
    }
    const spanMs = Math.max(minute, last - first);
    const includeDate = activeWindow === 'all' && spanMs > 24 * hour;

    const visibleBoards = mode === 'temperature'
      ? boardTemps.map(arr => arr.filter(point => point.at >= first))
      : [[], [], []];
    const useMultiBoard = mode === 'temperature' && visibleBoards.some(arr => arr.length > 0);

    const visible = points.filter(point => point.at >= first);
    const unit = useMultiBoard ? '°C' : (visible.at(-1)?.unit || (mode === 'power' ? t('unitW') : undefined));
    const values = useMultiBoard
      ? visibleBoards.flatMap(arr => arr.map(point => point.value))
      : visible.filter(point => point.unit === unit).map(point => point.value);
    const name = t(mode === 'temperature' ? 'chipTemperature' : mode === 'power' ? 'chartModePower' : 'hashrate');
    text('chart-subtitle', t(mode === 'temperature' ? 'historyTemperature' : mode === 'power' ? 'historyPower' : 'historyHashrate'));

    svg.replaceChildren();
    if (tooltip) tooltip.hidden = true;
    const legend = $('chart-legend');
    legend.replaceChildren();
    if (useMultiBoard) {
      visibleBoards.forEach((arr, idx) => {
        if (!arr.length) return;
        const label = element('span');
        const dot = svgNode('svg', { viewBox: '0 0 6 6', class: 'legend-dot', 'aria-hidden': 'true' });
        dot.append(svgNode('circle', { cx: 3, cy: 3, r: 3, fill: boardColors[idx], stroke: 'none' }));
        label.append(dot, element('bdi', '', `${t('board')} ${idx + 1} · °C`));
        legend.append(label);
      });
    } else if (unit) {
      const label = element('span');
      const dot = svgNode('svg', { viewBox: '0 0 6 6', class: 'legend-dot', 'aria-hidden': 'true' });
      dot.append(svgNode('circle', { cx: 3, cy: 3, r: 3, fill: colors[mode], stroke: 'none' }));
      let legendText = `${name} · ${unit}`;
      if (mode === 'power' && values.length) {
        const avg = Math.round(values.reduce((sum, v) => sum + v, 0) / values.length);
        const peak = Math.round(Math.max(...values));
        legendText += ` · ${t('historyPowerStats', { avg: displayValue(avg), peak: displayValue(peak), unit })}`;
      }
      label.append(dot, element('bdi', '', legendText));
      legend.append(label);
    }

    const viewportWidth = Math.round(svg.getBoundingClientRect().width);
    const compact = viewportWidth > 0 && viewportWidth < 600;
    const width = compact ? viewportWidth : 900;
    const height = compact ? 200 : 260;
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    const left = compact ? 42 : 54, right = width - 15;
    const top = 12, bottom = height - 38;
    const min = Math.min(mode === 'temperature' && unit === '°C' ? 20 : 0, ...values);
    const baseline = unit === '°C' ? 90 : 1;
    const max = Math.max(baseline, ...values);
    const scale = Math.max(Math.abs(min), Math.abs(max));
    const x = value => left + (value - first) / (last - first) * (right - left);
    const y = value => bottom - (value / scale - min / scale) / (max / scale - min / scale) * (bottom - top);

    for (let index = 0; index < 5; index++) {
      const fraction = index / 4;
      const value = min * (1 - fraction) + max * fraction;
      const yy = y(value);
      svg.append(svgNode('line', { x1: left, x2: right, y1: yy, y2: yy, class: 'chart-grid' }));
      if (values.length) svg.append(svgNode('text', { x: left - 8, y: yy + 3,
        'text-anchor': 'end', class: 'chart-label' }, axisFormat.format(value)));
    }
    const divisions = compact ? 2 : 5;
    for (let index = 0; index <= divisions; index++) {
      const value = first + (last - first) / divisions * index;
      const anchor = index === divisions ? 'end' : index === 0 ? 'start' : 'middle';
      svg.append(svgNode('text', { x: x(value), y: height - 14, 'text-anchor': anchor,
        class: 'chart-label' }, formatStamp(value, includeDate)));
    }

    if (useMultiBoard && min <= 85 && max >= 85) {
      const ty = y(85);
      svg.append(svgNode('line', {
        x1: left, x2: right, y1: ty, y2: ty,
        class: 'chart-threshold', 'stroke-dasharray': '5 4'
      }));
      svg.append(svgNode('text', {
        x: right - 4, y: ty - 4, 'text-anchor': 'end', class: 'chart-threshold-label'
      }, '85 °C'));
    }

    let earliest;
    let latest;
    if (useMultiBoard) {
      for (let idx = 0; idx < 3; idx++) {
        const arr = visibleBoards[idx];
        if (!arr.length) continue;
        if (!earliest || arr[0].at < earliest.at) earliest = arr[0];
        const tail = arr.at(-1);
        if (!latest || tail.at > latest.at || (tail.at === latest.at && tail.value > latest.value)) latest = tail;
        plotLine(arr, '°C', x, y, boardColors[idx]);
      }
    } else {
      earliest = visible.find(point => point.unit === unit);
      latest = latestMain;
      if (!earliest) svg.append(svgNode('text', { x: width / 2, y: height / 2,
        'text-anchor': 'middle', class: 'chart-empty' }, t('historyEmpty')));
      plotLine(visible, unit, x, y, null, mode === 'power' ? bottom : null);
    }
    const hoverPoints = useMultiBoard
      ? visibleBoards.find(arr => arr.length) || []
      : visible.filter(point => point.unit === unit);
    hoverState = hoverPoints.length
      ? { points: hoverPoints, x, y, left, right, top, bottom, width, unit, includeDate, mode }
      : null;

    const range = t('historyTimeRange', {
      start: formatStamp(first, includeDate),
      end: formatStamp(last, includeDate)
    });
    const coverage = earliest && earliest.at - first > minute
      ? ` · ${t('historyCoverage', { time: formatStamp(earliest.at, includeDate) })}` : '';
    const status = failed ? ` · ${t(earliest ? 'historyLastKnown' : 'historyUnavailable')}` : '';
    text('history-range', range + coverage + status);
    text('history-summary', earliest && latest ? t('historyLatestValue', {
      value: displayValue(latest.value), unit, time: formatStamp(latest.at, includeDate)
    }) : t('historyEmpty'));
  }

  function update(widgets, readings, observedAt, unavailable = false) {
    received = true;
    failed = unavailable;
    const now = Date.now();
    for (const [name, id] of Object.entries(metricIds)) {
      const metric = readings.get(id);
      const widget = metric && widgets.find(widget => widget.metrics.includes(metric));
      const metadata = widget?.metrics.filter(metric => metric.id === 'observed-at') ?? [];
      const stamp = metadata.length === 0 && widgets.length === 1 ? observedAt
        : metadata.length === 1 && !metadata[0].unit?.trim() ? metadata[0].value : null;
      const at = typeof stamp === 'string' && observationStamp.test(stamp) ? Date.parse(stamp) : NaN;
      const unit = typeof metric?.unit === 'string' ? metric.unit.trim() : '';
      const retention = currentRetentionMs();
      if (!widget || !unit || !Number.isFinite(metric.value) || !Number.isFinite(at)
          || at > now + minute || (Number.isFinite(retention) && at < now - retention)) {
        interrupted[name] = true;
        continue;
      }

      const points = series[name];
      const previous = points.at(-1);
      if (previous && at <= previous.at) continue;
      if (name === 'power') setPowerAvailable(true);
      let jPerKsol = null;
      if (name === 'power') {
        const rateMetric = readings.get('hashrate');
        if (rateMetric && Number.isFinite(rateMetric.value) && rateMetric.value > 0) {
          const rUnit = String(rateMetric.unit ?? '').trim().toLowerCase();
          const ksol = rUnit.startsWith('ksol') ? rateMetric.value : rateMetric.value / 1000;
          if (ksol > 0) jPerKsol = metric.value / ksol;
        }
      }
      const origin = JSON.stringify([widget.source.kind, widget.source.id, widget.id]);
      points.push({ at, value: metric.value, unit, origin, jPerKsol, previous: previous?.at,
        connected: Boolean(previous && !interrupted[name] && previous.unit === unit
          && previous.origin === origin && at - previous.at <= minute) });
      interrupted[name] = false;
      while (points.length > maximumSamples
          || (Number.isFinite(retention) && points.length && points[0].at < now - retention)) {
        points.shift();
      }
    }
    render();
  }

  function mergeTargetSeries(existing, incoming, unit, windowKey, replaceHistory = false) {
    const now = Date.now();
    const durationMs = windowDurations[windowKey] ?? null;
    const cutoff = durationMs != null ? now - durationMs : 0;
    const byTime = new Map();
    for (const pt of existing) {
      if (replaceHistory && pt.origin === 'telemetry-history') continue;
      if (pt.at >= cutoff && pt.at <= now + minute) byTime.set(pt.at, pt);
    }
    for (const pt of incoming) {
      if (pt.at >= cutoff && pt.at <= now + minute && Number.isFinite(pt.value)) {
        byTime.set(pt.at, { at: pt.at, value: pt.value, unit, origin: 'telemetry-history', jPerKsol: pt.jPerKsol ?? null });
      }
    }
    const sorted = [...byTime.values()].sort((a, b) => a.at - b.at);
    const trimmed = sorted.length > maximumSamples ? sorted.slice(sorted.length - maximumSamples) : sorted;
    const span = trimmed.length >= 2 ? trimmed.at(-1).at - trimmed[0].at : 0;
    const gapLimitMs = windowKey === '1h' ? 3 * minute
      : windowKey === '4h' ? 12 * minute
        : windowKey === '24h' ? 45 * minute
          : Math.min(12 * hour, Math.max(30 * minute, Math.round(span / 24)));
    let prev;
    for (const pt of trimmed) {
      pt.previous = prev?.at;
      pt.connected = Boolean(prev && prev.unit === pt.unit && pt.at - prev.at <= gapLimitMs);
      prev = pt;
    }
    return trimmed;
  }

  function ingestTelemetryHistory(payload, windowKey = activeWindow) {
    const resolvedWin = Object.hasOwn(windowDurations, windowKey) ? windowKey : activeWindow;
    const replaceHistory = loadedWindow !== resolvedWin;
    loadedWindow = resolvedWin;
    const pm = payload && !Array.isArray(payload) && payload.power_meter && typeof payload.power_meter === 'object'
      ? payload.power_meter : null;
    if (pm && typeof window.updateOverviewPowerMeter === 'function') {
      window.updateOverviewPowerMeter(pm);
    }
    const pmActive = Boolean(pm && (pm.available === true || pm.watts != null || pm.power_w != null));
    const samples = Array.isArray(payload) ? payload
      : Array.isArray(payload?.local_history) ? payload.local_history : [];
    if (!samples.length) {
      setPowerAvailable(pmActive || series.power.length > 0);
      if (replaceHistory) {
        series.temperature = mergeTargetSeries(series.temperature, [], '°C', resolvedWin, true);
        series.rate = mergeTargetSeries(series.rate, [], series.rate.at(-1)?.unit || 'kSol/s', resolvedWin, true);
        series.power = mergeTargetSeries(series.power, [], t('unitW'), resolvedWin, true);
        for (let b = 0; b < 3; b++) {
          boardTemps[b] = mergeTargetSeries(boardTemps[b], [], '°C', resolvedWin, true);
        }
        render();
      }
      return;
    }
    const temps = [];
    const perBoard = [[], [], []];
    const rawRates = [];
    const powers = [];
    let maxRate = 0;
    for (const sample of samples) {
      const ts = Number(sample?.ts_unix);
      if (!Number.isFinite(ts) || ts <= 0) continue;
      const at = ts > 1e12 ? ts : ts * 1000;
      if (sample.max_temp_c !== null && sample.max_temp_c !== undefined && Number.isFinite(Number(sample.max_temp_c))) {
        temps.push({ at, value: Number(sample.max_temp_c) });
      }
      if (Array.isArray(sample.board_temps_c)) {
        for (let b = 0; b < 3; b++) {
          const bt = sample.board_temps_c[b];
          if (bt !== null && bt !== undefined && Number.isFinite(Number(bt))) {
            perBoard[b].push({ at, value: Number(bt) });
          }
        }
      }
      let sampleSol = null;
      if (sample.hashrate_sol_s !== null && sample.hashrate_sol_s !== undefined && Number.isFinite(Number(sample.hashrate_sol_s))) {
        const val = Number(sample.hashrate_sol_s);
        sampleSol = val;
        if (val > maxRate) maxRate = val;
        rawRates.push({ at, value: val });
      }
      const rawPower = sample.power_w ?? sample.watts;
      if (rawPower !== null && rawPower !== undefined && Number.isFinite(Number(rawPower))) {
        const watts = Number(rawPower);
        const jPerKsol = sampleSol && sampleSol > 0 ? watts / (sampleSol / 1000) : null;
        powers.push({ at, value: watts, jPerKsol });
      }
    }
    const useKSol = maxRate >= 1000;
    const rates = useKSol
      ? rawRates.map(pt => ({ at: pt.at, value: Math.round(pt.value / 100) / 10 }))
      : rawRates;
    const rateUnit = useKSol ? 'kSol/s' : 'Sol/s';
    setPowerAvailable(pmActive || powers.length > 0 || series.power.length > 0);
    if (temps.length || rates.length || powers.length || perBoard.some(arr => arr.length)) {
      received = true;
      series.temperature = mergeTargetSeries(series.temperature, temps, '°C', resolvedWin, replaceHistory);
      series.rate = mergeTargetSeries(series.rate, rates, rateUnit, resolvedWin, replaceHistory);
      series.power = mergeTargetSeries(series.power, powers, t('unitW'), resolvedWin, replaceHistory);
      for (let b = 0; b < 3; b++) {
        boardTemps[b] = mergeTargetSeries(boardTemps[b], perBoard[b], '°C', resolvedWin, replaceHistory);
      }
      interrupted.temperature = false;
      interrupted.rate = false;
      interrupted.power = false;
      render();
    }
  }

  function setTelemetryModuleUnavailable(disabled) {
    telemetryModuleDisabled = Boolean(disabled);
    const moduleNote = $('history-module-note');
    if (moduleNote) moduleNote.hidden = !telemetryModuleDisabled;
  }

  for (const [name, id] of Object.entries(buttonIds)) {
    const btn = $(id);
    if (!btn) continue;
    btn.addEventListener('click', () => {
      if (name === 'power' && !powerAvailable) return;
      mode = name;
      syncModeButtons();
      render();
    });
  }
  if (svg && typeof svg.addEventListener === 'function') {
    const clearHover = () => {
      const old = svg.querySelector?.('.chart-crosshair');
      old?.remove?.();
      if (tooltip) tooltip.hidden = true;
    };
    const handlePointer = event => {
      if (!hoverState || !tooltip) return;
      const rect = svg.getBoundingClientRect();
      if (!rect || !rect.width) return;
      const clientX = event.touches ? event.touches[0]?.clientX : event.clientX;
      if (!Number.isFinite(clientX)) return;
      const relX = ((clientX - rect.left) / rect.width) * hoverState.width;
      let nearest = null;
      let bestDist = Infinity;
      for (const pt of hoverState.points) {
        const px = hoverState.x(pt.at);
        const dist = Math.abs(px - relX);
        if (dist < bestDist) {
          bestDist = dist;
          nearest = pt;
        }
      }
      if (!nearest) {
        clearHover();
        return;
      }
      const old = svg.querySelector?.('.chart-crosshair');
      old?.remove?.();
      const px = hoverState.x(nearest.at);
      svg.append(svgNode('line', {
        x1: px.toFixed(1), x2: px.toFixed(1),
        y1: hoverState.top, y2: hoverState.bottom,
        class: 'chart-crosshair'
      }));
      const parts = [
        formatStamp(nearest.at, hoverState.includeDate),
        `${displayValue(hoverState.mode === 'power' ? Math.round(nearest.value) : nearest.value)} ${hoverState.unit || ''}`.trim()
      ];
      if (hoverState.mode === 'power' && Number.isFinite(nearest.jPerKsol) && nearest.jPerKsol > 0) {
        parts.push(`${displayValue(Number(nearest.jPerKsol.toFixed(1)))} ${t('unitJPerKsol')}`);
      }
      tooltip.textContent = parts.join(' · ');
      tooltip.hidden = false;
    };
    svg.addEventListener('mousemove', handlePointer);
    svg.addEventListener('touchmove', handlePointer);
    svg.addEventListener('mouseleave', clearHover);
  }
  syncModeButtons();
  if (historyWindow) {
    if (historyWindow.tagName === 'SELECT') {
      historyWindow.addEventListener('change', () => setWindow(historyWindow.value, true));
    } else {
      for (const btn of historyWindow.querySelectorAll('[data-history-window]')) {
        btn.addEventListener('click', () => setWindow(btn.dataset.historyWindow, true));
      }
      syncWindowButtons();
    }
  }
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(() => { if (svg.getBoundingClientRect().width) render(); }).observe(svg.parentElement);
  }

  return {
    update,
    render,
    ingestTelemetryHistory,
    setTelemetryModuleUnavailable,
    setPowerAvailable,
    getMode: () => mode,
    getWindow: () => activeWindow,
    setWindow
  };
})();
