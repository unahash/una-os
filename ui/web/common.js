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
