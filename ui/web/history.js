// The graph uses the web-r100 Summary chart and the platform's observation timestamps.
const overviewHistory = (() => {
  const metricIds = { temperature: 'max-chip-temperature', rate: 'hashrate' };
  const colors = { temperature: '#72dfb8', rate: '#67a8e5' };
  const series = { temperature: [], rate: [] };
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

  function svgNode(name, attributes, value) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', name);
    for (const [key, attribute] of Object.entries(attributes)) node.setAttribute(key, attribute);
    if (value !== undefined) node.textContent = value;
    return node;
  }

  function plotLine(points, unit, x, y) {
    const color = colors[mode];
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
    if (!received) return;
    const points = series[mode];
    const latest = points.at(-1);
    const last = Math.max(Date.now(), latest?.at ?? 0);
    const first = last - (Number(historyWindow.value) || 15) * minute;
    const visible = points.filter(point => point.at >= first);
    const unit = visible.at(-1)?.unit;
    const values = visible.filter(point => point.unit === unit).map(point => point.value);
    const name = t(mode === 'temperature' ? 'chipTemperature' : 'hashrate');
    text('chart-subtitle', t(mode === 'temperature' ? 'historyTemperature' : 'historyHashrate'));

    svg.replaceChildren();
    const legend = $('chart-legend');
    legend.replaceChildren();
    if (unit) {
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
    const earliest = visible.find(point => point.unit === unit);
    if (!earliest) svg.append(svgNode('text', { x: width / 2, y: height / 2,
      'text-anchor': 'middle', class: 'chart-empty' }, t('historyEmpty')));
    plotLine(visible, unit, x, y);

    const range = t('historyTimeRange', { start: timeFormat.format(first), end: timeFormat.format(last) });
    const coverage = earliest && earliest.at - first > minute
      ? ` · ${t('historyCoverage', { time: timeFormat.format(earliest.at) })}` : '';
    const status = failed ? ` · ${t(earliest ? 'historyLastKnown' : 'historyUnavailable')}` : '';
    text('history-range', range + coverage + status);
    text('history-summary', earliest ? t('historyLatestValue', {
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

  return { update, render };
})();
