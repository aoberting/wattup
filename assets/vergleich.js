'use strict';

/* Seite Fahrzeugvergleich. Import, Rechenregeln und Diagramme kommen aus app.js. */

const COMPARE_KEY = 'ev-stats.vergleich';
const MIN_SHARED_CELLS = 3;
const NEUTRAL = [56, 52, 70];
const POLES = { a: [164, 141, 255], b: [236, 122, 163] }; // Farbe des sparsameren Fahrzeugs

const slots = {
  a: { id: 'a', number: 1, name: '', capacity: NaN, result: null, version: 0 },
  b: { id: 'b', number: 2, name: '', capacity: NaN, result: null, version: 0 },
};
const LENGTHS = [
  { name: 'unter 10 km', has: x => x < 10 },
  { name: '10 bis unter 50 km', has: x => x >= 10 && x < 50 },
  { name: 'ab 50 km', has: x => x >= 50 },
];
const nameOf = slot => slot.name || `Fahrzeug\u00a0${slot.number}`;

/* ---------- Vergleichsrechnung ---------- */

/**
 * Vergleicht nur Felder, die beide Fahrzeuge gedeckt haben. Jedes Feld zählt für beide
 * mit derselben Strecke, damit Unterschiede bei Wetter und Tempo nicht ins Ergebnis eingehen.
 */
function compareCells(a, b, include = () => true) {
  const sum = { weight: 0, useA: 0, useB: 0, kmA: 0, kmB: 0, count: 0 };
  for (const [key, cellA] of a.cells) {
    const cellB = b.cells.get(key);
    if (!cellB || !isCovered(cellA) || !isCovered(cellB) || !include(cellA)) continue;
    const weight = km(cellA) + km(cellB);
    sum.weight += weight;
    sum.useA += consumption(cellA) * weight;
    sum.useB += consumption(cellB) * weight;
    sum.kmA += km(cellA);
    sum.kmB += km(cellB);
    sum.count++;
  }
  const a100 = sum.useA / sum.weight, b100 = sum.useB / sum.weight;
  return { a: a100, b: b100, change: (b100 / a100 - 1) * 100, count: sum.count, shareA: sum.kmA / km(a.total) * 100, shareB: sum.kmB / km(b.total) * 100 };
}

function steps(values, step) {
  const list = [];
  if (values.length) for (let x = Math.min(...values); x <= Math.max(...values); x += step) list.push(x);
  return list;
}

/* ---------- Darstellung ---------- */

function render() {
  for (const slot of Object.values(slots)) renderSlot(slot);
  const missing = Object.values(slots).filter(s => !s.result);
  $('waiting').hidden = missing.length === 0;
  $('results').hidden = missing.length > 0;
  $('kind').hidden = true;
  hideTooltip();
  if (missing.length) {
    $('waiting').textContent = `Lade die Fahrten für ${missing.map(nameOf).join(' und ')}, dann erscheint hier der Vergleich.`;
    return;
  }
  const { a, b } = slots;
  const fair = compareCells(a.result, b.result);
  renderKind(a, b);
  renderVerdict(a, b, fair);
  renderTable(a, b, fair);
  renderDiff(a, b);
  renderLines(a, b);
  renderLengths(a, b);
}

function renderSlot(slot) {
  $(`${slot.id}-title`).textContent = nameOf(slot);
  if (!slot.result) return;
  const { first, last, tripCount, demo } = slot.result;
  const trips = `${fmt(tripCount)} ${tripCount === 1 ? 'Fahrt' : 'Fahrten'}, ${formatDate(first)} bis ${formatDate(last)}`;
  const origin = demo ? 'enthält simulierte Demodaten' : slot.example ? 'Beispieldaten der Seite' : slot.source;
  $(`${slot.id}-info`).textContent = `${trips} (${origin})`;
}

