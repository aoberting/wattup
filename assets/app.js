'use strict';

/* ---------- Rechenregeln ---------- */

const START_FILE = 'data/fahrten.csv';
const MAX_GAP_S = 120;            // längere Lücken zählen nicht
const NEW_TRIP_PAUSE_S = 600;     // ohne fahrt_id: neue Fahrt nach dieser Pause
const SPEED_STEP = 10;
const SPEED_START = 10;
const TEMP_STEP = 5;
const MIN_CELL_S = 180;
const MIN_CELL_KM = 1;
const MODEL_MIN = { speeds: 5, temps: 3, points: 200 };

/* ---------- Import: Spalten ---------- */

const COLUMNS = {
  trip: {
    label: 'fahrt_id', required: false,
    names: ['fahrtid', 'fahrt', 'fahrtnr', 'fahrtnummer', 'tripid', 'trip', 'tripnumber', 'driveid', 'sessionid', 'session'],
  },
  time: {
    label: 'zeitstempel', required: true,
    names: ['zeitstempel', 'zeit', 'zeitpunkt', 'datumzeit', 'datumuhrzeit', 'datum', 'timestamp', 'time', 'datetime', 'dateandtime', 'date', 'utc', 'timestamputc', 'zeitstempelutc'],
  },
  speed: {
    label: 'geschwindigkeit_kmh', required: true,
    names: ['geschwindigkeit', 'fahrgeschwindigkeit', 'fahrzeuggeschwindigkeit', 'tempo', 'speed', 'vehiclespeed', 'velocity', 'v'],
    units: { mph: x => x * 1.609344, mps: x => x * 3.6 },
    min: 0, max: 300,
  },
  temp: {
    label: 'aussentemperatur_c', required: true,
    names: ['aussentemperatur', 'umgebungstemperatur', 'temperatur', 'aussentemp', 'temp', 'outsidetemperature', 'outsidetemp', 'outdoortemperature', 'outdoortemp', 'ambienttemperature', 'ambienttemp', 'exteriortemperature', 'exteriortemp', 'temperature', 'tempoutside'],
    units: { f: x => (x - 32) / 1.8, fahrenheit: x => (x - 32) / 1.8 },
    min: -50, max: 60,
  },
  power: {
    label: 'leistung_kw', required: true,
    names: ['leistung', 'batterieleistung', 'akkuleistung', 'hvleistung', 'power', 'batterypower', 'hvpower', 'hvbatterypower', 'packpower'],
    units: { w: x => x / 1000 },
    min: -600, max: 1000,
  },
  soc: {
    label: 'soc_prozent', required: false,
    names: ['soc', 'ladestand', 'ladezustand', 'akkustand', 'batteriestand', 'stateofcharge', 'batterylevel', 'batterysoc'],
    min: 0, max: 100,
  },
};

const UNIT_WORDS = new Set(['kmh', 'kph', 'mph', 'mps', 'c', 'f', 'celsius', 'fahrenheit', 'grad', 'degc', 'degf', 'kw', 'w', 'prozent', 'percent', 'pct']);
const PRIVATE_WORDS = new Set(['gps', 'lat', 'lon', 'lng', 'long', 'latitude', 'longitude', 'breitengrad', 'laengengrad', 'position', 'koordinaten', 'coordinates', 'location', 'standort', 'adresse', 'address', 'kennzeichen', 'nummernschild', 'plate', 'licenseplate', 'licenceplate', 'vin', 'fin', 'fahrgestellnummer', 'startort', 'zielort']);

function headerWords(name) {
  return name.toLowerCase()
    .replace(/km\s*\/\s*h/g, 'kmh').replace(/m\s*\/\s*s/g, 'mps')
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
    .replace(/%/g, ' prozent ')
    .split(/[^a-z0-9]+/).filter(Boolean);
}

function splitUnit(name) {
  const words = headerWords(name);
  let unit = '';
  while (words.length > 1 && UNIT_WORDS.has(words[words.length - 1])) unit = words.pop();
  return { base: words.join(''), unit: unit.replace(/^deg/, '') };
}

function mapColumns(header) {
  const parsed = header.map(splitUnit);
  const map = {};
  for (const [key, def] of Object.entries(COLUMNS)) {
    // Reihenfolge der Namen entscheidet: "Außentemperatur" gewinnt gegen "Temperatur".
    for (const name of def.names) {
      const index = parsed.findIndex(p => p.base === name);
      if (index >= 0) {
        map[key] = { index, convert: (def.units && def.units[parsed[index].unit]) || (x => x) };
        break;
      }
    }
  }
  return map;
}

function privateColumns(header) {
  return header.filter(name => {
    const words = headerWords(name);
    return PRIVATE_WORDS.has(words.join('')) || words.some(w => PRIVATE_WORDS.has(w));
  });
}

/** Export mit einer Zeile je Fahrt statt fortlaufender Messwerte. */
function isTripSummary(header) {
  const all = header.map(h => headerWords(h).join(' '));
  const has = pattern => all.some(h => pattern.test(h));
  return has(/driving time|fahrzeit|fahrtdauer|duration/) && has(/distance|strecke|entfernung/) && has(/consumption|verbrauch/);
}

/* ---------- Import: CSV lesen ---------- */

class ImportError extends Error {
  constructor(title, details = []) {
    super(title);
    this.details = details;
  }
}

function decodeText(buffer) {
  const bytes = new Uint8Array(buffer);
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes); // ältere deutsche Excel-Exporte
  }
}

function detectDelimiter(text) {
  const counts = { ';': 0, '\t': 0, ',': 0 };
  let quoted = false;
  for (const ch of text) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && (ch === '\n' || ch === '\r')) break;
    else if (!quoted && ch in counts) counts[ch]++;
  }
  return Object.keys(counts).reduce((best, d) => (counts[d] > counts[best] ? d : best));
}

