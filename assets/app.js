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

/**
 * Export mit einer Zeile je Fahrt: Ankunft, Fahrzeit, Strecke und Durchschnittsverbrauch.
 * Liefert die Spalten oder null, wenn die Datei fortlaufende Messwerte oder etwas anderes enthält.
 */
function mapTripColumns(header) {
  const names = header.map(h => headerWords(h).join(' '));
  const find = pattern => {
    const index = names.findIndex(n => pattern.test(n));
    return index < 0 ? undefined : { index, name: names[index] };
  };
  const columns = mapColumns(header);
  const map = {
    arrival: find(/^(arrival|ankunft|end time|endzeit|ende\b|datum\b|date\b)/),
    duration: find(/driving time|fahrzeit|fahrtdauer|duration|^dauer/),
    speed: find(/speed|geschwindigkeit|tempo\b/),
    distance: find(/distance|strecke|entfernung/),
    consumption: find(/(consumption|verbrauch).*kwh 100/),
    source: find(/temperatur quelle|temperature source/),
    trip: columns.trip,
    temp: columns.temp,
  };
  return map.arrival && map.duration && map.distance && map.consumption && !columns.power ? map : null;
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

/** Reines Datum als JJJJ-MM-TT oder TT.MM.JJJJ. Liefert Mitternacht als Ortszeit oder null. */
function parseDay(raw) {
  const s = (raw ?? '').trim();
  return /^(\d{4}-\d{2}-\d{2}|\d{1,2}\.\d{1,2}\.\d{4})$/.test(s) ? parseTime(`${s} 00:00`) : null;
}

function readFile(text, fileName) {
  const rows = parseCsv(text);
  if (!rows.length) throw new ImportError(`${fileName} ist leer.`);
  const header = rows[0].map(h => h.trim());
  const tripColumns = mapTripColumns(header);
  if (tripColumns) return readTripRows(rows, header, tripColumns, fileName);
  const columns = mapColumns(header);

  const missing = Object.entries(COLUMNS).filter(([key, def]) => def.required && !columns[key]).map(([, def]) => def.label);
  if (missing.length) {
    const details = [`Gefundene Spalten: ${header.filter(Boolean).join(', ') || 'keine'}`];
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
  return { summary: false, samples, skipped, privateColumns: privateColumns(header) };
}

const KM_PER_MILE = 1.609344;

/** Minuten aus "26", "26,5" oder "1:05". */
function parseMinutes(raw, name) {
  const clock = (raw ?? '').trim().match(/^(\d+):([0-5]\d)$/);
  if (clock) return Number(clock[1]) * 60 + Number(clock[2]);
  return parseNumber(raw) * (/\b(h|hours|stunden)\b/.test(name) ? 60 : 1);
}

/** Jede Zeile wird zu einer Fahrt mit einem einzigen Wert, der über die ganze Fahrzeit gilt. */
function readTripRows(rows, header, columns, fileName) {
  const samples = [];
  const skipped = {};
  const skip = reason => { skipped[reason] = (skipped[reason] || 0) + 1; };
  const miles = column => (/\b(mi|miles|mph)\b/.test(column.name) ? KM_PER_MILE : 1);

  for (const row of rows.slice(1)) {
    const cell = column => row[column.index];
    const day = parseDay(cell(columns.arrival));
    const arrival = day || parseTime(cell(columns.arrival));
    const minutes = parseMinutes(cell(columns.duration), columns.duration.name);
    const distance = parseNumber(cell(columns.distance)) * miles(columns.distance);
    const per100 = parseNumber(cell(columns.consumption)) / miles(columns.consumption);
    const speed = columns.speed ? parseNumber(cell(columns.speed)) * miles(columns.speed) : distance / minutes * 60;
    if (!arrival) { skip('Ankunftszeit oder Datum'); continue; }
    if (!(minutes > 0 && minutes <= 2880)) { skip('Fahrzeit'); continue; }
    if (!(distance > 0 && distance <= 3000)) { skip('Strecke'); continue; }
    if (!(speed > 0 && speed <= 300)) { skip('Geschwindigkeit'); continue; }
    if (!(per100 >= -100 && per100 <= 300)) { skip('Verbrauch'); continue; }
    const temp = columns.temp ? columns.temp.convert(parseNumber(cell(columns.temp))) : NaN;
    samples.push({
      t: day ? day.t : arrival.t - minutes * 60000,
      dayOnly: Boolean(day),
      zoned: arrival.zoned,
      trip: columns.trip ? (cell(columns.trip) ?? '').trim() : '',
      dt: minutes * 60,
      speed,
      temp: temp >= COLUMNS.temp.min && temp <= COLUMNS.temp.max ? temp : null,
      power: per100 * speed / 100,
      km: distance,
      kwh: per100 * distance / 100,
      weather: Boolean(columns.source && /wetter|weather/i.test(cell(columns.source) ?? '')),
    });
  }
  if (!samples.length) {
    throw new ImportError(`${fileName} enthält keine gültige Fahrt.`, [describeSkipped(skipped)].filter(Boolean));
  }
  return { summary: true, samples, skipped, privateColumns: privateColumns(header) };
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

const LONG_TRIP_KM = 50; // darüber gilt die Wettertemperatur am Heimatort nur als Näherung

/** Fahrten aus einem Export mit einer Zeile je Fahrt. Doppelte Fahrten zählen einmal, bevorzugt die mit Temperatur. */
function buildSummaryTrips(samples) {
  const unique = new Map();
  for (const [i, s] of samples.entries()) {
    // Ohne Uhrzeit können Hin- und Rückweg gleich aussehen, deshalb gelten solche Zeilen nie als doppelt.
    const key = s.dayOnly ? i : `${s.t}|${s.dt}|${s.km}`;
    const known = unique.get(key);
    if (!known || (known.temp === null && s.temp !== null)) unique.set(key, s);
  }
  const list = [...unique.values()].sort((a, b) => a.t - b.t);
  const trips = list.map((s, i) => {
    const id = s.trip || `Fahrt ${i + 1}`;
    return { id, samples: [s], summary: true, demo: id.startsWith('DEMO-'), approximate: s.weather && s.temp !== null && s.km > LONG_TRIP_KM, doubts: [] };
  });

  trips.forEach((trip, i) => {
    const s = trip.samples[0], next = list[i + 1];
    // Exporte runden auf ganze Minuten, km/h und km. Erst was darüber hinausgeht, ist ein Widerspruch.
    const minutes = s.dt / 60;
    const least = Math.max(0, s.speed - 1) * Math.max(0, minutes - 1) / 60 - 1;
    const most = (s.speed + 1) * (minutes + 1) / 60 + 1;
    if (s.km < least || s.km > most) trip.doubts.push('Strecke passt nicht zu Tempo und Fahrzeit');
    if (next && !s.dayOnly && !next.dayOnly && s.t + s.dt * 1000 > next.t + 60000) trip.doubts.push('überschneidet sich mit der nächsten Fahrt');
    const per100 = s.kwh / s.km * 100;
    if (per100 < 5 || per100 > 60) trip.doubts.push('ungewöhnlicher Verbrauch');
  });
  return { trips, gaps: 0, duplicates: samples.length - list.length };
}

/* Summen bleiben in kW·s und km/h·s. Der Faktor 3600 kürzt sich im Verbrauch heraus. */
const newSum = () => ({ modelSeconds: 0, seconds: 0, speedSeconds: 0, powerSeconds: 0, tempSeconds: 0, tempTime: 0, trips: 0 });

function addTo(sum, s) {
  sum.seconds += s.dt;
  sum.speedSeconds += travelled(s);
  sum.powerSeconds += s.kwh === undefined ? s.power * s.dt : s.kwh * 3600;
  if (s.temp !== null) {
    sum.tempSeconds += s.temp * s.dt;
    sum.tempTime += s.dt;
  }
  if (s.km !== undefined) sum.trips++;
}

/** Strecke in km/h·s. Fahrtmittelwerte bringen ihre Strecke mit, sonst gilt Geschwindigkeit × Dauer. */
const travelled = s => (s.km === undefined ? s.speed * s.dt : s.km * 3600);
const meanTemp = sum => sum.tempSeconds / sum.tempTime;

const km = sum => sum.speedSeconds / 3600;
const kwh = sum => sum.powerSeconds / 3600;
const consumption = sum => (sum.speedSeconds > 0 ? sum.powerSeconds * 100 / sum.speedSeconds : NaN);
const isCovered = sum => sum.seconds >= MIN_CELL_S && km(sum) >= MIN_CELL_KM;

const cellKey = (speed, temp) => `${Math.floor(speed / SPEED_STEP) * SPEED_STEP}|${Math.floor(temp / TEMP_STEP) * TEMP_STEP}`;

function evaluate(trips) {
  const total = newSum(), below = newSum();
  const cells = new Map();
  let tempMin = Infinity, tempMax = -Infinity, first = null, last = null, points = 0, demo = 0, withoutTemp = 0;

  for (const trip of trips) {
    if (trip.demo) demo++;
    for (const s of trip.samples) {
      points++;
      if (!first || s.t < first.t) first = s;
      if (!last || s.t > last.t) last = s;
      if (!s.dt) continue;
      addTo(total, s);
      if (s.temp !== null) {
        tempMin = Math.min(tempMin, s.temp);
        tempMax = Math.max(tempMax, s.temp);
      }
      if (s.speed < SPEED_START) { addTo(below, s); continue; }
      if (s.temp === null) { withoutTemp++; continue; }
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
  for (const trip of trips) {
    const sum = newSum();
    for (const s of trip.samples) if (s.dt) addTo(sum, s);
    trip.sum = sum;
  }
  return { trips, total, below, cells, speeds, temps, tempMin, tempMax, first, last, points, demo, withoutTemp, summary: Boolean(trips.length && trips[0].summary), tripCount: trips.length, model: buildModel(trips, cells) };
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
  const samples = trips.flatMap(trip => trip.samples).filter(s => s.dt > 0 && s.temp !== null);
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
  if (samples.length < MODEL_MIN.points) lacking.push(`${fmt(samples.length)} von ${MODEL_MIN.points} ${trips.length && trips[0].summary ? 'Fahrten mit Temperatur' : 'Messpunkten'}`);
  if (lacking.length) return { reason: `Für das Modell reichen die Daten nicht: ${lacking.join(', ')}.` };

  const coefficients = fitCoefficients(samples);
  if (!coefficients) return { reason: 'Aus diesen Daten lässt sich kein Modell mit positiven Anteilen berechnen.' };
  const model = { coefficients };

  // Vergleich je gedecktem Feld an den gemessenen Betriebspunkten, gewichtet nach Dauer
  for (const s of samples) {
    if (s.speed < SPEED_START) continue;
    cells.get(cellKey(s.speed, s.temp)).modelSeconds += modelPower(model, s.speed, s.temp) * travelled(s) / s.speed;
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

function buildInsight({ cells, model, demo, tripCount, summary }) {
  const covered = [...cells.values()].filter(isCovered);
  const source = demo && demo === tripCount ? 'Simulierte Demodaten. ' : demo ? 'Enthält simulierte Demodaten. ' : summary ? 'Aus Fahrtmittelwerten. ' : '';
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
const validVehicle = v => v && typeof v.id === 'string' && typeof v.name === 'string' && v.name.trim() && v.capacity >= 5 && v.capacity <= 300
  && (v.power === undefined || (v.power >= 10 && v.power <= 2000));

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

/** Kalendertag eines Messwerts als JJJJ-MM-TT, in Ortszeit. */
function dayOf(s) {
  const d = new Date(s.t);
  if (s.zoned) d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 10);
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

const state = { result: null, metric: 'consumption', source: 'measured', focus: null, example: false, trips: [], marked: null, sort: { key: 'start', direction: -1 } };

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
  $('kpi-temperature').textContent = fmt(meanTemp(total), 1);
  $('note-temperature').textContent = total.tempTime ? `${fmt(tempMin, 1)} bis ${fmt(tempMax, 1)} °C` : '';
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
  $('map-empty').textContent = empty ? !state.result.tripCount ? 'Keine Fahrten im gewählten Zeitraum.'
    : state.result.withoutTemp ? 'Ohne Außentemperatur lässt sich kein Kennfeld bilden.' : `Keine Messwerte ab ${SPEED_START} km/h mit höchstens ${MAX_GAP_S} s Abstand.` : '';
  $('map-subtitle').textContent = `${metric.title}, ${modelled ? 'aus dem Modell für die Feldmitte' : state.result.summary ? 'aus Fahrtmittelwerten' : 'aus Messwerten'}`;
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

  const markedCells = new Set();
  if (state.marked) for (const s of state.marked.samples) if (s.dt && s.temp !== null && s.speed >= SPEED_START) markedCells.add(cellKey(s.speed, s.temp));
  $('marked-trip').hidden = !state.marked;
  if (state.marked) {
    $('marked-text').textContent = markedCells.size
      ? `Fahrbereich von ${state.marked.id}`
      : `${state.marked.id} liegt nicht im Kennfeld: Es fehlen Werte ab ${SPEED_START} km/h oder die Temperatur.`;
  }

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
      const isMarked = markedCells.has(`${v}|${t}`);
      td.classList.toggle('marked', isMarked);
      td.setAttribute('aria-label', cellInfo(v, t).join(', ') + (isMarked ? ', von der markierten Fahrt berührt' : ''));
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
    return [...lines, ...cellAmount(cell || newSum())];
  }
  if (!cell) return ['Keine Messung', place];
  const value = metric.value(cell);
  const head = !isCovered(cell) ? 'Zu wenig Daten'
    : Number.isFinite(value) ? `${fmt(value, metric.digits)} ${metric.unit}` : 'Nicht bestimmbar';
  return [head, place, ...cellAmount(cell)];
}

const cellAmount = sum => [
  `Messdauer ${formatDuration(sum.seconds)}`,
  `Strecke ${fmt(km(sum), 1)} km`,
  ...(sum.trips ? [sum.trips === 1 ? 'aus 1 Fahrt' : `aus ${fmt(sum.trips)} Fahrten`] : []),
];

function showTooltip(td) {
  const { speeds, temps } = state.result;
  const [head, ...lines] = cellInfo(speeds[td.dataset.col], temps[td.dataset.row]);
  const tip = $('tooltip');
  tip.replaceChildren(el('strong', '', head), ...lines.map(line => el('p', '', line)));
  tip.hidden = false;
  placeTooltip(td);
}

function placeTooltip(target) {
  const tip = $('tooltip');
  const cell = target.getBoundingClientRect(), box = tip.getBoundingClientRect();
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
    ? `Durch Messungen gedeckt (${formatDuration(cell.seconds)}${cell.trips ? ` aus ${fmt(cell.trips)} ${cell.trips === 1 ? 'Fahrt' : 'Fahrten'}` : ''} in diesem Feld)`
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
  if (state.result) { renderMap(); renderForecast(); renderCheck(); renderCompare(); }
}

/* ---------- Diagramme ---------- */

const BANDS = [
  { key: 'cold', name: 'kalt', range: 'unter 10 °C', has: t => t < 10 },
  { key: 'mild', name: 'mild', range: '10 bis unter 20 °C', has: t => t >= 10 && t < 20 },
  { key: 'warm', name: 'warm', range: 'ab 20 °C', has: t => t >= 20 },
];

function svg(tag, attributes = {}, text) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  if (text !== undefined) node.textContent = text;
  return node;
}

/** Runde Achsenschritte ab null. */
function axisTicks(max) {
  const raw = max / 4;
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map(f => f * power).find(s => s >= raw);
  const ticks = [];
  for (let i = 0; i === 0 || ticks[ticks.length - 1] < max; i++) ticks.push(i * step);
  return ticks;
}

/** Gemeinsames Gerüst: Achsen, Spalten mit Tooltip und Pfeiltasten. draw(x, y, slot, plot) zeichnet die Daten. */
function drawChart(host, { label, max, columns, minSlot, draw }) {
  host.replaceChildren();
  if (!(max > 0)) {
    host.append(el('p', 'empty', 'Für dieses Diagramm reichen die Messwerte nicht.'));
    return;
  }
  const height = 270, left = 34, right = 8, top = 22, bottom = 26;
  const width = Math.max(host.clientWidth, left + right + columns.length * minSlot);
  const ticks = axisTicks(max);
  const slot = (width - left - right) / columns.length;
  const x = i => left + slot * (i + 0.5);
  const y = value => height - bottom - (height - top - bottom) * value / ticks[ticks.length - 1];
  const root = svg('svg', { width, height, role: 'group', 'aria-label': label });
  for (const tick of ticks) {
    root.append(
      svg('line', { class: 'grid', x1: left, x2: width - right, y1: y(tick), y2: y(tick) }),
      svg('text', { x: left - 8, y: y(tick) + 4, 'text-anchor': 'end' }, fmt(tick, Number.isInteger(ticks[1]) ? 0 : 1)),
    );
  }
  const every = Math.ceil(Math.max(...columns.map(c => c.tick.length)) * 7.6 / slot);
  columns.forEach((c, i) => {
    if (i % every === 0) root.append(svg('text', { x: x(i), y: height - 8, 'text-anchor': 'middle' }, c.tick));
  });
  draw(root, x, y, slot);

  const hits = columns.map((c, i) => {
    const hit = svg('rect', {
      class: 'hit', x: left + slot * i + 1, y: top - 8, width: Math.max(1, slot - 2), height: height - top - bottom + 8, rx: 4,
      tabindex: i ? -1 : 0, role: 'img', 'aria-label': c.description,
    });
    const show = () => { $('tooltip').replaceChildren(...c.tooltip()); $('tooltip').hidden = false; placeTooltip(hit); };
    hit.addEventListener('pointerenter', show);
    hit.addEventListener('pointerleave', hideTooltip);
    hit.addEventListener('focus', show);
    hit.addEventListener('blur', hideTooltip);
    hit.addEventListener('keydown', e => {
      if (e.key === 'Escape') { hideTooltip(); return; }
      const target = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: columns.length - 1 }[e.key];
      if (target === undefined) return;
      e.preventDefault();
      if (!hits[target]) return;
      hit.setAttribute('tabindex', -1);
      hits[target].setAttribute('tabindex', 0);
      hits[target].focus();
    });
    return hit;
  });
  root.append(...hits);
  host.append(root);
}

function fillTable(table, head, rows) {
  const line = (cells, tag) => {
    const tr = el('tr');
    cells.forEach((text, i) => {
      const cell = el(tag === 'th' || i === 0 ? 'th' : 'td', '', text);
      if (cell.tagName === 'TH') cell.scope = tag === 'th' ? 'col' : 'row';
      tr.append(cell);
    });
    return tr;
  };
  const thead = el('thead'), tbody = el('tbody');
  thead.append(line(head, 'th'));
  tbody.append(...rows.map(row => line(row, 'td')));
  table.replaceChildren(thead, tbody);
}

const coveredConsumption = sum => (sum && isCovered(sum) ? consumption(sum) : NaN);

function renderSpeedChart() {
  const { cells, speeds } = state.result;
  const series = BANDS.map(band => {
    const sums = new Map();
    for (const cell of cells.values()) {
      if (!band.has(cell.t)) continue;
      if (!sums.has(cell.v)) sums.set(cell.v, newSum());
      const sum = sums.get(cell.v);
      sum.seconds += cell.seconds;
      sum.speedSeconds += cell.speedSeconds;
      sum.powerSeconds += cell.powerSeconds;
    }
    return { ...band, label: `${band.name}, ${band.range}`, values: speeds.map(v => coveredConsumption(sums.get(v))) };
  });
  drawSpeedLines({
    host: $('speed-chart'), legend: $('speed-legend'), table: $('speed-table'),
    label: 'Verbrauch über Geschwindigkeit je Temperaturband', speeds, series,
  });
}

/** Verbrauch über Geschwindigkeit oder Temperatur. series: [{ key, name, label, values }], ein Wert je Bereich. */
function drawSpeedLines({ host, legend, table, label, speeds, series, unit = 'km/h', step = SPEED_STEP }) {
  legend.replaceChildren(...series.map(s => {
    const li = el('li', s.key);
    li.append(el('i', 'band-key'), s.label);
    return li;
  }));

  const show = value => (Number.isFinite(value) ? fmt(value, 1) : 'zu wenig Daten');
  drawChart(host, {
    label,
    max: Math.max(0, ...series.flatMap(s => s.values).filter(Number.isFinite)),
    minSlot: 18,
    columns: speeds.map((v, i) => ({
      tick: step === SPEED_STEP ? `${v}\u2013${v + step}` : fmt(v),
      description: `${span(v, step)} ${unit}: ${series.map(s => `${s.name} ${show(s.values[i])}`).join(', ')}`,
      tooltip: () => [
        el('strong', '', `${span(v, step)} ${unit}`),
        ...series.map(s => {
          const row = el('p', `band-row ${s.key}`);
          row.append(el('i', 'band-key'), el('b', '', show(s.values[i])), s.name);
          return row;
        }),
      ],
    })),
    draw(root, x, y) {
      for (const s of series) {
        // Fehlt ein Bereich, bricht die Linie ab, statt ihn zu überbrücken.
        let path = '', pen = false;
        s.values.forEach((value, i) => {
          if (!Number.isFinite(value)) { pen = false; return; }
          path += `${pen ? 'L' : 'M'}${x(i).toFixed(1)} ${y(value).toFixed(1)}`;
          pen = true;
        });
        root.append(svg('path', { class: `line ${s.key}`, d: path }));
        s.values.forEach((value, i) => {
          if (Number.isFinite(value)) root.append(svg('circle', { class: `dot ${s.key}`, cx: x(i), cy: y(value), r: 5 }));
        });
      }
    },
  });
  fillTable(table, [unit, ...series.map(s => s.label)],
    speeds.map((v, i) => [span(v, step), ...series.map(s => show(s.values[i]))]));
}

const monthName = (key, style) => new Intl.DateTimeFormat('de-DE', { month: style, year: 'numeric', timeZone: 'UTC' }).format(new Date(`${key}-01T00:00:00Z`));

function renderMonthChart() {
  const sums = new Map();
  for (const trip of state.result.trips) {
    for (const s of trip.samples) {
      if (!s.dt) continue;
      const key = dayOf(s).slice(0, 7);
      if (!sums.has(key)) sums.set(key, newSum());
      addTo(sums.get(key), s);
    }
  }
  const months = [];
  const used = [...sums.keys()].sort();
  if (used.length) {
    let [year, month] = used[0].split('-').map(Number);
    for (let key = used[0]; key <= used[used.length - 1];) {
      months.push({ key, sum: sums.get(key), value: coveredConsumption(sums.get(key)) });
      if (++month > 12) { month = 1; year++; }
      key = `${year}-${String(month).padStart(2, '0')}`;
    }
  }
  const show = m => (Number.isFinite(m.value) ? `${fmt(m.value, 1)} kWh/100 km` : m.sum ? 'Zu wenig Daten' : 'Keine Fahrten');
  drawChart($('month-chart'), {
    label: 'Verbrauch je Monat',
    max: Math.max(0, ...months.map(m => m.value).filter(Number.isFinite)),
    minSlot: 22,
    columns: months.map(m => ({
      tick: `${m.key.slice(5)}/${m.key.slice(2, 4)}`,
      description: `${monthName(m.key, 'long')}: ${show(m)}`,
      tooltip: () => [
        el('strong', '', show(m)),
        el('p', '', monthName(m.key, 'long')),
        ...(m.sum ? [el('p', '', `Strecke ${fmt(km(m.sum), 1)} km`), el('p', '', `Mittlere Temperatur ${fmt(meanTemp(m.sum), 1)} °C`)] : []),
      ],
    })),
    draw(root, x, y, slot) {
      const width = Math.min(24, slot - 4);
      months.forEach((m, i) => {
        if (!(m.value > 0)) return;
        const left = x(i) - width / 2, top = y(m.value), base = y(0), r = Math.min(4, base - top);
        root.append(svg('path', { class: 'bar', d: `M${left} ${base}V${top + r}q0 ${-r} ${r} ${-r}h${width - 2 * r}q${r} 0 ${r} ${r}V${base}z` }));
        if (slot >= 30) root.append(svg('text', { class: 'cap', x: x(i), y: top - 6, 'text-anchor': 'middle' }, fmt(m.value, 1)));
      });
    },
  });
  fillTable($('month-table'), ['Monat', 'kWh/100 km', 'Strecke in km', 'Mittlere Temperatur in °C'], months.map(m => [
    monthName(m.key, 'long'), Number.isFinite(m.value) ? fmt(m.value, 1) : m.sum ? 'zu wenig Daten' : '–',
    m.sum ? fmt(km(m.sum), 1) : '–', m.sum ? fmt(meanTemp(m.sum), 1) : '–',
  ]));
}

function renderCharts() {
  hideTooltip();
  renderSpeedChart();
  renderMonthChart();
}

/* ---------- Fahrzeug-Check ---------- */

/** Vergleicht den Energiebedarf der Fahrten und Fahrtage mit der Batterie der gewählten Variante. */
function checkBattery(trips, capacity, start, reserve) {
  const usable = capacity * (start - reserve) / 100;
  const days = new Map();
  let tripsFit = 0, count = 0, longest = null;
  for (const trip of trips) {
    if (!(trip.sum.seconds > 0)) continue;
    const energy = kwh(trip.sum);
    count++;
    if (energy <= usable) tripsFit++;
    if (!longest || energy > longest.energy) longest = { trip, energy };
    const key = dayOf(trip.samples[0]);
    if (!days.has(key)) days.set(key, { key, first: trip.samples[0], energy: 0, distance: 0, trips: 0 });
    const day = days.get(key);
    day.energy += energy;
    day.distance += km(trip.sum);
    day.trips++;
  }
  const list = [...days.values()];
  const sorted = list.map(d => d.energy).sort((a, b) => a - b);
  // Kleinste Batterie, mit der mindestens 95 % der Fahrtage ohne Zwischenladen gehen
  const needed = sorted.length ? sorted[Math.ceil(sorted.length * 0.95) - 1] / (start - reserve) * 100 : NaN;
  return { usable, count, tripsFit, longest, days: list, over: list.filter(d => d.energy > usable), needed };
}

function describePower(trips, vehicle) {
  const summary = state.result.summary;
  let peak = 0;
  for (const trip of trips) for (const s of trip.samples) if (s.dt && s.power > peak) peak = s.power;
  if (!(peak > 0)) return 'Keine Leistungswerte vorhanden.';
  const share = vehicle.power ? ` Das sind ${fmt(peak / vehicle.power * 100)} % der eingetragenen ${fmt(vehicle.power)} kW.` : ' Trage unter „Bearbeiten“ die maximale Leistung ein, um sie zu vergleichen.';
  return summary
    ? `Die höchste mittlere Leistung einer Fahrt beträgt ${fmt(peak, 1)} kW.${share} Ob die Leistung beim Beschleunigen oder am Berg genügt, lässt sich daraus nicht ablesen: Spitzen fehlen in Fahrtmittelwerten.`
    : `Der höchste Messwert beträgt ${fmt(peak, 1)} kW.${share} Kurze Spitzen zwischen zwei Messwerten können höher liegen.`;
}

function renderCheck() {
  const { trips } = state.result;
  const vehicle = activeVehicle();
  const startInput = $('check-start'), reserveInput = $('check-reserve');
  if (!startInput.value || !reserveInput.value || !startInput.validity.valid || !reserveInput.validity.valid) return;
  const start = startInput.valueAsNumber, reserve = reserveInput.valueAsNumber;
  const check = start > reserve && checkBattery(trips, vehicle.capacity, start, reserve);
  const ready = Boolean(check && check.count);
  $('check-vehicle').textContent = `${vehicle.name}, ${formatCapacity(vehicle.capacity)}`;
  $('check-body').hidden = !ready;
  $('check-days').hidden = !ready || !check.over.length;
  if (!ready) {
    $('check-verdict').textContent = check ? 'Keine Fahrten im gewählten Zeitraum.' : 'Der Ladestand bei Abfahrt muss über der Reserve liegen.';
    return;
  }

  const { usable, count, tripsFit, longest, days, over, needed } = check;
  const daysFit = days.length - over.length;
  $('check-verdict').textContent = over.length
    ? `Die Batterie reicht an ${fmt(daysFit)} von ${fmt(days.length)} Fahrtagen ohne Zwischenladen (${fmt(Math.floor(daysFit / days.length * 100))} %).`
    : `Die Batterie reicht an allen ${fmt(days.length)} Fahrtagen ohne Zwischenladen.`;
  fillList($('check-values'), [
    ['Nutzbare Energie je Ladung', `${fmt(usable, 1)} kWh`],
    ['Einzelfahrten ohne Zwischenladen', `${fmt(tripsFit)} von ${fmt(count)}`],
    ['Größter Bedarf einer Fahrt', `${fmt(longest.energy, 1)} kWh, ${fmt(km(longest.trip.sum))} km`],
    ['Nötige Batterie für 95 % der Fahrtage', `${fmt(Math.ceil(needed))} kWh`],
  ]);
  $('check-power').textContent = describePower(trips, vehicle);

  const largest = Math.max(usable, ...days.map(d => d.energy));
  const step = [5, 10, 20, 50, 100, 200, 500].find(s => largest / s <= 16) || 1000;
  const bins = Array.from({ length: Math.floor(largest / step) + 1 }, (_, i) => ({ from: i * step, fits: 0, exceeds: 0 }));
  for (const day of days) bins[Math.max(0, Math.floor(day.energy / step))][day.energy <= usable ? 'fits' : 'exceeds']++;
  const amount = n => `${fmt(n)} ${n === 1 ? 'Fahrtag' : 'Fahrtage'}`;
  drawChart($('check-chart'), {
    label: `Fahrtage nach Energiebedarf, nutzbar sind ${fmt(usable, 1)} kWh`,
    max: Math.max(4, ...bins.map(b => b.fits + b.exceeds)),
    minSlot: 18,
    columns: bins.map(b => ({
      tick: `${b.from}\u2013${b.from + step}`,
      description: `${span(b.from, step)} kWh: ${amount(b.fits + b.exceeds)}${b.exceeds ? `, davon ${fmt(b.exceeds)} über der nutzbaren Energie` : ''}`,
      tooltip: () => [
        el('strong', '', amount(b.fits + b.exceeds)),
        el('p', '', `${span(b.from, step)} kWh`),
        ...(b.exceeds ? [el('p', '', `davon ${fmt(b.exceeds)} über der nutzbaren Energie`)] : []),
      ],
    })),
    draw(root, x, y, slot) {
      const at = x(usable / step - 0.5), top = 10, right = at > x(bins.length - 1) - 90;
      root.append(
        svg('line', { class: 'limit', x1: at, x2: at, y1: top, y2: y(0) }),
        svg('text', { x: at + (right ? -6 : 6), y: top + 6, 'text-anchor': right ? 'end' : 'start' }, `nutzbar ${fmt(usable, 1)} kWh`),
      );
      const width = Math.min(24, slot - 4);
      bins.forEach((b, i) => {
        const gap = b.fits && b.exceeds ? 2 : 0;
        if (b.fits) root.append(svg('rect', { class: 'part fits', x: x(i) - width / 2, y: y(b.fits), width, height: y(0) - y(b.fits), rx: 2 }));
        // Einzelne Tage wären neben hohen Balken kaum zu sehen, deshalb steht die Anzahl darüber.
        if (slot >= 24 && b.fits + b.exceeds) root.append(svg('text', { class: 'cap', x: x(i), y: y(b.fits + b.exceeds) - 6, 'text-anchor': 'middle' }, fmt(b.fits + b.exceeds)));
        if (b.exceeds) root.append(svg('rect', { class: 'part exceeds', x: x(i) - width / 2, y: y(b.fits + b.exceeds), width, height: Math.max(1, y(b.fits) - y(b.fits + b.exceeds) - gap), rx: 2 }));
      });
    },
  });

  fillTable($('check-table'), ['Tag', 'Fahrten', 'Strecke in km', 'Bedarf in kWh', 'Zwischenladen in kWh'],
    [...over].sort((a, b) => b.energy - a.energy).map(d => [
      formatDate(d.first), fmt(d.trips), fmt(d.distance), fmt(d.energy, 1), `mindestens ${fmt(d.energy - usable, 1)}`,
    ]));
}

/* ---------- Vergleich zweier Zeiträume ---------- */

const SEASONS = {
  a: { name: 'Sommer', at: 'im Sommer', hint: 'Juni bis August', months: ['06', '07', '08'] },
  b: { name: 'Winter', at: 'im Winter', hint: 'Dezember bis Februar', months: ['12', '01', '02'] },
};

/** ["2026-01", "2026-02", "2026-12"] wird zu "Jan., Feb., Dez. 2026". */
function listMonths(months) {
  const short = key => new Intl.DateTimeFormat('de-DE', { month: 'short', timeZone: 'UTC' }).format(new Date(`${key}-01T00:00:00Z`));
  return months.map((key, i) => {
    const next = months[i + 1];
    return short(key) + (next && next.slice(0, 4) === key.slice(0, 4) ? '' : ` ${key.slice(0, 4)}`);
  }).join(', ');
}

function comparePeriods() {
  const custom = $('compare-mode').value === 'custom';
  return ['a', 'b'].map(id => {
    const from = $(`${id}-from`).value, to = $(`${id}-to`).value;
    const inside = custom
      ? day => (!from || day >= from) && (!to || day <= to)
      : day => SEASONS[id].months.includes(day.slice(5, 7));
    const trips = state.trips.filter(t => inside(dayOf(t.samples[0])));
    const total = newSum(), bySpeed = new Map();
    for (const trip of trips) {
      for (const s of trip.samples) {
        if (!s.dt) continue;
        addTo(total, s);
        if (s.speed < SPEED_START) continue;
        const v = Math.floor(s.speed / SPEED_STEP) * SPEED_STEP;
        if (!bySpeed.has(v)) bySpeed.set(v, newSum());
        addTo(bySpeed.get(v), s);
      }
    }
    // Die Jahreszeit nennt nur Monate, für die es Fahrten gibt.
    const months = [...new Set(trips.map(t => dayOf(t.samples[0]).slice(0, 7)))].sort();
    return {
      key: `period-${id}`, trips, total, bySpeed,
      name: custom ? `Zeitraum ${id.toUpperCase()}` : SEASONS[id].name,
      at: custom ? `in Zeitraum ${id.toUpperCase()}` : SEASONS[id].at,
      hint: custom ? '' : ` (${months.length ? listMonths(months) : SEASONS[id].hint})`,
    };
  });
}

/**
 * Mehrverbrauch von B gegenüber A in Prozent, wenn beide gleich schnell gefahren wären:
 * je Geschwindigkeitsbereich verglichen und mit der gemeinsamen Strecke gewichtet.
 */
function sameSpeedChange(a, b) {
  let energyA = 0, energyB = 0, shared = 0;
  for (const [v, sumA] of a.bySpeed) {
    const sumB = b.bySpeed.get(v);
    if (!sumB || !isCovered(sumA) || !isCovered(sumB)) continue;
    const weight = km(sumA) + km(sumB);
    energyA += consumption(sumA) * weight;
    energyB += consumption(sumB) * weight;
    shared += weight;
  }
  return { change: energyA > 0 ? (energyB / energyA - 1) * 100 : NaN, share: shared / (km(a.total) + km(b.total)) * 100 };
}

function renderCompare() {
  const [a, b] = comparePeriods();
  const lacking = [a, b].filter(p => !isCovered(p.total));
  $('compare-body').hidden = lacking.length > 0;
  $('compare-note').textContent = '';
  if (lacking.length) {
    $('compare-verdict').textContent = `Zu wenig Daten für ${lacking.map(p => p.name + p.hint).join(' und ')}.`;
    return;
  }

  const useA = consumption(a.total), useB = consumption(b.total);
  const { change, share } = sameSpeedChange(a, b);
  const compared = x => (Math.abs(x) < 0.5 ? `gleich hoch wie ${a.at}` : `${fmt(Math.abs(x))} % ${x > 0 ? 'höher' : 'niedriger'} als ${a.at}`);
  const pace = a.trips[0].summary ? 'gleichem mittlerem Tempo' : 'gleichem Tempo';
  const At = b.at[0].toUpperCase() + b.at.slice(1);
  $('compare-verdict').textContent = Number.isFinite(change)
    ? `${At} ist der Verbrauch bei ${pace} ${compared(change)}.`
    : `${b.name} und ${a.name} haben keinen gemeinsamen Geschwindigkeitsbereich.`;

  const signed = (x, digits) => {
    const text = fmt(x, digits);
    return x > 0 && /[1-9]/.test(text) ? `+${text}` : text;
  };
  const line = (label, value, digits) => {
    const x = value(a), y = value(b);
    return [label, fmt(x, digits), fmt(y, digits), signed(y - x, digits)];
  };
  fillTable($('compare-table'), ['', a.name, b.name, 'Differenz'], [
    line('Fahrten', p => p.trips.length, 0),
    line('Strecke in km', p => km(p.total), 0),
    line('Verbrauch in kWh/100 km', p => consumption(p.total), 1),
    line('Reichweite in km', p => METRICS.range.value(p.total), 0),
    line('Mittlere Geschwindigkeit in km/h', p => p.total.speedSeconds / p.total.seconds, 0),
    line('Mittlere Temperatur in °C', p => meanTemp(p.total), 1),
  ]);
  $('compare-note').textContent = `Über alle Fahrten ist der Verbrauch ${b.at} ${compared((useB / useA - 1) * 100)}.`
    + (Number.isFinite(change) ? ` Der Vergleich bei ${pace} nutzt ${fmt(share)} % der Strecke.` : '');

  const used = [...a.bySpeed.keys(), ...b.bySpeed.keys()];
  const speeds = [];
  if (used.length) for (let v = Math.min(...used); v <= Math.max(...used); v += SPEED_STEP) speeds.push(v);
  drawSpeedLines({
    host: $('compare-chart'), legend: $('compare-legend'), table: $('compare-speed-table'),
    label: `Verbrauch über Geschwindigkeit, ${a.name} und ${b.name}`, speeds,
    series: [a, b].map(p => ({ key: p.key, name: p.name, label: p.name + p.hint, values: speeds.map(v => coveredConsumption(p.bySpeed.get(v))) })),
  });
}

/** Eigene Zeiträume beginnen mit der ersten und zweiten Hälfte der Daten. */
function presetCompare(days) {
  const from = Date.parse(days[0]), to = Date.parse(days[days.length - 1]);
  const iso = t => new Date(t).toISOString().slice(0, 10);
  const middle = from + Math.floor((to - from) / 2 / 86400000) * 86400000;
  $('a-from').value = days[0];
  $('a-to').value = iso(middle);
  $('b-from').value = iso(middle + 86400000);
  $('b-to').value = days[days.length - 1];
  $('compare-mode').value = 'season';
  $('compare-custom').hidden = true;
}

/* ---------- Fahrtenliste ---------- */

const formatStart = s => new Intl.DateTimeFormat('de-DE', {
  day: '2-digit', month: '2-digit', year: 'numeric', ...(s.dayOnly ? {} : { hour: '2-digit', minute: '2-digit' }), ...(s.zoned ? {} : { timeZone: 'UTC' }),
}).format(s.t);

const TRIP_COLUMNS = [
  { key: 'id', label: 'Fahrt', value: t => t.id, show: t => t.id },
  { key: 'start', label: 'Start', value: t => t.samples[0].t, show: t => formatStart(t.samples[0]) },
  { key: 'duration', label: 'Dauer', value: t => t.sum.seconds, show: t => formatDuration(t.sum.seconds) },
  { key: 'distance', label: 'Strecke in km', value: t => km(t.sum), show: t => fmt(km(t.sum), 1) },
  { key: 'consumption', label: 'kWh/100 km', value: t => consumption(t.sum), show: t => fmt(consumption(t.sum), 1) },
  { key: 'speed', label: 'Mittel km/h', value: t => t.sum.speedSeconds / t.sum.seconds, show: t => fmt(t.sum.speedSeconds / t.sum.seconds) },
  { key: 'temp', label: 'Mittel °C', value: t => meanTemp(t.sum), show: t => `${t.approximate ? '≈ ' : ''}${fmt(meanTemp(t.sum), 1)}` },
];

function renderTrips() {
  const { key, direction } = state.sort;
  const column = TRIP_COLUMNS.find(c => c.key === key);
  const collator = new Intl.Collator('de', { numeric: true });
  const sorted = state.result.trips.map(trip => ({ trip, value: column.value(trip) })).sort((a, b) => {
    if (typeof a.value === 'string') return direction * collator.compare(a.value, b.value);
    // Nicht bestimmbare Werte stehen immer am Ende.
    if (!Number.isFinite(a.value) || !Number.isFinite(b.value)) return Number.isFinite(b.value) - Number.isFinite(a.value);
    return direction * (a.value - b.value);
  });

  document.querySelectorAll('#trips thead th').forEach(th => {
    if (th.dataset.key === key) th.setAttribute('aria-sort', direction > 0 ? 'ascending' : 'descending');
    else th.removeAttribute('aria-sort');
  });
  $('trips').tBodies[0].replaceChildren(...sorted.map(({ trip }) => {
    const tr = el('tr');
    tr.trip = trip;
    TRIP_COLUMNS.forEach((c, i) => {
      const td = el('td', '', i ? c.show(trip) : undefined);
      if (!i) {
        const button = el('button', '', trip.id);
        button.type = 'button';
        button.title = trip.id;
        td.append(button);
        if (trip.doubts && trip.doubts.length) td.append(el('span', 'doubt', `prüfen: ${trip.doubts.join(', ')}`));
      }
      tr.append(td);
    });
    return tr;
  }));
  updateSelectedRow();
}

function updateSelectedRow() {
  for (const tr of $('trips').tBodies[0].rows) {
    const selected = tr.trip === state.marked;
    tr.classList.toggle('selected', selected);
    tr.querySelector('button').setAttribute('aria-pressed', selected);
  }
}

function markTrip(trip) {
  state.marked = trip;
  renderMap();
  updateSelectedRow();
  if (!trip) return;
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  $('map-title').closest('.card').scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'nearest' });
  const first = $('map').querySelector('td.marked');
  if (first) $('map-scroll').scrollLeft = first.offsetLeft - 120;
}

/* ---------- Zeitraum ---------- */

/** Eine Fahrt gehört zu dem Tag, an dem sie beginnt. "Letzte 30 Tage" zählt ab der letzten Fahrt in den Daten. */
function filteredTrips() {
  const range = $('range').value;
  if (range === 'all' || !state.trips.length) return state.trips;
  const days = state.trips.map(t => dayOf(t.samples[0]));
  let from = $('from').value, to = $('to').value;
  if (range !== 'custom') {
    const end = new Date(`${days.reduce((a, b) => (b > a ? b : a))}T00:00:00Z`);
    end.setUTCDate(end.getUTCDate() - Number(range) + 1);
    from = end.toISOString().slice(0, 10);
    to = '';
  }
  return state.trips.filter((t, i) => (!from || days[i] >= from) && (!to || days[i] <= to));
}

function applyFilter() {
  state.result = evaluate(filteredTrips());
  if (!state.result.trips.includes(state.marked)) state.marked = null;
  state.focus = null;
  renderKpis(state.result);
  renderMap();
  renderInsight();
  renderForecast();
  renderCheck();
  renderCharts();
  renderTrips();
  renderPeriod();
  $('export').disabled = !state.result.cells.size;
}

/* ---------- Export ---------- */

/** Eine Zeile je Feld, mit Semikolon, Dezimalkomma und BOM, damit deutsches Excel die Datei direkt öffnet. */
function exportCsv() {
  const { cells, speeds, temps, model, demo, tripCount } = state.result;
  const number = (x, digits) => (Number.isFinite(x) ? x.toFixed(digits).replace('.', ',') : '');
  const triple = sum => ['consumption', 'range', 'power'].map(key => number(METRICS[key].value(sum), METRICS[key].digits));
  const rows = [[
    'Geschwindigkeit von km/h', 'Geschwindigkeit bis km/h', 'Temperatur von °C', 'Temperatur bis °C', 'Datenlage',
    'Messdauer min', 'Strecke km', 'Messung kWh/100 km', 'Messung Reichweite km', 'Messung kW',
    'Modell kWh/100 km', 'Modell Reichweite km', 'Modell kW', 'Batteriekapazität kWh', 'Herkunft',
  ]];
  const origin = demo && demo === tripCount ? 'Demodaten' : demo ? 'teilweise Demodaten' : state.example ? 'Beispieldaten' : state.result.summary ? 'Fahrtmittelwerte' : 'importierte Daten';
  for (const t of [...temps].reverse()) {
    for (const v of speeds) {
      const cell = cells.get(`${v}|${t}`);
      const covered = Boolean(cell) && isCovered(cell);
      rows.push([
        v, v + SPEED_STEP, t, t + TEMP_STEP, covered ? 'gedeckt' : cell ? 'zu wenig Daten' : 'keine Messung',
        number(cell ? cell.seconds / 60 : 0, 1), number(cell ? km(cell) : 0, 1),
        ...(covered ? triple(cell) : ['', '', '']),
        ...(model.coefficients ? triple(modelCell(v, t)) : ['', '', '']),
        number(activeVehicle().capacity, 1), origin,
      ]);
    }
  }
  const blob = new Blob([`\uFEFF${rows.map(row => row.join(';')).join('\r\n')}\r\n`], { type: 'text/csv;charset=utf-8' });
  const link = el('a');
  link.href = URL.createObjectURL(blob);
  link.download = `wattup-kennfeld-${dayOf(state.result.first)}-bis-${dayOf(state.result.last)}.csv`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10000);
}

function renderPeriod() {
  const { first, last, tripCount, demo: demoCount } = state.result;
  const all = state.trips.length;
  const count = tripCount === all ? '' : `, ${fmt(tripCount)} von ${fmt(all)} Fahrten`;
  const from = first && formatDate(first), to = last && formatDate(last);
  $('period').textContent = first ? `${from === to ? from : `${from} bis ${to}`}${count}` : 'Keine Fahrten im gewählten Zeitraum';

  const { summary } = state.result;
  const weather = state.result.trips.some(t => t.samples[0].weather);
  $('kind').hidden = !summary;
  if (summary) {
    $('kind').replaceChildren(
      el('strong', '', 'Fahrtmittelwerte'),
      ` Jede Fahrt zählt mit ihrem Durchschnitt. Das Kennfeld zeigt ganze Fahrten mit Ampeln und Tempowechseln, nicht den Verbrauch bei konstantem Tempo.${weather ? ' Die Temperatur stammt aus Wetterdaten, nicht aus dem Fahrzeug.' : ''}`,
    );
  }
  $('f-speed-label').textContent = summary ? 'Mittlere Geschwindigkeit der Fahrt' : 'Geschwindigkeit';
  $('speed-note').textContent = `kWh/100 km ${summary ? 'nach mittlerer Geschwindigkeit der Fahrt' : 'aus Messwerten'}, je Temperaturband`;

  const demo = $('demo');
  demo.hidden = !demoCount && !state.example;
  if (demoCount) {
    demo.replaceChildren(
      el('strong', '', 'Demodaten'),
      ` ${demoCount === tripCount ? 'Alle Fahrten sind' : `${fmt(demoCount)} von ${fmt(tripCount)} Fahrten sind`} simuliert. Die Werte sagen nichts über ein echtes Auto aus.`,
    );
  } else if (state.example) {
    demo.replaceChildren(el('strong', '', 'Beispieldaten'), ' Echte Fahrten eines Elektroautos. Lade deine eigene CSV, um deine Fahrten auszuwerten.');
  }
}

function renderReport(source, skipped, gaps, duplicates) {
  const summary = state.trips[0].summary;
  const skippedCount = Object.values(skipped).reduce((a, b) => a + b, 0);
  const rows = [
    [source.length > 1 ? 'Dateien' : 'Datei', source.join(', ')],
    ['Fahrten', fmt(state.trips.length)],
    ...(summary ? [] : [['Messpunkte', fmt(state.trips.reduce((sum, t) => sum + t.samples.length, 0))]]),
    ['Übersprungene Zeilen', fmt(skippedCount)],
    ...(summary ? [] : [[`Lücken über ${MAX_GAP_S} s`, fmt(gaps)]]),
  ];
  if (duplicates) rows.push(['Doppelte Zeilen', fmt(duplicates)]);
  fillList($('report'), rows);

  $('checks-title').hidden = $('checks').hidden = !summary;
  if (!summary) return;
  const count = test => state.trips.filter(test).length;
  const doubt = text => fmt(count(t => t.doubts.some(d => d.startsWith(text))));
  fillList($('checks'), [
    ['Strecke unstimmig', doubt('Strecke')],
    ['Überschneidungen', state.trips.some(t => t.samples[0].dayOnly) ? 'ohne Uhrzeit offen' : doubt('überschneidet')],
    ['Verbrauch ungewöhnlich', doubt('ungewöhnlich')],
    ['Ohne Temperatur', fmt(count(t => t.samples[0].temp === null))],
    [`Temperatur genähert (≈)`, fmt(count(t => t.approximate))],
  ]);
}

function fillList(list, rows) {
  list.replaceChildren(...rows.map(([label, value]) => {
    const div = el('div');
    div.append(el('dt', '', label), el('dd', '', value));
    return div;
  }));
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

  // Mittelwerte und Messreihen derselben Fahrten würden doppelt zählen, deshalb nie zusammen auswerten.
  const { summary } = loaded[0];
  for (let i = loaded.length - 1; i > 0; i--) {
    if (loaded[i].summary === summary) continue;
    addMessage('error', `${loaded[i].name} wurde nicht geladen.`, ['Fahrtmittelwerte und fortlaufende Messwerte lassen sich nur getrennt auswerten. Lade die Datei einzeln.']);
    loaded.splice(i, 1);
  }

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

  const { trips, gaps, duplicates } = summary ? buildSummaryTrips(samples) : buildTrips(samples);
  state.trips = trips;
  state.example = published && trips.every(t => !t.demo);
  // Neue Daten beginnen ungefiltert, sonst könnte ein alter Zeitraum alles ausblenden.
  $('range').value = 'all';
  $('custom-range').hidden = true;
  const days = trips.map(t => dayOf(t.samples[0])).sort();
  $('from').value = days[0];
  $('to').value = days[days.length - 1];
  presetCompare(days);
  applyFilter();
  renderCompare();
  presetForecast();
  renderForecast();
  renderReport(loaded.map(f => f.name), skipped, gaps, duplicates);

  const skippedText = describeSkipped(skipped);
  if (skippedText) {
    const n = Object.values(skipped).reduce((a, b) => a + b, 0);
    addMessage('warning', n === 1 ? '1 Zeile wurde übersprungen.' : `${fmt(n)} Zeilen wurden übersprungen.`, [skippedText]);
  }
  if (summary) {
    const missing = trips.filter(t => t.samples[0].temp === null).length;
    if (missing) {
      addMessage('warning', missing === trips.length ? 'Die Außentemperatur fehlt.' : `Bei ${fmt(missing)} von ${fmt(trips.length)} Fahrten fehlt die Außentemperatur.`, [
        'Diese Fahrten zählen in Kennzahlen, Monaten und Fahrtenliste, aber nicht in Kennfeld und Modell. Ergänze dafür die Spalte aussentemperatur_c.',
      ]);
    }
    const doubtful = trips.filter(t => t.doubts.length).length;
    if (doubtful) addMessage('warning', doubtful === 1 ? '1 Fahrt ist auffällig.' : `${fmt(doubtful)} Fahrten sind auffällig.`, ['Sie sind in der Fahrtenliste mit „prüfen“ markiert und werden mitgerechnet.']);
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

function setUpFilterAndTrips() {
  $('range').addEventListener('change', () => {
    $('custom-range').hidden = $('range').value !== 'custom';
    if (state.result) applyFilter();
  });
  for (const id of ['from', 'to']) $(id).addEventListener('change', () => { if (state.result) applyFilter(); });
  for (const id of ['check-start', 'check-reserve']) $(id).addEventListener('input', () => { if (state.result) renderCheck(); });
  $('compare-mode').addEventListener('change', () => {
    $('compare-custom').hidden = $('compare-mode').value !== 'custom';
    if (state.result) renderCompare();
  });
  for (const id of ['a-from', 'a-to', 'b-from', 'b-to']) $(id).addEventListener('change', () => { if (state.result) renderCompare(); });
  $('export').addEventListener('click', () => { if (state.result && state.result.cells.size) exportCsv(); });

  const head = el('tr');
  head.append(...TRIP_COLUMNS.map(c => {
    const th = el('th'), button = el('button', '', c.label);
    th.scope = 'col';
    th.dataset.key = c.key;
    button.type = 'button';
    button.addEventListener('click', () => {
      const { key, direction } = state.sort;
      state.sort = { key: c.key, direction: key === c.key ? -direction : c.key === 'id' ? 1 : -1 };
      if (state.result) renderTrips();
    });
    th.append(button);
    return th;
  }));
  $('trips').tHead.replaceChildren(head);
  $('trips').tBodies[0].addEventListener('click', e => {
    const row = e.target.closest('tr');
    if (row) markTrip(row.trip === state.marked ? null : row.trip);
  });
  $('unmark').addEventListener('click', () => { markTrip(null); $('map').querySelector('td[tabindex="0"]').focus({ preventScroll: true }); });

  let width = 0;
  new ResizeObserver(() => {
    const now = $('speed-chart').clientWidth;
    if (now === width) return;
    width = now;
    if (state.result) { renderCheck(); renderCharts(); renderCompare(); }
  }).observe($('speed-chart'));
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
    $('v-power').value = vehicle && vehicle.power ? vehicle.power : '';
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
    const values = { name: $('v-name').value.trim(), capacity: $('v-capacity').valueAsNumber, power: $('v-power').valueAsNumber || undefined };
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

// vergleich.html nutzt dieselben Rechenregeln, hat aber einen eigenen Ablauf.
if ($('map')) {
  setUpVehicles();
  setUpFilterAndTrips();
  setUpMap();
  setUpControls();
  loadStartData();
}