function renderKind(a, b) {
  const both = [a, b].map(s => s.result);
  const mixed = both[0].summary !== both[1].summary;
  $('kind').hidden = !both.some(r => r.summary);
  $('kind').replaceChildren(
    el('strong', '', 'Fahrtmittelwerte'),
    mixed
      ? ' Eine Datei enthält Mittelwerte je Fahrt, die andere fortlaufende Messwerte. Tempo bedeutet dort Unterschiedliches, der Vergleich ist deshalb nur grob.'
      : ` Jede Fahrt zählt mit ihrem Durchschnitt. „Gleiches Tempo“ heißt hier gleiches mittleres Tempo der Fahrt.${both.some(r => r.trips.some(t => t.samples[0].weather)) ? ' Die Temperatur stammt aus Wetterdaten.' : ''}`,
  );
}

const moreOrLess = x => (Math.abs(x) < 0.5 ? 'gleich viel wie' : `${fmt(Math.abs(x))} % ${x > 0 ? 'mehr' : 'weniger'} als`);

function renderVerdict(a, b, fair) {
  const raw = (consumption(b.result.total) / consumption(a.result.total) - 1) * 100;
  const average = `Im Durchschnitt aller Fahrten ${Math.abs(raw) < 0.5 ? 'ist der Verbrauch gleich hoch' : `sind es ${fmt(Math.abs(raw))} % ${raw > 0 ? 'mehr' : 'weniger'} für ${nameOf(b)}`}.`;
  if (fair.count < MIN_SHARED_CELLS) {
    $('verdict').textContent = 'Die Fahrten überschneiden sich zu wenig für einen fairen Vergleich.';
    $('verdict-note').textContent = `Gemeinsam gedeckt: ${fmt(fair.count)} ${fair.count === 1 ? 'Feld' : 'Felder'}, nötig sind ${MIN_SHARED_CELLS}. ${average} Tempo und Wetter sind dabei nicht berücksichtigt.`;
    return;
  }
  $('verdict').textContent = `${nameOf(b)} verbraucht ${moreOrLess(fair.change)} ${nameOf(a)}.`;
  $('verdict-note').textContent = `Bei gleichem Tempo und gleicher Temperatur, aus ${fmt(fair.count)} gemeinsamen Feldern. Sie decken ${fmt(fair.shareA)} % der Strecke von ${nameOf(a)} und ${fmt(fair.shareB)} % von ${nameOf(b)}. ${average}`;
}

const signed = (x, digits) => {
  const text = fmt(x, digits);
  return x > 0 && /[1-9]/.test(text) ? `+${text}` : text;
};

/** Kurze Fahrten kosten je Kilometer mehr, vor allem im Winter. Deshalb zusätzlich nach Länge getrennt. */
function renderLengths(a, b) {
  const rows = LENGTHS.map(({ name, has }) => {
    const [x, y] = [a, b].map(s => evaluate(s.result.trips.filter(t => has(km(t.sum)))));
    const fair = compareCells(x, y);
    const enough = fair.count >= MIN_SHARED_CELLS;
    return [name, `${fmt(x.tripCount)} / ${fmt(y.tripCount)}`, ...(enough ? [fmt(fair.a, 1), fmt(fair.b, 1), `${signed(fair.change, 0)} %`] : ['–', '–', 'zu wenig Daten'])];
  });
  fillTable($('length-table'), ['Länge', 'Fahrten', nameOf(a), nameOf(b), 'Unterschied'], rows);
}

function renderTable(a, b, fair) {
  const line = (label, x, y, digits) => [label, fmt(x, digits), fmt(y, digits), signed(y - x, digits)];
  const each = (label, value, digits) => line(label, value(a.result), value(b.result), digits);
  const enough = fair.count >= MIN_SHARED_CELLS;
  const range = (slot, use) => (enough ? slot.capacity / use * 100 : NaN);
  const table = $('compare-table');
  fillTable(table, ['', nameOf(a), nameOf(b), 'Differenz'], [
    ['Gleiche Bedingungen', '', '', ''],
    line('Verbrauch in kWh/100 km', enough ? fair.a : NaN, enough ? fair.b : NaN, 1),
    line('Reichweite in km', range(a, fair.a), range(b, fair.b), 0),
    ['Alle Fahrten', '', '', ''],
    each('Fahrten', r => r.tripCount, 0),
    each('Strecke in km', r => km(r.total), 0),
    each('Verbrauch in kWh/100 km', r => consumption(r.total), 1),
    each('Mittleres Tempo in km/h', r => r.total.speedSeconds / r.total.seconds, 0),
    each('Mittlere Temperatur in °C', r => meanTemp(r.total), 1),
  ]);
  for (const i of [0, 3]) table.tBodies[0].rows[i].className = 'group';
  const unknown = [a, b].filter(s => !Number.isFinite(s.capacity));
  if (unknown.length) {
    const caption = el('caption', 'note', `Für die Reichweite fehlt die nutzbare Batteriekapazität von ${unknown.map(nameOf).join(' und ')}.`);
    caption.style.captionSide = 'bottom';
    caption.style.paddingTop = '10px';
    table.prepend(caption);
  }
}