function parseCsv(input) {
  const text = input.replace(/^\uFEFF/, '').replace(/^\s*\n/, '');
  const delimiter = detectDelimiter(text);
  const rows = [];
  let row = [], field = '', quoted = false;
  const endRow = () => {
    row.push(field);
    if (row.some(f => f.trim() !== '')) rows.push(row);
    row = [];
    field = '';
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch !== '"') field += ch;
      else if (text[i + 1] === '"') { field += '"'; i++; }
      else quoted = false;
    } else if (ch === '"' && field.trim() === '') { quoted = true; field = ''; }
    else if (ch === delimiter) { row.push(field); field = ''; }
    else if (ch === '\n') endRow();
    else if (ch !== '\r') field += ch;
    else if (text[i + 1] !== '\n') endRow();
  }
  if (field !== '' || row.length) endRow();
  return rows;
}

/** Liest 12.5, 12,5, 1.234,5 und 1,234.5. Das letzte Trennzeichen ist das Dezimalzeichen. */
function parseNumber(raw) {
  let s = (raw ?? '').trim().replace(/[\s\u00a0\u202f]/g, '').replace(/^\u2212/, '-');
  const comma = s.lastIndexOf(','), dot = s.lastIndexOf('.');
  if (comma > dot) s = s.replace(/\./g, '').replace(',', '.');
  else if (comma >= 0) s = s.replace(/,/g, '');
  return /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(s) ? Number(s) : NaN;
}

/** Liefert { t, zoned } oder null. Zeiten ohne Zeitzone gelten unverändert als Ortszeit. */
function parseTime(raw) {
  const s = (raw ?? '').trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:[.,](\d+))?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i);
  let parts;
  if (m) parts = [m[1], m[2], m[3], m[4], m[5], m[6], m[7]];
  else {
    m = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2})(?:[.,](\d+))?)?$/);
    if (!m) return null;
    parts = [m[3], m[2], m[1], m[4], m[5], m[6], m[7]];
  }
  const [y, mo, d, h, mi, sec] = parts.slice(0, 6).map(p => Number(p || 0));
  const ms = Math.round(Number(`0.${parts[6] || 0}`) * 1000);
  const t = Date.UTC(y, mo - 1, d, h, mi, sec, ms);
  const check = new Date(t);
  if (h > 23 || mi > 59 || sec > 59 || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return null;
  const zone = m[8];
  if (!zone) return { t, zoned: false };
  if (/z/i.test(zone)) return { t, zoned: true };
  const offset = Number(zone.slice(1, 3)) * 60 + Number(zone.slice(-2));
  return { t: t - (zone[0] === '-' ? -1 : 1) * offset * 60000, zoned: true };
}

function readFile(text, fileName) {
  const rows = parseCsv(text);
  if (!rows.length) throw new ImportError(`${fileName} ist leer.`);
  const header = rows[0].map(h => h.trim());
  const columns = mapColumns(header);

  const missing = Object.entries(COLUMNS).filter(([key, def]) => def.required && !columns[key]).map(([, def]) => def.label);
  if (missing.length) {
    const details = [`Gefundene Spalten: ${header.filter(Boolean).join(', ') || 'keine'}`];
    if (isTripSummary(header)) {
      details.push('Die Datei enthält eine Zeile je Fahrt mit Mittelwerten. Das Kennfeld braucht fortlaufende Messwerte mit Temperatur und Leistung.');
    }
    throw new ImportError(`${fileName}: ${missing.length === 1 ? 'Es fehlt die Pflichtspalte' : 'Es fehlen die Pflichtspalten'} ${missing.join(', ')}.`, details);
  }

  const samples = [];
  const skipped = {};
  const skip = reason => { skipped[reason] = (skipped[reason] || 0) + 1; };

  for (const row of rows.slice(1)) {
    const time = parseTime(row[columns.time.index]);
    if (!time) { skip(COLUMNS.time.label); continue; }
    const sample = { t: time.t, zoned: time.zoned, trip: '' };
    let bad = null;
    for (const key of ['speed', 'temp', 'power']) {
      const { index, convert } = columns[key];
      const value = convert(parseNumber(row[index]));
      if (!(value >= COLUMNS[key].min && value <= COLUMNS[key].max)) { bad = COLUMNS[key].label; break; }
      sample[key] = value;
    }
    if (bad) { skip(bad); continue; }
    if (columns.soc) {
      const soc = parseNumber(row[columns.soc.index]);
      sample.soc = soc >= 0 && soc <= 100 ? soc : null;
    }
    if (columns.trip) sample.trip = (row[columns.trip.index] ?? '').trim();
    samples.push(sample);
  }

  if (!samples.length) {
    throw new ImportError(`${fileName} enthält keine gültige Messzeile.`, [describeSkipped(skipped)].filter(Boolean));
  }
  return { samples, skipped, privateColumns: privateColumns(header) };
}

function describeSkipped(skipped) {
  const parts = Object.entries(skipped).map(([label, n]) => `${label} (${fmt(n)})`);
  return parts.length ? `Ungültiger oder fehlender Wert in: ${parts.join(', ')}` : '';
}

/* ---------- Auswertung ---------- */

/** Ordnet Messwerte zu Fahrten und berechnet die Gültigkeitsdauer jedes Messwerts in Sekunden. */
function buildTrips(samples) {
  const seen = new Set();
  const unique = samples.filter(s => {
    const key = [s.trip, s.t, s.speed, s.temp, s.power].join('|');
    return !seen.has(key) && seen.add(key);
  });

  const groups = new Map();
  const unnamed = [];
  for (const s of unique) {
    if (!s.trip) unnamed.push(s);
    else if (groups.has(s.trip)) groups.get(s.trip).push(s);
    else groups.set(s.trip, [s]);
  }
  const trips = [...groups].map(([id, list]) => ({ id, samples: list.sort((a, b) => a.t - b.t) }));

  unnamed.sort((a, b) => a.t - b.t);
  let current = null, last = 0, number = 0;
  for (const s of unnamed) {
    if (!current || (s.t - last) / 1000 > NEW_TRIP_PAUSE_S) {
      do number++; while (groups.has(`Fahrt ${number}`));
      current = { id: `Fahrt ${number}`, samples: [] };
      trips.push(current);
    }
    current.samples.push(s);
    last = s.t;
  }

  let gaps = 0;
  for (const trip of trips) {
    trip.demo = trip.id.startsWith('DEMO-');
    trip.samples.forEach((s, i) => {
      const next = trip.samples[i + 1];
      s.dt = next ? (next.t - s.t) / 1000 : 0;
      if (s.dt > MAX_GAP_S) { s.dt = 0; gaps++; }
    });
  }
  trips.sort((a, b) => a.samples[0].t - b.samples[0].t);
  return { trips, gaps, duplicates: samples.length - unique.length };
}

