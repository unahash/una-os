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

function boardEmptyMessage() {
  return t(boardModel?.adapter?.name ? 'noBoardData' : 'connectBoards');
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
  cards.replaceChildren();
  for (const board of boards) {
    const card = element('article', 'board-card');
    card.dataset.board = board.id;
    const header = element('header');
    const title = element('div', 'board-name');
    title.append(icon('chip'), element('span', '', board.label));
    header.append(title, element('span', 'tag', t('chipCount', { count: displayValue(board.chips.length) })));
    card.append(header);

    for (const field of schema.fields) {
      const row = element('div', 'board-quick-chip');
      const value = fieldValue(board.values, field.id);
      row.append(element('span', '', field.label), element('strong', '', displayValue(value)),
        element('span', '', value === null ? '' : field.unit));
      card.append(row);
    }
    cards.append(card);
  }
}

function renderBoardTable() {
  const selected = boardFilter.value;
  const boards = boardModel.boards.filter(board => !selected || board.id === selected);
  const chips = boards.flatMap(board => board.chips.map(chip => ({ board, chip })));
  const fields = boardModel.schema.chipFields;
  const last = Math.max(0, Math.ceil(chips.length / boardPageSize) - 1);
  boardPage = Math.min(boardPage, last);
  const start = boardPage * boardPageSize;
  const end = Math.min(start + boardPageSize, chips.length);
  chipTable.replaceChildren(...chips.slice(start, end).map(({ board, chip }) => {
    const row = element('tr');
    row.dataset.chip = chip.id;
    const name = element('th', '', `${board.label} / ${chip.label}`);
    name.scope = 'row';
    row.append(name);
    for (const field of fields) {
      const value = fieldValue(chip.values, field.id);
      const display = displayValue(value);
      row.append(element('td', '', value !== null && field.unit ? `${display} ${field.unit}` : display));
    }
    return row;
  }));
  if (!chips.length) tableMessage(chipTable, fields.length + 1, t('noChipData'));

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
    chipTable.replaceChildren();
    return;
  }

  text('board-device-name', adapter);
  text('board-device-count', t('boardCount', { count }));
  const key = JSON.stringify([data.adapter.id, data.schema.chipFields, boards.map(board => [board.id, board.label])]);
  if (key !== boardTopologyKey) {
    boardTopologyKey = key;
    const selected = boardFilter.value;
    boardFilter.replaceChildren(new Option(t('allBoards'), ''), ...boards.map(board => new Option(board.label, board.id)));
    boardFilter.value = boards.some(board => board.id === selected) ? selected : '';
    boardPage = 0;
    const headings = [t('boardChip'), ...data.schema.chipFields.map(field => field.label)];
    $('chip-table-heading').replaceChildren(...headings.map(label => {
      const cell = element('th', '', label);
      cell.scope = 'col';
      return cell;
    }));
  }
  renderBoardTable();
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