function renderDiff(a, b) {
  const inCells = r => [...r.cells.values()].filter(c => c.v >= SPEED_START);
  const all = [...inCells(a.result), ...inCells(b.result)];
  const speeds = steps(all.map(c => c.v), SPEED_STEP);
  const temps = steps(all.map(c => c.t), TEMP_STEP).reverse(); // warm oben
  const change = (x, y) => (consumption(y) / consumption(x) - 1) * 100;
  const pair = (v, t) => [a, b].map(s => s.result.cells.get(`${v}|${t}`));
  const covered = ([x, y]) => Boolean(x && y && isCovered(x) && isCovered(y));

  const changes = speeds.flatMap(v => temps.map(t => pair(v, t))).filter(covered).map(([x, y]) => Math.abs(change(x, y)));
  const limit = Math.max(10, Math.ceil(Math.max(0, ...changes) / 10) * 10);
  $('diff-subtitle').textContent = `Verbrauch von ${nameOf(b)} gegenüber ${nameOf(a)} in Prozent`;
  $('scale-a').textContent = `${nameOf(a)} sparsamer (+${limit} %)`;
  $('scale-b').textContent = `${nameOf(b)} sparsamer (\u2212${limit} %)`;

  const body = el('tbody');
  temps.forEach((t, row) => {
    const tr = el('tr'), th = el('th', '', `${span(t, TEMP_STEP)} °C`);
    th.scope = 'row';
    tr.append(th);
    speeds.forEach((v, col) => {
      const cells = pair(v, t), td = el('td');
      const where = `${span(v, SPEED_STEP)} km/h, ${span(t, TEMP_STEP)} °C`;
      const amounts = [a, b].map((s, i) => {
        const c = cells[i];
        return `${nameOf(s)}: ${!c ? 'keine Messung' : isCovered(c) ? `${fmt(consumption(c), 1)} kWh/100 km` : 'zu wenig Daten'}${c ? `, ${fmt(km(c))} km` : ''}`;
      });
      let title = 'Kein Vergleich';
      if (covered(cells)) {
        const x = change(...cells);
        const pole = x > 0 ? POLES.a : POLES.b, part = Math.min(1, Math.abs(x) / limit);
        const color = NEUTRAL.map((c, i) => Math.round(c + (pole[i] - c) * part));
        td.textContent = signed(x, 0);
        td.style.background = `rgb(${color.join(' ')})`;
        td.style.color = luminance(color) > 0.18 ? '#0d0a16' : '#fff';
        title = Math.abs(x) < 0.5 ? 'Gleich hoher Verbrauch' : `${nameOf(b)}: ${fmt(Math.abs(x))} % ${x > 0 ? 'mehr' : 'weniger'}`;
      } else td.className = cells.some(Boolean) ? 'thin' : 'none';
      td.setAttribute('role', 'gridcell');
      td.setAttribute('aria-label', [where, title, ...amounts].join('. '));
      td.tabIndex = row || col ? -1 : 0;
      td.dataset.row = row;
      td.dataset.col = col;
      td.info = [title, where, ...amounts];
      tr.append(td);
    });
    body.append(tr);
  });
  const foot = el('tfoot'), tr = el('tr'), corner = el('th', '', 'km/h');
  tr.append(corner, ...speeds.map(v => {
    const th = el('th', '', `${v}\u2013${v + SPEED_STEP}`);
    th.scope = 'col';
    return th;
  }));
  foot.append(tr);
  $('diff').replaceChildren(body, foot);
}