/* Summen bleiben in kW·s und km/h·s. Der Faktor 3600 kürzt sich im Verbrauch heraus. */
const newSum = () => ({ modelSeconds: 0, seconds: 0, speedSeconds: 0, powerSeconds: 0, tempSeconds: 0 });

function addTo(sum, s) {
  sum.seconds += s.dt;
  sum.speedSeconds += s.speed * s.dt;
  sum.powerSeconds += s.power * s.dt;
  sum.tempSeconds += s.temp * s.dt;
}

const km = sum => sum.speedSeconds / 3600;
const kwh = sum => sum.powerSeconds / 3600;
const consumption = sum => (sum.speedSeconds > 0 ? sum.powerSeconds * 100 / sum.speedSeconds : NaN);
const isCovered = sum => sum.seconds >= MIN_CELL_S && km(sum) >= MIN_CELL_KM;

const cellKey = (speed, temp) => `${Math.floor(speed / SPEED_STEP) * SPEED_STEP}|${Math.floor(temp / TEMP_STEP) * TEMP_STEP}`;

function evaluate(trips) {
  const total = newSum(), below = newSum();
  const cells = new Map();
  let tempMin = Infinity, tempMax = -Infinity, first = null, last = null, points = 0, demo = 0;

  for (const trip of trips) {
    if (trip.demo) demo++;
    for (const s of trip.samples) {
      points++;
      if (!first || s.t < first.t) first = s;
      if (!last || s.t > last.t) last = s;
      if (!s.dt) continue;
      addTo(total, s);
      tempMin = Math.min(tempMin, s.temp);
      tempMax = Math.max(tempMax, s.temp);
      if (s.speed < SPEED_START) { addTo(below, s); continue; }
      const key = cellKey(s.speed, s.temp);
      if (!cells.has(key)) {
        const [v, t] = key.split('|').map(Number);
        cells.set(key, { v, t, ...newSum() });
      }
      addTo(cells.get(key), s);
    }
  }

  const list = [...cells.values()];
  const range = (values, step) => {
    const out = [];
    if (values.length) for (let x = Math.min(...values); x <= Math.max(...values); x += step) out.push(x);
    return out;
  };
  const speeds = list.length ? range([SPEED_START, ...list.map(c => c.v)], SPEED_STEP) : [];
  const temps = range(list.map(c => c.t), TEMP_STEP).reverse(); // warm oben
  return { total, below, cells, speeds, temps, tempMin, tempMax, first, last, points, demo, tripCount: trips.length, model: buildModel(trips, cells) };
}

/* ---------- Modell ---------- */

const airDensity = temp => 353.05 / (temp + 273.15); // kg/m³ bei Normaldruck

/** Terme von P = c0 + c1·v + c2·v³·ρ(T) + c3·max(0, 20−T) + c4·max(0, T−22). v³ in Mio. für stabile Zahlen. */
const modelTerms = (v, temp) => [1, v, v ** 3 * airDensity(temp) / 1e6, Math.max(0, 20 - temp), Math.max(0, temp - 22)];

/** Leistungsanteile in kW. */
const modelParts = (model, v, temp) => modelTerms(v, temp).map((x, i) => x * model.coefficients[i]);
const modelPower = (model, v, temp) => modelParts(model, v, temp).reduce((a, b) => a + b, 0);

