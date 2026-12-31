// The graph uses the web-r100 Summary chart and the platform's observation timestamps.
const overviewHistory = (() => {
  const metricIds = { temperature: 'max-chip-temperature', rate: 'hashrate' };
  const colors = { temperature: '#72dfb8', rate: '#67a8e5' };
  const boardColors = ['#72dfb8', '#67a8e5', '#f0b86e'];
  const series = { temperature: [], rate: [] };
  const boardTemps = [[], [], []];
  const interrupted = { temperature: false, rate: false };
  const historyWindow = $('history-window');
  const svg = $('history-chart');
  const timeFormat = new Intl.DateTimeFormat(uiLocale, { hour: '2-digit', minute: '2-digit' });
  const axisFormat = new Intl.NumberFormat(uiLocale, { maximumSignificantDigits: 3 });
  const observationStamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i;
  const minute = 60_000;
  const maximumSamples = 1024;
  let mode = 'temperature';
  let failed = false;
  let received = false;
  let telemetryModuleDisabled = false;

  function svgNode(name, attributes, value) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', name);
    for (const [key, attribute] of Object.entries(attributes)) node.setAttribute(key, attribute);
    if (value !== undefined) node.textContent = value;
    return node;
  }

  function plotLine(points, unit, x, y, colorOverride) {
    const color = colorOverride || colors[mode];
    let path = '', previous, isolated;
    function marker(point) {
      svg.append(svgNode('circle', { cx: x(point.at), cy: y(point.value), r: 3,
        fill: color, stroke: 'var(--theme-surface, #131d24)', 'stroke-width': 2 }));
    }
    for (const point of points) {
      if (point.unit !== unit) continue;
      const continued = previous && point.connected && previous.at === point.previous;
      if (isolated && !continued) marker(previous);
      path += `${continued ? 'L' : 'M'}${x(point.at).toFixed(1)},${y(point.value).toFixed(1)} `;
      previous = point;
      isolated = !continued;
    }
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
    const first = last - (Number(historyWindow.value) || 15) * minute;

    const visibleBoards = mode === 'temperature'
      ? boardTemps.map(arr => arr.filter(point => point.at >= first))
      : [[], [], []];
    const useMultiBoard = mode === 'temperature' && visibleBoards.some(arr => arr.length > 0);

    const visible = points.filter(point => point.at >= first);
    const unit = useMultiBoard ? '°C' : visible.at(-1)?.unit;
    const values = useMultiBoard
      ? visibleBoards.flatMap(arr => arr.map(point => point.value))
      : visible.filter(point => point.unit === unit).map(point => point.value);
    const name = t(mode === 'temperature' ? 'chipTemperature' : 'hashrate');
    text('chart-subtitle', t(mode === 'temperature' ? 'historyTemperature' : 'historyHashrate'));

    svg.replaceChildren();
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
      label.append(dot, element('bdi', '', `${name} · ${unit}`));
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
        class: 'chart-label' }, timeFormat.format(value)));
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
      plotLine(visible, unit, x, y);
    }

    const range = t('historyTimeRange', { start: timeFormat.format(first), end: timeFormat.format(last) });
    const coverage = earliest && earliest.at - first > minute
      ? ` · ${t('historyCoverage', { time: timeFormat.format(earliest.at) })}` : '';
    const status = failed ? ` · ${t(earliest ? 'historyLastKnown' : 'historyUnavailable')}` : '';
    text('history-range', range + coverage + status);
    text('history-summary', earliest && latest ? t('historyLatestValue', {
      value: displayValue(latest.value), unit, time: timeFormat.format(latest.at)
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
      if (!widget || !unit || !Number.isFinite(metric.value) || !Number.isFinite(at)
          || at > now + minute || at < now - 60 * minute) {
        interrupted[name] = true;
        continue;
      }

      const points = series[name];
      const previous = points.at(-1);
      if (previous && at <= previous.at) continue;
      const origin = JSON.stringify([widget.source.kind, widget.source.id, widget.id]);
      points.push({ at, value: metric.value, unit, origin, previous: previous?.at,
        connected: Boolean(previous && !interrupted[name] && previous.unit === unit
          && previous.origin === origin && at - previous.at <= minute) });
      interrupted[name] = false;
      while (points.length > maximumSamples || points[0].at < now - 60 * minute) points.shift();
    }
    render();
  }

  function mergeTargetSeries(existing, incoming, unit) {
    if (!incoming.length) return existing;
    const now = Date.now();
    const cutoff = now - 60 * minute;
    const byTime = new Map();
    for (const pt of existing) {
      if (pt.at >= cutoff && pt.at <= now + minute) byTime.set(pt.at, pt);
    }
    for (const pt of incoming) {
      if (pt.at >= cutoff && pt.at <= now + minute && Number.isFinite(pt.value)) {
        byTime.set(pt.at, { at: pt.at, value: pt.value, unit, origin: 'telemetry-history' });
      }
    }
    const sorted = [...byTime.values()].sort((a, b) => a.at - b.at);
    const trimmed = sorted.length > maximumSamples ? sorted.slice(sorted.length - maximumSamples) : sorted;
    let prev;
    for (const pt of trimmed) {
      pt.previous = prev?.at;
      pt.connected = Boolean(prev && prev.unit === pt.unit && pt.at - prev.at <= 3 * minute);
      prev = pt;
    }
    return trimmed;
  }

  function ingestTelemetryHistory(payload) {
    const samples = Array.isArray(payload) ? payload
      : Array.isArray(payload?.local_history) ? payload.local_history : [];
    if (!samples.length) return;
    const temps = [];
    const perBoard = [[], [], []];
    const rawRates = [];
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
      if (sample.hashrate_sol_s !== null && sample.hashrate_sol_s !== undefined && Number.isFinite(Number(sample.hashrate_sol_s))) {
        const val = Number(sample.hashrate_sol_s);
        if (val > maxRate) maxRate = val;
        rawRates.push({ at, value: val });
      }
    }
    const useKSol = maxRate >= 1000;
    const rates = useKSol
      ? rawRates.map(pt => ({ at: pt.at, value: Math.round(pt.value / 100) / 10 }))
      : rawRates;
    const rateUnit = useKSol ? 'kSol/s' : 'Sol/s';
    if (temps.length || rates.length || perBoard.some(arr => arr.length)) {
      received = true;
      series.temperature = mergeTargetSeries(series.temperature, temps, '°C');
      series.rate = mergeTargetSeries(series.rate, rates, rateUnit);
      for (let b = 0; b < 3; b++) {
        boardTemps[b] = mergeTargetSeries(boardTemps[b], perBoard[b], '°C');
      }
      interrupted.temperature = false;
      interrupted.rate = false;
      render();
    }
  }

  function setTelemetryModuleUnavailable(disabled) {
    telemetryModuleDisabled = Boolean(disabled);
    const moduleNote = $('history-module-note');
    if (moduleNote) moduleNote.hidden = !telemetryModuleDisabled;
  }

  for (const name of Object.keys(metricIds)) {
    $(`chart-${name}`).addEventListener('click', () => {
      mode = name;
      for (const key of Object.keys(metricIds)) {
        const button = $(`chart-${key}`);
        button.classList.toggle('active', key === mode);
        button.setAttribute('aria-pressed', String(key === mode));
      }
      render();
    });
  }
  historyWindow.addEventListener('change', render);
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(() => { if (svg.getBoundingClientRect().width) render(); }).observe(svg.parentElement);
  }

  return { update, render, ingestTelemetryHistory, setTelemetryModuleUnavailable };
})();