function renderLines(a, b) {
  const shared = [...a.result.cells].filter(([key, c]) => isCovered(c) && b.result.cells.has(key) && isCovered(b.result.cells.get(key))).map(([, c]) => c);
  for (const { id, axis, step, unit, label } of [
    { id: 'speed', axis: 'v', step: SPEED_STEP, unit: 'km/h', label: 'Verbrauch über Geschwindigkeit' },
    { id: 'temp', axis: 't', step: TEMP_STEP, unit: '°C', label: 'Verbrauch über Außentemperatur' },
  ]) {
    const places = steps(shared.map(c => c[axis]), step);
    const values = places.map(x => compareCells(a.result, b.result, c => c[axis] === x));
    drawSpeedLines({
      host: $(`${id}-chart`), legend: $(`${id}-legend`), table: $(`${id}-table`), label, speeds: places, unit, step,
      series: [a, b].map(s => ({ key: `vehicle-${s.id}`, name: nameOf(s), label: nameOf(s), values: values.map(x => x[s.id]) })),
    });
  }
}

/* ---------- Import ---------- */

function loadSlot(slot, files, published = false) {
  $('messages').replaceChildren();
  let loaded;
  try {
    loaded = files.map(({ name, text }) => ({ name, ...readFile(text, name) }));
  } catch (error) {
    if (!(error instanceof ImportError)) throw error;
    addMessage('error', error.message, error.details);
    return;
  }
  if (loaded.some(f => f.summary !== loaded[0].summary)) {
    addMessage('error', 'Die Dateien wurden nicht geladen.', ['Fahrtmittelwerte und fortlaufende Messwerte lassen sich nicht für ein Fahrzeug mischen.']);
    return;
  }
  const samples = loaded.flatMap(f => f.samples);
  const { trips } = loaded[0].summary ? buildSummaryTrips(samples) : buildTrips(samples);
  Object.assign(slot, { result: evaluate(trips), source: loaded.map(f => f.name).join(', '), example: published });

  for (const f of loaded) {
    if (f.privateColumns.length) addMessage('warning', `${f.name} enthält private Angaben: ${f.privateColumns.join(', ')}.`, ['Die Spalten werden nicht ausgewertet. Lege diese Datei nicht in data/ ab, denn die Seite ist in der Regel öffentlich.']);
    const skipped = describeSkipped(f.skipped);
    if (skipped) addMessage('warning', `${f.name}: Zeilen wurden übersprungen.`, [skipped]);
  }
  const { withoutTemp } = slot.result;
  if (withoutTemp) addMessage('warning', `${nameOf(slot)}: Bei ${fmt(withoutTemp)} Fahrten fehlt die Außentemperatur.`, ['Sie zählen nur in „Alle Fahrten“, nicht im Vergleich unter gleichen Bedingungen.']);
  render();
}

async function openFiles(slot, fileList) {
  const version = ++slot.version;
  const files = await Promise.all([...fileList].map(async f => ({ name: f.name, text: decodeText(await f.arrayBuffer()) })));
  if (files.length && version === slot.version) loadSlot(slot, files);
}

async function loadExample() {
  const slot = slots.a;
  try {
    const response = await fetch(START_FILE);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const text = decodeText(await response.arrayBuffer());
    if (!slot.version) loadSlot(slot, [{ name: 'fahrten.csv', text }], true);
  } catch {
    if (!slot.version) addMessage('error', 'Die Startdaten konnten nicht geladen werden.', ['Lade für beide Fahrzeuge eine CSV.']);
  }
}

/* ---------- Ablauf ---------- */

function loadNames() {
  loadVehicles();
  const active = activeVehicle();
  Object.assign(slots.a, { name: active === DEFAULT_VEHICLE ? '' : active.name, capacity: active.capacity });
  try {
    const saved = JSON.parse(localStorage.getItem(COMPARE_KEY));
    for (const slot of Object.values(slots)) {
      const { name, capacity } = saved[slot.id];
      if (typeof name === 'string') slot.name = name.slice(0, 40);
      slot.capacity = capacity >= 5 && capacity <= 300 ? capacity : NaN;
    }
  } catch { /* nichts gespeichert oder Speicher gesperrt */ }
}