/** Löst A·x = b mit Pivotsuche. Liefert null, wenn die Daten die Terme nicht trennen können. */
function solve(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let pivot = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[pivot][c])) pivot = r;
    if (Math.abs(M[pivot][c]) < 1e-9) return null;
    [M[c], M[pivot]] = [M[pivot], M[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((row, i) => row[n] / row[i]);
}

/**
 * Kleinste Quadrate, gewichtet nach Dauer, alle Koeffizienten ≥ 0.
 * Bei fünf Termen lassen sich alle 31 Teilmengen prüfen. Die beste zulässige ist das exakte Optimum.
 */
function fitCoefficients(samples) {
  const n = 5;
  const XX = Array.from({ length: n }, () => new Array(n).fill(0));
  const Xy = new Array(n).fill(0);
  for (const s of samples) {
    const x = modelTerms(s.speed, s.temp);
    for (let i = 0; i < n; i++) {
      Xy[i] += s.dt * x[i] * s.power;
      for (let j = 0; j < n; j++) XX[i][j] += s.dt * x[i] * x[j];
    }
  }
  const scale = XX.map((row, i) => Math.sqrt(row[i]));
  let best = null, bestGain = 0;
  for (let mask = 1; mask < 1 << n; mask++) {
    const use = [...Array(n).keys()].filter(i => mask >> i & 1);
    if (use.some(i => scale[i] === 0)) continue;
    const y = use.map(i => Xy[i] / scale[i]);
    const x = solve(use.map(i => use.map(j => XX[i][j] / scale[i] / scale[j])), y);
    if (!x || x.some(c => c < 0)) continue;
    const gain = x.reduce((sum, c, k) => sum + c * y[k], 0); // erklärter Anteil der Quadratsumme
    if (gain > bestGain) {
      bestGain = gain;
      best = new Array(n).fill(0);
      use.forEach((i, k) => { best[i] = x[k] / scale[i]; });
    }
  }
  return best;
}

/** Liefert { coefficients, deviation, share } oder { reason }. */
function buildModel(trips, cells) {
  const samples = trips.flatMap(trip => trip.samples).filter(s => s.dt > 0);
  const bySpeed = new Map(), byTemp = new Map();
  for (const cell of cells.values()) {
    for (const [map, key] of [[bySpeed, cell.v], [byTemp, cell.t]]) {
      if (!map.has(key)) map.set(key, newSum());
      const sum = map.get(key);
      sum.seconds += cell.seconds;
      sum.speedSeconds += cell.speedSeconds;
    }
  }
  const speeds = [...bySpeed.values()].filter(isCovered).length;
  const temps = [...byTemp.values()].filter(isCovered).length;
  const lacking = [];
  if (speeds < MODEL_MIN.speeds) lacking.push(`${speeds} von ${MODEL_MIN.speeds} Geschwindigkeitsbereichen`);
  if (temps < MODEL_MIN.temps) lacking.push(`${temps} von ${MODEL_MIN.temps} Temperaturbereichen`);
  if (samples.length < MODEL_MIN.points) lacking.push(`${fmt(samples.length)} von ${MODEL_MIN.points} Messpunkten`);
  if (lacking.length) return { reason: `Für das Modell reichen die Daten nicht: ${lacking.join(', ')}.` };

  const coefficients = fitCoefficients(samples);
  if (!coefficients) return { reason: 'Aus diesen Daten lässt sich kein Modell mit positiven Anteilen berechnen.' };
  const model = { coefficients };

  // Vergleich je gedecktem Feld an den gemessenen Betriebspunkten, gewichtet nach Dauer
  for (const s of samples) {
    if (s.speed < SPEED_START) continue;
    cells.get(cellKey(s.speed, s.temp)).modelSeconds += modelPower(model, s.speed, s.temp) * s.dt;
  }
  let seconds = 0, absolute = 0, measured = 0;
  for (const cell of cells.values()) {
    if (!isCovered(cell)) continue;
    seconds += cell.seconds;
    absolute += Math.abs(cell.modelSeconds - cell.powerSeconds) * 100 / cell.speedSeconds * cell.seconds;
    measured += consumption(cell) * cell.seconds;
  }
  model.deviation = seconds ? absolute / seconds : NaN;
  model.share = measured > 0 ? absolute / measured * 100 : NaN;
  return model;
}

/** Summe, die einem Betriebspunkt im Modell entspricht. Damit gelten dieselben Formeln wie für Messwerte. */
const modelPoint = (model, v, temp) => ({ seconds: 1, speedSeconds: v, powerSeconds: modelPower(model, v, temp), tempSeconds: temp });

/* ---------- Erkenntnis ---------- */

function buildInsight({ cells, model, demo, tripCount }) {
  const covered = [...cells.values()].filter(isCovered);
  const source = demo === tripCount ? 'Simulierte Demodaten. ' : demo ? 'Enthält simulierte Demodaten. ' : '';
  if (!covered.length) return { text: 'Noch reichen die Messwerte für keine Aussage.', note: source };

  // Unter 30 km/h überwiegt die Heizung je Kilometer so stark, dass der Vergleich untypisch wäre.
  const typical = covered.filter(c => c.v >= 30);
  const speedEffect = model.coefficients && strongestPair(typical, 't', 'v', 30);
  const tempEffect = model.coefficients && strongestPair(typical, 'v', 't', 20);
  const loss = (near, far) => (1 - near / far) * 100;
  const use = (v, t) => consumption(modelPoint(model, v, t));
  const parts = [];
  if (speedEffect) {
    const { fixed: t, low, high } = speedEffect;
    const x = loss(use(low, t), use(high, t));
    if (x >= 1) parts.push({ x, phrase: `${high} statt ${low} km/h`, basis: `Tempo bei ${fmt(t)} °C` });
  }
  if (tempEffect && tempEffect.low < 20) {
    const { fixed: v, low, high } = tempEffect;
    const x = loss(use(v, high), use(v, low));
    if (x >= 1) parts.push({ x, phrase: `${fmt(low)} statt ${fmt(high)} °C`, basis: `Kälte bei ${v} km/h` });
  }
  if (parts.length) {
    parts.sort((a, b) => b.x - a.x);
    const [a, b] = parts;
    const text = b
      ? `${a.phrase} kostet ${fmt(a.x)} % Reichweite, ${b.phrase} kostet ${fmt(b.x)} %.`
      : `${a.phrase} kostet ${fmt(a.x)} % Reichweite.`;
    return { text, note: `${source}Mit dem Modell verglichen: ${parts.map(p => p.basis).join(', ')}.` };
  }
  const best = covered.reduce((a, b) => (consumption(b) < consumption(a) ? b : a));
  return {
    text: `Am niedrigsten ist der Verbrauch bei ${span(best.v, SPEED_STEP)} km/h und ${span(best.t, TEMP_STEP)} °C mit ${fmt(consumption(best), 1)} kWh/100 km.`,
    note: `${source}Aus den gemessenen Feldern.`,
  };
}

/**
 * Sucht zwei gemessene Felder mit gleichem Wert auf der einen und festem Abstand auf der anderen Achse.
 * Verglichen wird nur, was durch Messungen gedeckt ist. Es zählt das Paar mit der längsten kürzeren Messdauer.
 */
function strongestPair(covered, fixedAxis, axis, distance) {
  let best = null, bestSeconds = 0;
  for (const a of covered) {
    const b = covered.find(c => c[fixedAxis] === a[fixedAxis] && c[axis] === a[axis] + distance);
    const seconds = b ? Math.min(a.seconds, b.seconds) : 0;
    if (seconds > bestSeconds) {
      bestSeconds = seconds;
      best = { fixed: a[fixedAxis], low: a[axis], high: b[axis] };
    }
  }
  return best;
}

/* ---------- Fahrzeugvarianten ---------- */

const VEHICLE_KEY = 'ev-stats.fahrzeuge';
const DEFAULT_VEHICLE = { id: 'standard', name: 'Mein Elektroauto', capacity: 95 };
const vehicles = { list: [DEFAULT_VEHICLE], active: DEFAULT_VEHICLE.id };
const activeVehicle = () => vehicles.list.find(v => v.id === vehicles.active) || vehicles.list[0];
const validVehicle = v => v && typeof v.id === 'string' && typeof v.name === 'string' && v.name.trim() && v.capacity >= 5 && v.capacity <= 300;

function loadVehicles() {
  try {
    const saved = JSON.parse(localStorage.getItem(VEHICLE_KEY));
    const list = saved.list.filter(validVehicle);
    if (list.length) Object.assign(vehicles, { list, active: saved.active });
  } catch { /* nichts gespeichert oder Speicher gesperrt: Standard bleibt */ }
}

function saveVehicles() {
  try { localStorage.setItem(VEHICLE_KEY, JSON.stringify(vehicles)); } catch { /* gilt dann nur bis zum Schließen */ }
}

/* ---------- Darstellung ---------- */

const $ = id => document.getElementById(id);
const formats = new Map();
function fmt(x, digits = 0) {
  if (!Number.isFinite(x)) return '–';
  if (!formats.has(digits)) {
    formats.set(digits, new Intl.NumberFormat('de-DE', { minimumFractionDigits: digits, maximumFractionDigits: digits }));
  }
  const text = formats.get(digits).format(x).replace('-', '\u2212');
  return /[1-9]/.test(text) ? text : text.replace('\u2212', '');
}

const formatDate = s => new Intl.DateTimeFormat('de-DE', {
  day: 'numeric', month: 'long', year: 'numeric', ...(s.zoned ? {} : { timeZone: 'UTC' }),
}).format(s.t);

function formatDuration(seconds) {
  if (seconds < 3600) return `${fmt(seconds / 60, seconds < 600 ? 1 : 0)} min`;
  const minutes = Math.round(seconds / 60);
  return `${fmt(Math.floor(minutes / 60))} h ${minutes % 60} min`;
}

const METRICS = {
  consumption: { title: 'Verbrauch in kWh/100 km', unit: 'kWh/100 km', digits: 1, value: consumption },
  range: {
    title: 'Reichweite in km mit voller Batterie', unit: 'km', digits: 0,
    value: sum => (consumption(sum) > 0 ? activeVehicle().capacity / consumption(sum) * 100 : NaN),
  },
  power: { title: 'Mittlere Batterieleistung in kW', unit: 'kW', digits: 1, value: sum => sum.powerSeconds / sum.seconds },
  density: { title: 'Messdauer in Minuten', unit: 'min', digits: 0, value: sum => sum.seconds / 60 },
};

const state = { result: null, metric: 'consumption', source: 'measured', focus: null };

const SCALE = ['#2b2252', '#4a3a96', '#7560d6', '#a994ff', '#e6dfff']
  .map(hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)));

