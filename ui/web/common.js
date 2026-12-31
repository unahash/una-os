'use strict';
const $ = id => document.getElementById(id);
const text = (id, value) => { $(id).textContent = value; };
const messages = JSON.parse($('locale-messages').textContent);
const uiLocale = document.documentElement.lang;

function t(key, variables = {}) {
  return messages[key].replace(/\{(\w+)\}/g, (token, name) => variables[name] ?? token);
}

function element(tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value !== undefined) node.textContent = value;
  return node;
}
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS(svg.namespaceURI, 'use'); use.setAttribute('href', `#${name}`); svg.append(use); return svg;
}

function tableMessage(body, columns, message) {
  const row = element('tr');
  const cell = element('td', 'table-message', message);
  cell.colSpan = columns;
  row.append(cell);
  body.append(row);
}

const numberFormat = new Intl.NumberFormat(uiLocale, { maximumSignificantDigits: 15 });
function displayValue(value) {
  if (typeof value === 'number') return numberFormat.format(value);
  if (typeof value === 'boolean') return t(value ? 'booleanYes' : 'booleanNo');
  return value ?? '—';
}

function fieldValue(values, id) {
  return Object.hasOwn(values, id) ? values[id] : null;
}

function parseWarningCodes(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return parsed;
        if (parsed && typeof parsed === 'object') return [parsed];
      } catch {
        return null;
      }
    }
    return null;
  }
  if (raw && typeof raw === 'object' && raw.code) return [raw];
  return null;
}

function translateWarningCodeEntry(entry) {
  const code = typeof entry === 'string' ? entry.trim() : String(entry?.code ?? '').trim();
  if (!code) return null;
  const params = (entry && typeof entry === 'object' && entry.params && typeof entry.params === 'object')
    ? entry.params : (entry && typeof entry === 'object' ? entry : {});
  switch (code) {
    case 'output_below_peers': {
      const valid = params.valid ?? params.value;
      const median = params.median;
      if (valid != null && median != null && Number.isFinite(Number(valid)) && Number.isFinite(Number(median))) {
        return t('chipWarnBelowPeers', {
          valid: displayValue(Number(valid)),
          median: displayValue(Number(median))
        });
      }
      return t('chipWarnOutputLow');
    }
    case 'chip_temp_high': {
      const temp = params.temp_c ?? params.temp;
      if (temp != null && Number.isFinite(Number(temp))) {
        return t('chipWarnTempHighVal', { temp: displayValue(Number(temp)) });
      }
      return t('chipWarnTempHigh');
    }
    case 'board_temp_delta': {
      const delta = params.delta_c ?? params.delta;
      if (delta != null && Number.isFinite(Number(delta))) {
        return t('chipWarnTempDelta', { delta: displayValue(Number(delta)) });
      }
      return t('chipWarnTempDeltaGeneric');
    }
    case 'no_valid_solutions':
      return t('chipWarnNoSolutions');
    case 'fan_tach_cutoff':
      return t('alertFanTachCutoff');
    case 'elevated_hw_errors':
    case 'hw_errors':
      return null;
    default:
      if (typeof entry === 'object' && typeof entry?.message === 'string' && entry.message.trim()) {
        return translateRawWarningClause(entry.message);
      }
      return null;
  }
}

function translateRawWarningClause(clause) {
  const textVal = String(clause ?? '').trim();
  if (!textVal) return null;
  if (/^Elevated HW errors\b.*$/i.test(textVal)) return null;
  let match = /^Solution output below peers \((\d+) vs median (\d+)\)$/i.exec(textVal);
  if (match) {
    return t('chipWarnBelowPeers', {
      valid: displayValue(Number(match[1])),
      median: displayValue(Number(match[2]))
    });
  }
  if (/^Solution output below peers$/i.test(textVal)) {
    return t('chipWarnOutputLow');
  }
  match = /^Chip temperature high \(([\d.]+)\s*°?C\)$/i.exec(textVal);
  if (match) {
    return t('chipWarnTempHighVal', { temp: displayValue(Number(match[1])) });
  }
  if (/^Chip temperature high$/i.test(textVal)) {
    return t('chipWarnTempHigh');
  }
  match = /^Temperature delta \+?([\d.]+)\s*°?C.*$/i.exec(textVal);
  if (match) {
    return t('chipWarnTempDelta', { delta: displayValue(Number(match[1])) });
  }
  if (/^No valid solutions$/i.test(textVal)) {
    return t('chipWarnNoSolutions');
  }
  if (/^(?:Fan tach(?:ometer)? cutoff|Stopped by fan protection)\b.*$/i.test(textVal)) {
    return t('alertFanTachCutoff');
  }
  return textVal;
}

function hasWarningInput(warningCodes, rawWarning) {
  const parsed = parseWarningCodes(warningCodes);
  if (parsed && parsed.length > 0) return true;
  return typeof rawWarning === 'string' && rawWarning.trim().length > 0;
}

function localizeWarningReason(warningCodes, rawWarning) {
  const parsed = parseWarningCodes(warningCodes);
  const parts = [];
  const seen = new Set();
  const push = item => {
    if (!item || seen.has(item)) return;
    seen.add(item);
    parts.push(item);
  };
  if (parsed && parsed.length > 0) {
    for (const entry of parsed) push(translateWarningCodeEntry(entry));
    return parts.join('; ');
  }
  if (typeof rawWarning === 'string' && rawWarning.trim()) {
    for (const clause of rawWarning.split(';')) {
      push(translateRawWarningClause(clause));
    }
  }
  return parts.join('; ');
}