function saveNames() {
  const values = Object.fromEntries(Object.values(slots).map(s => [s.id, { name: s.name, capacity: s.capacity }]));
  try { localStorage.setItem(COMPARE_KEY, JSON.stringify(values)); } catch { /* gilt dann nur bis zum Schließen */ }
}

function setUpSlot(slot) {
  const name = $(`${slot.id}-name`), capacity = $(`${slot.id}-capacity`), file = $(`${slot.id}-file`), card = $(`${slot.id}-card`);
  name.placeholder = `Fahrzeug ${slot.number}`;
  name.value = slot.name;
  capacity.value = Number.isFinite(slot.capacity) ? slot.capacity : '';
  name.addEventListener('input', () => { slot.name = name.value.trim(); saveNames(); render(); });
  capacity.addEventListener('input', () => {
    slot.capacity = capacity.validity.valid ? capacity.valueAsNumber : NaN;
    saveNames();
    render();
  });
  file.addEventListener('change', async () => {
    await openFiles(slot, file.files);
    file.value = ''; // dieselbe Datei erneut wählbar
  });
  card.addEventListener('dragover', () => card.classList.add('over'));
  card.addEventListener('dragleave', e => { if (!card.contains(e.relatedTarget)) card.classList.remove('over'); });
  card.addEventListener('drop', e => { card.classList.remove('over'); openFiles(slot, e.dataTransfer.files); });
}

function setUpDiff() {
  const table = $('diff');
  const show = td => {
    const [title, where, ...amounts] = td.info;
    $('tooltip').replaceChildren(el('strong', '', title), el('p', '', where), ...amounts.map(text => el('p', '', text)));
    $('tooltip').hidden = false;
    placeTooltip(td);
  };
  table.addEventListener('pointerover', e => { const td = e.target.closest('td'); if (td) show(td); else hideTooltip(); });
  table.addEventListener('pointerleave', hideTooltip);
  table.addEventListener('focusout', hideTooltip);
  table.addEventListener('focusin', e => {
    const td = e.target.closest('td');
    if (!td) return;
    table.querySelectorAll('td[tabindex="0"]').forEach(other => { other.tabIndex = -1; });
    td.tabIndex = 0;
    show(td);
  });
  table.addEventListener('keydown', e => {
    const td = e.target.closest('td');
    if (!td) return;
    if (e.key === 'Escape') { hideTooltip(); return; }
    const row = Number(td.dataset.row), col = Number(td.dataset.col);
    const target = {
      ArrowUp: [row - 1, col], ArrowDown: [row + 1, col], ArrowLeft: [row, col - 1], ArrowRight: [row, col + 1],
      Home: [row, 0], End: [row, td.parentNode.cells.length - 2],
    }[e.key];
    if (!target) return;
    e.preventDefault();
    const next = table.querySelector(`td[data-row="${target[0]}"][data-col="${target[1]}"]`);
    if (!next) return;
    next.focus({ preventScroll: true });
    next.scrollIntoView({ block: 'nearest', inline: 'center' });
    show(next);
  });
  $('diff-scroll').addEventListener('scroll', hideTooltip, { passive: true });
  window.addEventListener('scroll', hideTooltip, { passive: true });
}

loadNames();
for (const slot of Object.values(slots)) setUpSlot(slot);
setUpDiff();
// Neben einer Karte abgelegte Dateien sollen die Seite nicht verlassen.
for (const type of ['dragover', 'drop']) window.addEventListener(type, e => e.preventDefault());
let chartWidth = 0;
new ResizeObserver(() => {
  const now = $('speed-chart').clientWidth;
  if (now === chartWidth) return;
  chartWidth = now;
  if (now && slots.a.result && slots.b.result) renderLines(slots.a, slots.b);
}).observe($('speed-chart'));
render();
loadExample();