function scaleColor(share) {
  const x = Math.min(1, Math.max(0, share)) * (SCALE.length - 1);
  const i = Math.min(SCALE.length - 2, Math.floor(x));
  return SCALE[i].map((c, k) => Math.round(c + (SCALE[i + 1][k] - c) * (x - i)));
}

function luminance(rgb) {
  const [r, g, b] = rgb.map(c => (c /= 255) <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const span = (from, step) => `${fmt(from)} bis ${fmt(from + step)}`;

function renderKpis({ total, tempMin, tempMax, below }) {
  const distance = km(total);
  const measured = total.seconds > 0;
  $('kpi-distance').textContent = fmt(distance, distance < 100 ? 1 : 0);
  $('note-distance').textContent = measured ? `in ${formatDuration(total.seconds)}` : '';
  $('kpi-consumption').textContent = fmt(consumption(total), 1);
  $('note-consumption').textContent = measured ? `${fmt(kwh(total), 1)} kWh gesamt` : '';
  $('kpi-speed').textContent = fmt(distance / (total.seconds / 3600), 0);
  $('note-speed').textContent = measured ? `mit ${formatDuration(below.seconds)} unter ${SPEED_START} km/h` : '';
  $('kpi-temperature').textContent = fmt(total.tempSeconds / total.seconds, 1);
  $('note-temperature').textContent = measured ? `${fmt(tempMin, 1)} bis ${fmt(tempMax, 1)} °C` : '';
}

function renderMap() {
  const { cells, speeds, temps, model } = state.result;
  const metric = METRICS[state.metric];
  const modelled = showsModel();
  const table = $('map');
  const hadFocus = table.contains(document.activeElement);
  hideTooltip();
  table.replaceChildren();

  const empty = !cells.size;
  table.hidden = empty;
  $('map-empty').hidden = !empty;
  $('map-empty').textContent = empty ? `Keine Messwerte ab ${SPEED_START} km/h mit höchstens ${MAX_GAP_S} s Abstand.` : '';
  $('map-subtitle').textContent = `${metric.title}, ${modelled ? 'aus dem Modell für die Feldmitte' : 'aus Messwerten'}`;
  const modelInput = document.querySelector('input[name="source"][value="model"]');
  modelInput.disabled = !model.coefficients || state.metric === 'density';
  document.querySelector(`input[name="source"][value="${modelled ? 'model' : 'measured'}"]`).checked = true;
  document.querySelectorAll('.key[data-source]').forEach(key => { key.hidden = key.dataset.source !== (modelled ? 'model' : 'measured'); });
  $('model-note').textContent = model.reason
    || `Das Modell weicht im Mittel um ${fmt(model.deviation, 1)} kWh/100 km (${fmt(model.share)} %) von den gemessenen Feldern ab.`;

  // Messung und Modell teilen sich eine Skala, damit gleiche Farben gleiche Werte bedeuten.
  const values = [...cells.values()].filter(isCovered).map(metric.value);
  if (model.coefficients && state.metric !== 'density') {
    for (const v of speeds) for (const t of temps) values.push(metric.value(modelCell(v, t)));
  }
  for (let i = values.length - 1; i >= 0; i--) if (!Number.isFinite(values[i])) values.splice(i, 1);
  const min = Math.min(...values), max = Math.max(...values);
  $('scale-min').textContent = fmt(min, metric.digits);
  $('scale-max').textContent = values.length ? `${fmt(max, metric.digits)} ${metric.unit}` : '–';

  const count = { covered: 0, thin: 0, none: 0 };
  const body = el('tbody');
  temps.forEach((t, r) => {
    const tr = el('tr');
    const th = el('th', '', `${span(t, TEMP_STEP)} °C`);
    th.scope = 'row';
    tr.append(th);
    speeds.forEach((v, c) => {
      const cell = cells.get(`${v}|${t}`);
      const kind = !cell ? 'none' : isCovered(cell) ? 'covered' : 'thin';
      count[kind]++;
      const td = el('td', modelled ? (kind === 'covered' ? 'covered' : 'projected') : kind);
      td.setAttribute('role', 'gridcell');
      td.dataset.row = r;
      td.dataset.col = c;
      td.tabIndex = -1;
      if (modelled || kind === 'covered') {
        const value = metric.value(modelled ? modelCell(v, t) : cell);
        td.textContent = fmt(value, metric.digits);
        if (Number.isFinite(value)) {
          const rgb = scaleColor(max > min ? (value - min) / (max - min) : 0.5);
          if (kind === 'covered') {
            td.style.backgroundColor = `rgb(${rgb.join(' ')})`;
            td.style.color = luminance(rgb) > 0.18 ? '#120c2b' : '#ffffff';
          } else td.style.setProperty('--cell', `rgb(${rgb.join(' ')})`);
        }
      }
      td.setAttribute('aria-label', cellInfo(v, t).join(', '));
      tr.append(td);
    });
    body.append(tr);
  });

  const foot = el('tfoot'), axis = el('tr');
  axis.append(el('th', 'unit', 'km/h'));
  for (const v of speeds) {
    const th = el('th', '', `${v}\u2013${v + SPEED_STEP}`);
    th.scope = 'col';
    axis.append(th);
  }
  foot.append(axis);
  table.append(body, foot);

  if (!empty) {
    const kept = state.focus && table.querySelector(`td[data-row="${state.focus.row}"][data-col="${state.focus.col}"]`);
    const start = kept || table.querySelector('td.covered') || table.querySelector('td');
    start.tabIndex = 0;
    if (hadFocus) start.focus();
  }

  for (const kind of Object.keys(count)) {
    $(`cov-${kind}`).textContent = fmt(count[kind]);
    $('coverage').querySelector(`.${kind}`).style.flexGrow = count[kind];
  }
}

const showsModel = () => state.source === 'model' && state.metric !== 'density' && Boolean(state.result.model.coefficients);
const modelCell = (v, t) => modelPoint(state.result.model, v + SPEED_STEP / 2, t + TEMP_STEP / 2);

/** Textzeilen für Tooltip und Screenreader. Die erste Zeile ist der Wert. */
function cellInfo(v, t) {
  const metric = METRICS[state.metric];
  const cell = state.result.cells.get(`${v}|${t}`);
  const place = `${span(v, SPEED_STEP)} km/h, ${span(t, TEMP_STEP)} °C`;
  if (showsModel()) {
    const lines = [`${fmt(metric.value(modelCell(v, t)), metric.digits)} ${metric.unit}`, place];
    if (cell && isCovered(cell)) lines.push(`Gemessen ${fmt(metric.value(cell), metric.digits)} ${metric.unit}`);
    else lines.push('Nur hochgerechnet');
    return [...lines, `Messdauer ${formatDuration(cell ? cell.seconds : 0)}`, `Strecke ${fmt(cell ? km(cell) : 0, 1)} km`];
  }
  if (!cell) return ['Keine Messung', place];
  const value = metric.value(cell);
  const head = !isCovered(cell) ? 'Zu wenig Daten'
    : Number.isFinite(value) ? `${fmt(value, metric.digits)} ${metric.unit}` : 'Nicht bestimmbar';
  return [head, place, `Messdauer ${formatDuration(cell.seconds)}`, `Strecke ${fmt(km(cell), 1)} km`];
}

function showTooltip(td) {
  const { speeds, temps } = state.result;
  const [head, ...lines] = cellInfo(speeds[td.dataset.col], temps[td.dataset.row]);
  const tip = $('tooltip');
  tip.replaceChildren(el('strong', '', head), ...lines.map(line => el('p', '', line)));
  tip.hidden = false;
  const cell = td.getBoundingClientRect(), box = tip.getBoundingClientRect();
  const left = Math.min(Math.max(8, cell.left + cell.width / 2 - box.width / 2), document.documentElement.clientWidth - box.width - 8);
  const top = cell.top - box.height - 10 >= 8 ? cell.top - box.height - 10 : cell.bottom + 10;
  tip.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
}

function hideTooltip() { $('tooltip').hidden = true; }

function renderInsight() {
  const { text, note } = buildInsight(state.result);
  const keepUnits = s => s.replace(/(\d) (?=%|°C|km\/h|kWh)/g, '$1\u00a0');
  $('insight-text').textContent = keepUnits(text);
  $('insight-note').textContent = keepUnits(note);
}

const PART_NAMES = ['Grundlast', 'Rollwiderstand', 'Luftwiderstand', 'Heizen', 'Kühlen'];

function renderForecast() {
  const { model, cells } = state.result;
  const ready = Boolean(model.coefficients);
  $('forecast-body').hidden = !ready;
  $('forecast-empty').hidden = ready;
  $('forecast-empty').textContent = model.reason || '';
  $('forecast-basis').textContent = '';
  if (!ready) return;

  const v = $('f-speed').valueAsNumber, t = $('f-temp').valueAsNumber;
  const point = modelPoint(model, v, t);
  const vehicle = activeVehicle();
  const cell = cells.get(cellKey(v, t));
  $('f-speed-out').textContent = `${v} km/h`;
  $('f-temp-out').textContent = `${fmt(t)} °C`;
  $('f-speed').setAttribute('aria-valuetext', `${v} km/h`);
  $('f-temp').setAttribute('aria-valuetext', `${fmt(t)} °C`);
  $('f-consumption').textContent = fmt(consumption(point), 1);
  $('f-range').textContent = fmt(METRICS.range.value(point));
  $('f-vehicle').textContent = `${vehicle.name}, ${formatCapacity(vehicle.capacity)} von voll bis leer`;
  $('forecast-basis').textContent = cell && isCovered(cell)
    ? `Durch Messungen gedeckt (${formatDuration(cell.seconds)} in diesem Feld)`
    : 'Nur hochgerechnet, in diesem Feld fehlen Messungen';

  const parts = modelParts(model, v, t);
  const total = parts.reduce((a, b) => a + b, 0);
  $('shares').replaceChildren(...PART_NAMES.map((name, i) => {
    const share = total > 0 ? parts[i] / total * 100 : 0;
    const row = el('div'), bar = el('i');
    bar.style.setProperty('--share', `${share}%`);
    row.append(el('dt', '', name), el('dd', '', `${fmt(share)} %, ${fmt(parts[i], 1)} kW`), bar);
    return row;
  }));
}

/** Startwerte der Regler: das Feld mit der längsten Messdauer. */
function presetForecast() {
  const longest = [...state.result.cells.values()].reduce((a, b) => (!a || b.seconds > a.seconds ? b : a), null);
  if (!longest) return;
  $('f-speed').value = longest.v;
  $('f-temp').value = longest.t;
}

const formatCapacity = kwh => `${new Intl.NumberFormat('de-DE', { maximumFractionDigits: 1 }).format(kwh)} kWh`;

function renderVehicles() {
  $('vehicle').replaceChildren(...vehicles.list.map(v => {
    const option = el('option', '', `${v.name}, ${formatCapacity(v.capacity)}`);
    option.value = v.id;
    return option;
  }));
  $('vehicle').value = activeVehicle().id;
}

function updateVehicle() {
  saveVehicles();
  renderVehicles();
  if (state.result) { renderMap(); renderForecast(); }
}

function renderReport(source, skipped, gaps, duplicates) {
  const { result } = state;
  const skippedCount = Object.values(skipped).reduce((a, b) => a + b, 0);
  const rows = [
    [source.length > 1 ? 'Dateien' : 'Datei', source.join(', ')],
    ['Fahrten', fmt(result.tripCount)],
    ['Messpunkte', fmt(result.points)],
    ['Übersprungene Zeilen', fmt(skippedCount)],
    [`Lücken über ${MAX_GAP_S} s`, fmt(gaps)],
  ];
  if (duplicates) rows.push(['Doppelte Zeilen', fmt(duplicates)]);
  $('report').replaceChildren(...rows.map(([label, value]) => {
    const div = el('div');
    div.append(el('dt', '', label), el('dd', '', value));
    return div;
  }));

  const from = formatDate(result.first), to = formatDate(result.last);
  $('period').textContent = from === to ? from : `${from} bis ${to}`;

  const demo = $('demo');
  demo.hidden = !result.demo;
  if (result.demo) {
    const all = result.demo === result.tripCount;
    demo.replaceChildren(
      el('strong', '', 'Demodaten'),
      ` ${all ? 'Alle Fahrten sind' : `${fmt(result.demo)} von ${fmt(result.tripCount)} Fahrten sind`} simuliert. Die Werte sagen nichts über ein echtes Auto aus.`,
    );
  }
}

function addMessage(kind, title, details = []) {
  const box = el('div', `message message-${kind}`);
  if (kind === 'error') box.setAttribute('role', 'alert');
  const text = el('div');
  text.append(el('p'), ...details.map(d => el('p', '', d)));
  text.firstChild.append(el('strong', '', title));
  const close = el('button', '', '×');
  close.type = 'button';
  close.setAttribute('aria-label', 'Meldung schließen');
  close.addEventListener('click', () => box.remove());
  box.append(text, close);
  $('messages').append(box);
}

/* ---------- Ablauf ---------- */

/** files: [{ name, text }]. Mehrere Dateien werden zusammengeführt und ersetzen die bisherigen Daten. */
function importFiles(files, { published = false } = {}) {
  $('messages').replaceChildren();
  const loaded = [];
  for (const { name, text } of files) {
    try {
      loaded.push({ name, ...readFile(text, name) });
    } catch (error) {
      if (!(error instanceof ImportError)) throw error;
      addMessage('error', error.message, error.details);
    }
  }
  if (!loaded.length) return;

  const samples = loaded.flatMap(f => f.samples);
  const skipped = {};
  for (const f of loaded) {
    for (const [label, n] of Object.entries(f.skipped)) skipped[label] = (skipped[label] || 0) + n;
    if (f.privateColumns.length) {
      addMessage('warning', `${f.name} enthält private Angaben: ${f.privateColumns.join(', ')}.`, [
        published
          ? 'Diese Datei liegt in data/ und ist auf GitHub Pages in der Regel öffentlich. Entferne die Spalten dort.'
          : 'Die Spalten werden nicht ausgewertet. Lege diese Datei nicht in data/ ab, denn die Seite ist in der Regel öffentlich.',
      ]);
    }
  }

  const { trips, gaps, duplicates } = buildTrips(samples);
  state.result = evaluate(trips);
  state.focus = null;
  renderKpis(state.result);
  renderMap();
  renderInsight();
  presetForecast();
  renderForecast();
  renderReport(loaded.map(f => f.name), skipped, gaps, duplicates);

  const skippedText = describeSkipped(skipped);
  if (skippedText) {
    const n = Object.values(skipped).reduce((a, b) => a + b, 0);
    addMessage('warning', n === 1 ? '1 Zeile wurde übersprungen.' : `${fmt(n)} Zeilen wurden übersprungen.`, [skippedText]);
  }
  if (state.result.total.powerSeconds < 0) {
    addMessage('warning', 'Die Batterieleistung ist in Summe negativ.', ['Erwartet wird: Verbrauch positiv, Rekuperation negativ. Prüfe das Vorzeichen in deiner Datei.']);
  }
}

async function loadLocalFiles(fileList) {
  const files = await Promise.all([...fileList].map(async f => ({ name: f.name, text: decodeText(await f.arrayBuffer()) })));
  if (files.length) importFiles(files);
}

async function loadStartData() {
  try {
    const response = await fetch(START_FILE);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const text = decodeText(await response.arrayBuffer());
    if (!state.result) importFiles([{ name: 'fahrten.csv', text }], { published: true });
  } catch {
    if (!state.result) {
      addMessage('error', 'Die Startdaten konnten nicht geladen werden.', [
        location.protocol === 'file:'
          ? 'Öffne die Seite über einen Webserver oder lade eine CSV über die Schaltfläche oben.'
          : `Prüfe, ob ${START_FILE} vorhanden ist, oder lade eine CSV über die Schaltfläche oben.`,
      ]);
    }
  }
}

function setUpMap() {
  const table = $('map');
  const cellOf = event => event.target.closest('td');
  table.addEventListener('pointerover', e => { const td = cellOf(e); if (td) showTooltip(td); else hideTooltip(); });
  table.addEventListener('pointerleave', hideTooltip);
  table.addEventListener('focusin', e => {
    const td = cellOf(e);
    if (!td) return;
    table.querySelectorAll('td[tabindex="0"]').forEach(other => { other.tabIndex = -1; });
    td.tabIndex = 0;
    state.focus = { row: td.dataset.row, col: td.dataset.col };
    showTooltip(td);
  });
  table.addEventListener('focusout', hideTooltip);
  table.addEventListener('keydown', e => {
    if (e.key === 'Escape') { hideTooltip(); return; }
    const td = cellOf(e);
    if (!td) return;
    let row = Number(td.dataset.row), col = Number(td.dataset.col);
    if (e.key === 'ArrowUp') row--;
    else if (e.key === 'ArrowDown') row++;
    else if (e.key === 'ArrowLeft') col--;
    else if (e.key === 'ArrowRight') col++;
    else if (e.key === 'Home') col = 0;
    else if (e.key === 'End') col = state.result.speeds.length - 1;
    else return;
    e.preventDefault();
    const next = table.querySelector(`td[data-row="${row}"][data-col="${col}"]`);
    if (!next) return;
    next.focus({ preventScroll: true });
    next.scrollIntoView({ block: 'nearest', inline: 'center' });
    showTooltip(next);
  });
  $('map-scroll').addEventListener('scroll', hideTooltip, { passive: true });
  window.addEventListener('scroll', hideTooltip, { passive: true });
}

function setUpControls() {
  // Firefox stellt die Auswahl beim Neuladen wieder her
  state.metric = document.querySelector('input[name="metric"]:checked').value;
  state.source = document.querySelector('input[name="source"]:checked').value;
  $('metric').addEventListener('change', e => {
    state.metric = e.target.value;
    if (state.result) renderMap();
  });
  $('source').addEventListener('change', e => {
    state.source = e.target.value;
    if (state.result) renderMap();
  });
  for (const id of ['f-speed', 'f-temp']) $(id).addEventListener('input', () => { if (state.result) renderForecast(); });

  $('file').addEventListener('change', async e => {
    await loadLocalFiles(e.target.files);
    e.target.value = ''; // dieselbe Datei erneut wählbar
  });

  const hasFiles = e => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  window.addEventListener('dragover', e => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    $('dropzone').hidden = false;
  });
  window.addEventListener('dragleave', e => { if (!e.relatedTarget) $('dropzone').hidden = true; });
  window.addEventListener('drop', e => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    $('dropzone').hidden = true;
    loadLocalFiles(e.dataTransfer.files);
  });
}

function setUpVehicles() {
  loadVehicles();
  renderVehicles();
  const dialog = $('vehicle-dialog');
  let editing = null;

  const open = vehicle => {
    editing = vehicle;
    $('dialog-title').textContent = vehicle ? 'Variante bearbeiten' : 'Variante hinzufügen';
    $('v-name').value = vehicle ? vehicle.name : '';
    $('v-capacity').value = vehicle ? vehicle.capacity : '';
    $('vehicle-delete').hidden = !vehicle || vehicles.list.length < 2;
    dialog.showModal();
    $('v-name').focus();
  };

  $('vehicle').addEventListener('change', e => { vehicles.active = e.target.value; updateVehicle(); });
  $('vehicle-add').addEventListener('click', () => open(null));
  $('vehicle-edit').addEventListener('click', () => open(activeVehicle()));
  $('vehicle-cancel').addEventListener('click', () => dialog.close());
  $('v-name').addEventListener('input', e => e.target.setCustomValidity(e.target.value.trim() ? '' : 'Gib eine Bezeichnung ein.'));
  $('vehicle-delete').addEventListener('click', () => {
    vehicles.list = vehicles.list.filter(v => v !== editing);
    vehicles.active = vehicles.list[0].id;
    dialog.close();
    updateVehicle();
  });
  $('vehicle-form').addEventListener('submit', () => {
    const values = { name: $('v-name').value.trim(), capacity: $('v-capacity').valueAsNumber };
    if (editing) {
      vehicles.list = vehicles.list.map(v => (v === editing ? { ...v, ...values } : v));
    } else {
      const id = `v${Date.now()}`;
      vehicles.list = [...vehicles.list, { id, ...values }];
      vehicles.active = id;
    }
    updateVehicle();
  });
}

setUpVehicles();
setUpMap();
setUpControls();
loadStartData();
