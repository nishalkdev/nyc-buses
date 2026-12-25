'use strict';
/* Subway trains, stations and line status. Shares its helpers and state with index.html. */

/* ---------- the subway map ---------- */
let SUB = null, stations = [], lineInfo = new Map(), segPaths = new Map(), before = new Map(), hopTime = new Map(), stationNo = new Map();
const trains = new Map();
let trainTime = 0, trainError = '', trainAlerts = [], lifts = null, atStation = new Map();
const SAME = { '6X': '6', '7X': '7', FX: 'F' };
const lineOf = r => SAME[r] || r;
const lineName = r => SAME[r] ? SAME[r] + ' Exp' : lineInfo.get(r)?.name || r;
const lineColor = r => lineInfo.get(r)?.color || '#6e7277';
const inkOn = hex => { const n = parseInt(hex.slice(1), 16); return (n >> 16) * .3 + (n >> 8 & 255) * .59 + (n & 255) * .11 > 150 ? '#14181f' : '#fff'; };
const lineTag = r => `<span class="tag sub" style="background:${lineColor(r)};color:${inkOn(lineColor(r))}">${esc(lineName(r))}</span>`;
const pairKey = (a, b) => a * 1000 + b;

const loadSubway = fetch('/subway.json').then(r => r.json()).then(d => new Promise(ok => document.readyState === 'loading' ? addEventListener('DOMContentLoaded', () => ok(d)) : ok(d))).then(d => {
  SUB = d;
  stations = d.stations.map(([id, name, lat, lon, hub, routes], i) => ({ i, id, name, lat, lon, hub, routes: [...new Set(routes.split(' ').filter(Boolean).map(lineOf))] }));
  stations.forEach(s => { stationNo.set(s.id, s.i); s.group = stations.filter(o => o.hub === s.hub); });
  d.routes.forEach(([id, name, long, c]) => lineInfo.set(id, { id, name, long, c, color: d.colors[c] }));
  d.segs.forEach(([a, b, line, t]) => { segPaths.set(pairKey(a, b), line); hopTime.set(pairKey(a, b), t); });
  // Which station a train came from, judged by where it is going next.
  for (const [route, dir, seq, , svc] of d.table) {
    const n = Object.values(svc).reduce((a, s) => a + s.length, 0);
    for (let i = 1; i < seq.length; i++) for (const k of [`${route}${dir}|${seq[i]}|${seq[i + 1] ?? ''}`, `${route}${dir}|${seq[i]}`, `${dir}|${seq[i]}`]) {
      const m = before.get(k) || before.set(k, new Map()).get(k); m.set(seq[i - 1], (m.get(seq[i - 1]) || 0) + n);
    }
  }
  for (const [k, m] of before) before.set(k, [...m].sort((a, b) => b[1] - a[1])[0][0]);
  drawSubway(); render(); if (trainTime === 0) pollTrains();
}).catch(() => { trainError = 'The subway map could not load.'; });
const cameFrom = (t, a, b) => before.get(`${t.route}${t.dir}|${a}|${b ?? ''}`) ?? before.get(`${t.route}${t.dir}|${a}`) ?? before.get(`${t.dir}|${a}`);
function segPath(a, b) {
  const k = pairKey(a, b), p = segPaths.get(k);
  if (p && typeof p !== 'string') return p;
  const s = stations[a], e = stations[b], made = makePath(p ? decode(p) : [[mx(s.lon), my(s.lat)], [mx(e.lon), my(e.lat)]]);
  segPaths.set(k, made);
  return made;
}
const joined = new Map();
function trackPath(a, b, c) { // the hop b→c, with the hop before it for the back of the train
  const k = a == null ? 'x' + pairKey(b, c) : a * 1e6 + pairKey(b, c);
  let p = joined.get(k);
  if (!p) {
    const tail = a == null ? null : segPath(a, b), hop = segPath(b, c);
    p = makePath(tail ? [...tail.pts, ...hop.pts.slice(1)] : hop.pts); p.start = tail ? tail.len : 0; p.hop = hop.len;
    if (joined.size > 4000) joined.clear();
    joined.set(k, p);
  }
  return p;
}

/* ---------- live trains ---------- */
const DWELL = 25;
function applyTrains(d) {
  const seen = new Set(); atStation = new Map();
  for (const [id, route, dir, running, standing, seenAt, ids, gaps] of d.rows) {
    let clock = d.t; const stops = [], at = [];
    ids.split(' ').forEach((s, i) => { clock += gaps[i]; const n = stationNo.get(s); if (n !== undefined) { stops.push(n); at.push(clock); } });
    if (!stops.length) continue;
    seen.add(id);
    const t = trains.get(id) || { id, f: null };
    Object.assign(t, { route, line: lineOf(route), dir, running: !!running, standing: !!standing, seen: seenAt == null ? null : d.t + seenAt, stops, at, dest: stations[stops[stops.length - 1]].name });
    trains.set(id, t);
    stops.forEach((s, k) => { if (k < stops.length - 1) (atStation.get(s) || atStation.set(s, []).get(s)).push([t, k]); });
  }
  for (const id of trains.keys()) if (!seen.has(id)) trains.delete(id);
  trainTime = d.t;
}
const nextStop = (t, now) => { let k = 0; while (k < t.stops.length - 1 && now > t.at[k] + DWELL && !(k === 0 && t.standing && now < t.at[0] + 90)) k++; return k; };
// Trains do not share GPS. This places one on its track from the times the MTA expects it at each station.
function placeTrain(t, now, dt) {
  const k = nextStop(t, now), next = t.stops[k], prev = k ? t.stops[k - 1] : cameFrom(t, next, t.stops[k + 1]);
  t.k = k;
  if (prev === undefined || prev === next) { // waiting at its first station
    const to = t.stops[k + 1]; if (to === undefined || !t.running) { t.now = null; return; }
    t.path = trackPath(null, next, to); t.s = Math.min(t.path.len * .9, 150 * UNIT); t.f = null;
  } else {
    const run = Math.max(30, hopTime.get(pairKey(prev, next)) || segPath(prev, next).len / UNIT / 10), left = Math.max(k ? t.at[k - 1] + DWELL : 0, t.at[k] - run);
    let f = clamp((now - left) / Math.max(20, t.at[k] - left), 0, 1); f = f * f * (3 - 2 * f) * .5 + f * .5; // pull away and brake gently
    if (k === 0 && t.standing) f = 1;
    const key = pairKey(prev, next);
    if (t.f == null || t.key !== key) t.f = t.f != null && t.last === prev ? 0 : f;
    else if (Math.abs(f - t.f) > .5) t.f = f;
    else t.f += (f - t.f) * Math.min(1, dt * 1.2); // ease into a corrected time instead of jumping
    t.key = key; t.last = next;
    t.path = trackPath(cameFrom(t, prev, next), prev, next); t.s = t.path.start + t.path.hop * t.f;
  }
  t.now = along(t.path, t.s);
}
const shownTrain = t => {
  if (!t.now) return false;
  if (view.name === 'line') return t.line === view.id;
  if (view.name === 'train') return t.line === view.line;
  if (view.name === 'trip') return view.uses.has(t.id);
  return view.name !== 'route' && view.name !== 'bus' && mode !== 'bus';
};

function carMesh() {
  const { v, tri, box } = meshTools();
  const steel = [.74,.77,.82], glass = [.10,.13,.18], dark = [.06,.07,.10], paint = [1,1,1], L = 8.7;
  const shape = [[-1.4,.55,steel],[-1.4,1.05,paint],[-1.4,1.35,steel],[-1.4,1.75,glass],[-1.36,2.65,steel],[-1.28,3.0,paint],[-.95,3.35,paint],[.95,3.35,paint],[1.28,3.0,steel],[1.36,2.65,glass],[1.4,1.75,steel],[1.4,1.35,paint],[1.4,1.05,steel],[1.4,.55,steel]];
  for (let i = 0; i < shape.length - 1; i++) {
    const [ya, za, c] = shape[i], [yb, zb] = shape[i + 1], l = Math.hypot(yb - ya, zb - za), n = [0, -(zb - za) / l, (yb - ya) / l], q = [[-L,ya,za],[L,ya,za],[L,yb,zb],[-L,yb,zb]], t = c === paint ? 1 : 0;
    tri(q[0], q[1], q[2], n, c, t); tri(q[0], q[2], q[3], n, c, t);
  }
  for (const [x, nx] of [[-L, -1], [L, 1]]) for (let i = 1; i < shape.length - 1; i++) tri([x, shape[0][0], shape[0][1]], [x, shape[i][0], shape[i][1]], [x, shape[i + 1][0], shape[i + 1][1]], [nx, 0, 0], steel, 0);
  for (const x of [-6.3,-2.1,2.1,6.3]) for (const y of [-1.45, 1.38]) { box(x - .65, x + .65, y, y + .07, .6, 2.62, steel); box(x - .5, x - .06, y - .01, y + .09, 1.6, 2.45, glass); box(x + .06, x + .5, y - .01, y + .09, 1.6, 2.45, glass); }
  for (const [x, s] of [[L, 1], [-L, -1]]) {
    const at = (a, b) => s > 0 ? [x + a, x + b] : [x - b, x - a];
    box(...at(0, .06), -1.1, -.5, 1.7, 2.6, glass); box(...at(0, .06), .5, 1.1, 1.7, 2.6, glass); box(...at(0, .05), -.36, .36, .7, 2.65, dark);
    for (const y of [-1.15, .85]) box(...at(0, .08), y, y + .3, .8, 1.05, s > 0 ? [1,.98,.86] : [.85,.1,.08]);
    box(...at(-.4, .35), -.9, .9, .35, .9, dark);
  }
  for (const x of [-5.8, 5.8]) box(x - 1.4, x + 1.4, -1.2, 1.2, .1, .62, dark);
  box(-6.5, -3, -.7, .7, 3.33, 3.55, steel); box(3, 6.5, -.7, .7, 3.33, 3.55, steel);
  return meshDone(v, tri, 9.6, 2.1);
}
let trainClock = 0;
const rgb = new Map(), rgbOf = hex => rgb.get(hex) || rgb.set(hex, [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255 * .95)).get(hex);
function trainInstances(cx, cy, zoom) {
  const now = Date.now() / 1000, dt = Math.min(2, now - trainClock); trainClock = now;
  const size = Math.max(1, lengthPx(zoom) * 1.15 * metresPerPx(zoom) / 18), gap = 18.4 * size, count = clamp(Math.round(148 / gap), 2, 8), out = [];
  for (const t of trains.values()) {
    placeTrain(t, now, dt);
    if (!shownTrain(t)) continue;
    const col = rgbOf(lineColor(t.route)); // cars trail behind the front along the same track
    for (let i = 0; i < count; i++) {
      const s = t.s - (i + .5) * gap * UNIT; if (s < 0 && i > 1) break;
      const p = along(t.path, Math.max(0, s)), a = p[2] * RAD;
      if (i === 0) t.now = p;
      out.push(p[0] - cx, p[1] - cy, Math.sin(a), Math.cos(a), col[0], col[1], col[2], 0);
    }
  }
  return { data: out, size: UNIT * size };
}

/* ---------- lines and stations on the map ---------- */
let subLines = null;
function lineFeatures() {
  if (!subLines) subLines = SUB.lines.flatMap(([cs, line]) => { const pts = decode(line).map(p => [lonOf(p[0]), latOf(p[1])]); return cs.map((c, i) => ({ type: 'Feature', properties: { c, color: SUB.colors[c], o: i - (cs.length - 1) / 2 }, geometry: { type: 'LineString', coordinates: pts } })); });
  return { type: 'FeatureCollection', features: subLines };
}
const stationFeatures = () => ({ type: 'FeatureCollection', features: stations.map(s => ({ type: 'Feature', properties: { i: s.i, name: s.name, big: s.routes.length > 2 ? 1 : 0, r: ' ' + s.routes.join(' ') + ' ', on: view.name === 'station' && stations[view.id]?.hub === s.hub }, geometry: { type: 'Point', coordinates: [s.lon, s.lat] } })) });
function addSubwayLayers(under) {
  if (!SUB || !map || map.getSource('sub')) return;
  const c = PALETTE[theme], round = { 'line-cap': 'round', 'line-join': 'round' }, z = (...a) => ['interpolate', ['linear'], ['zoom'], ...a], off = z(10, ['*', ['get', 'o'], 2], 14, ['*', ['get', 'o'], 4.2], 20, ['*', ['get', 'o'], 12]);
  map.addSource('sub', { type: 'geojson', data: lineFeatures() });
  map.addLayer({ id: 'sub-bed', type: 'line', source: 'sub', minzoom: 15, layout: round, paint: { 'line-color': c.street, 'line-width': wide(11, .1), 'line-opacity': .8 } }, under);
  map.addLayer({ id: 'sub-ties', type: 'line', source: 'sub', minzoom: 16.5, paint: { 'line-color': theme === 'dark' ? '#8b93a8' : '#c9ccd4', 'line-width': wide(6, .1), 'line-dasharray': [.12, .35], 'line-opacity': .5 } }, under);
  map.addLayer({ id: 'sub-glow', type: 'line', source: 'sub', layout: round, paint: { 'line-color': ['get', 'color'], 'line-width': z(10, 5, 15, 14, 20, 40), 'line-blur': z(10, 4, 15, 11, 20, 30), 'line-opacity': theme === 'dark' ? .45 : .2, 'line-offset': off } }, under);
  map.addLayer({ id: 'sub-line', type: 'line', source: 'sub', layout: round, paint: { 'line-color': ['get', 'color'], 'line-width': z(10, 1.6, 14, 3.6, 17, 4, 20, 7), 'line-offset': off } }, under);
  map.addSource('stations', { type: 'geojson', data: stationFeatures() });
  map.addLayer({ id: 'stations', type: 'circle', source: 'stations', minzoom: 11.3, paint: { 'circle-radius': z(11, ['+', 1.4, ['get', 'big']], 15, ['case', ['get', 'on'], 12, ['+', 6, ['*', 2, ['get', 'big']]]]), 'circle-color': ['case', ['get', 'on'], '#f5b400', '#fff'], 'circle-stroke-color': '#0d1b36', 'circle-stroke-width': z(11, 1, 15, 3) } });
  if (map.getStyle().glyphs) map.addLayer({ id: 'station-names', type: 'symbol', source: 'stations', minzoom: 13.4, layout: { 'text-field': ['get', 'name'], 'text-font': ['Noto Sans Bold'], 'text-size': z(13, 11, 17, 14), 'text-offset': [0, 1.1], 'text-anchor': 'top', 'text-max-width': 9 }, paint: { 'text-color': c.text, 'text-halo-color': c.halo, 'text-halo-width': 1.6 } });
  styleSubway();
}
const SUB_LAYERS = ['sub-bed', 'sub-ties', 'sub-glow', 'sub-line', 'stations', 'station-names'];
function styleSubway() { // show, hide or dim lines to match what is open
  if (!map?.getLayer('sub-line')) return;
  const line = view.name === 'line' ? view.id : view.name === 'train' ? view.line : null, busOnly = view.name === 'route' || view.name === 'bus', on = line || view.name === 'station' || view.name === 'trip' || (mode !== 'bus' && !busOnly);
  for (const l of SUB_LAYERS) if (map.getLayer(l)) map.setLayoutProperty(l, 'visibility', on ? 'visible' : 'none');
  const c = line && lineInfo.get(line)?.c, dim = view.name === 'trip' ? .14 : 1;
  map.setPaintProperty('sub-line', 'line-opacity', line ? ['case', ['==', ['get', 'c'], c], 1, .13] : dim);
  map.setPaintProperty('sub-glow', 'line-opacity', line ? ['case', ['==', ['get', 'c'], c], .5, 0] : dim < 1 ? 0 : theme === 'dark' ? .45 : .2);
  const f = line ? ['in', ` ${line} `, ['get', 'r']] : view.name === 'trip' ? ['in', ['get', 'i'], ['literal', view.o.legs.flatMap(l => l.kind === 'train' ? l.stops : [])]] : null;
  map.setFilter('stations', f); if (map.getLayer('station-names')) map.setFilter('station-names', f);
  map.getSource('stations').setData(stationFeatures());
}
function drawSubway() { if (map?.isStyleLoaded() || map?.getSource('line')) addSubwayLayers(map.getStyle().layers.find(l => l.type === 'symbol')?.id); }

/* ---------- lists ---------- */
const eta = t => { const s = t - Date.now() / 1000; return s < 30 ? 'Now' : Math.max(1, Math.round(s / 60)) + ' min'; };
function comingTo(group, lines) { // trains on their way to a station, soonest first
  const now = Date.now() / 1000, out = [];
  for (const s of group) for (const [t, k] of atStation.get(s.i) || []) if (t.at[k] > now - 20 && (!lines || lines.has(t.line))) out.push({ t, k, s: s.i, at: t.at[k] });
  return out.sort((a, b) => a.at - b.at);
}
const alertsFor = lines => trainAlerts.filter(a => a.routes.some(r => lines.has(lineOf(r))));
const alertText = s => esc(s).replace(/\[([A-Z0-9]{1,3})\]/g, (m, r) => lineInfo.has(r) ? lineTag(r) : r);
const trainAlertList = list => list.map(a => `<details><summary>${alertText(a.title)}</summary>${a.body ? `<p>${alertText(a.body)}</p>` : ''}</details>`).join('');
const bad = k => /delay|suspend|no .*service|slow|reduced/i.test(k) && !/planned/i.test(k);
const LINES = ['1','2','3','4','5','6','7','A','C','E','B','D','F','M','G','J','Z','L','N','Q','R','W','GS','FS','H','SI'];
function viewStatus() {
  const running = new Set([...trains.values()].filter(t => t.running).map(t => t.line));
  return `<h2>Subway right now</h2><div class="lines">${LINES.map(l => {
    const mine = trainAlerts.filter(a => a.routes.some(r => lineOf(r) === l)), worst = mine.find(a => bad(a.kind)), word = worst ? worst.kind : mine.length ? 'Changes' : trainTime && !running.has(l) ? 'Not running' : 'Good';
    return `<button data-act="line" data-id="${l}">${lineTag(l)}<small class="${worst ? 'late' : mine.length ? 'warn' : word === 'Good' ? 'ok' : ''}">${esc(word.replace('Some ', ''))}</small></button>`;
  }).join('')}</div>${trainAlerts.length ? '<h2>Subway alerts</h2>' + trainAlertList([...trainAlerts].sort((a, b) => bad(b.kind) - bad(a.kind))) : ''}`;
}
const stationItem = (s, m) => {
  const soon = comingTo(s.group).slice(0, 3), lines = [...new Set(s.group.flatMap(x => x.routes))];
  return `<button class="item" data-act="station" data-id="${s.i}"><span class="tag stop">${m == null ? 'Subway' : walkMin(m) + ' min<br>walk'}</span><span><b>${esc(s.name)}</b><span class="chips">${lines.map(lineTag).join('')}</span><small>${soon.map(a => `${esc(lineName(a.t.route))} ${eta(a.at).toLowerCase()}`).join(', ')}</small></span><span class="end">›</span></button>`;
};
function nearStations(p, n = 4) {
  const seen = new Set(), out = [];
  for (const s of stations.map(s => ({ s, m: metres(p, s) })).sort((a, b) => a.m - b.m)) { if (seen.has(s.s.hub)) continue; seen.add(s.s.hub); out.push(s); if (out.length === n) break; }
  return out;
}
function viewStation() {
  const s = stations[view.id]; if (!s) return '<p>Loading station…</p>';
  const lines = [...new Set(s.group.flatMap(x => x.routes))], m = place ? metres(place, s) : Infinity, walk = m < 2500 ? walkMin(m) + 1 : null, groups = new Map();
  for (const a of comingTo(s.group)) { const k = a.s + '|' + a.t.dir; (groups.get(k) || groups.set(k, []).get(k)).push(a); }
  const ids = new Set(s.group.map(x => x.id)), out = lifts?.out.filter(o => o.stops.some(i => ids.has(i))) || [], free = lifts && lifts.stepFree.some(i => ids.has(i)), notes = alertsFor(new Set(lines));
  return `<div class="sign">${esc(s.name)}<span>Subway station${walk ? `, about ${walk - 1} min walk` : ''}</span></div>
  <div class="chips">${lines.map(l => `<button data-act="line" data-id="${l}">${lineTag(l)}</button>`).join('')}</div>
  <div class="row" style="margin-bottom:10px"><button class="btn main" data-act="goto" data-lat="${s.lat}" data-lon="${s.lon}" data-label="${esc(s.name)}" data-station="${s.i}">Directions</button>${star('station', s.id, s.name)}${shareBtn('station', s.id, s.name)}</div>
  ${!trainTime ? `<p>${esc(trainError || 'Loading trains…')}</p>` : groups.size ? [...groups.values()].sort((a, b) => a[0].t.line.localeCompare(b[0].t.line) || a[0].t.dir - b[0].t.dir).map(g => `<h2>Toward ${esc([...new Set(g.map(a => a.t.dest))].slice(0, 2).join(' or '))}</h2>` + g.slice(0, 5).map(a => {
    const left = Math.floor((a.at - Date.now() / 1000) / 60), go = !walk ? '' : left - walk > 0 ? `Leave in ${left - walk} min` : left >= walk - 1 ? 'Leave now' : 'Hard to catch on foot';
    return `<div class="with"><button class="item" data-act="${a.t.running ? 'train' : 'none'}" data-id="${esc(a.t.id)}">${lineTag(a.t.route)}<span><b>${esc(a.t.dest)}</b><small>${[a.t.running ? '' : 'Not left yet', go].filter(Boolean).join(', ')}</small></span><span class="end">${eta(a.at)}</span></button>${bell('train', a.t.id, a.s, `${lineName(a.t.route)} train to ${a.t.dest}`, s.name)}</div>`;
  }).join('')).join('') : '<p>No trains are listed for this station right now.</p>'}
  ${lifts ? `<h2>Elevators</h2><p>${free ? out.length ? '<span class="late">Elevator out of service</span>' : '<span class="ok">Step-free, elevators working</span>' : 'No step-free access here.'}</p>${out.map(o => `<div class="note"><b>${esc(o.serving)}</b><p>${esc(o.reason || '')}${o.back ? `. Expected back ${esc(o.back.split(' ')[0])}` : ''}</p></div>`).join('')}` : ''}
  ${notes.length ? '<h2>Alerts</h2>' + trainAlertList(notes) : ''}`;
}
function viewTrain() {
  const t = trains.get(view.id); if (!t) return '<p>This train finished its trip or stopped reporting.</p>';
  const now = Date.now() / 1000, k = nextStop(t, now), list = t.stops.slice(k, k + 3), notes = alertsFor(new Set([t.line]));
  return `<div class="sign">${esc(lineName(t.route))} to ${esc(t.dest)}<span>${esc(lineInfo.get(t.route)?.long || '')}</span></div>
  <div class="line" style="--c:${lineColor(t.route)}">${list.map((s, i) => `<button data-act="station" data-id="${s}">${esc(stations[s].name)}<small>${i === 0 && t.standing && t.at[k] < now + 45 ? 'At station' : eta(t.at[k + i])}</small></button>`).join('')}</div>
  <div class="row" style="margin:0 0 12px"><button class="btn main" data-act="ride" aria-pressed="${ride}">${ride ? 'Leave the train' : 'Ride along'}</button><button class="btn" data-act="follow" aria-pressed="${follow === t.id && !ride}">Follow</button><button class="btn" data-act="line" data-id="${t.line}">Whole line</button></div>
  <dl><dt>Status</dt><dd>${t.seen && now - t.seen > 240 ? '<span class="late">May be delayed</span>' : t.standing ? 'At a station' : 'Moving'}</dd>${t.seen ? `<dt>Last report</dt><dd>${now - t.seen < 90 ? Math.max(0, Math.round(now - t.seen)) + ' sec ago' : Math.round((now - t.seen) / 60) + ' min ago'}</dd>` : ''}<dt>Position</dt><dd>Estimated from arrival times</dd></dl>
  ${notes.length ? '<h2>Alerts on this line</h2>' + trainAlertList(notes) : ''}
  <details><summary>All ${t.stops.length - k} stops left</summary>${t.stops.slice(k).map((s, i) => `<button class="item" data-act="station" data-id="${s}"><span></span><span><b>${esc(stations[s].name)}</b></span><span class="end">${clockText(t.at[k + i])}</span></button>`).join('')}</details>`;
}
function viewLine() {
  const l = view.id, run = [...trains.values()].filter(t => t.line === l && t.running && t.now), notes = alertsFor(new Set([l])), main = SUB?.table.filter(p => lineOf(p[0]) === l && p[1] === 1).sort((a, b) => b[2].length - a[2].length)[0];
  const row = t => `<button class="item" data-act="train" data-id="${esc(t.id)}">${lineTag(t.route)}<span><b>${esc(t.dest)}</b><small>Next: ${esc(stations[t.stops[t.k || 0]].name)}</small></span><span class="end">${eta(t.at[t.k || 0])}</span></button>`;
  return `<div class="sign">${esc(lineName(l))}<span>${esc(lineInfo.get(l)?.long || '')}</span></div><div class="row" style="margin-bottom:10px">${star('line', l, lineName(l))}${shareBtn('line', l, lineName(l) + ' train')}</div>
  ${notes.length ? '<h2>Alerts</h2>' + trainAlertList(notes) : trainTime ? '<p><span class="ok">No alerts on this line.</span></p>' : ''}
  <h2>${run.length} train${run.length === 1 ? '' : 's'} running</h2>${run.length ? `<details><summary>See each train</summary>${run.sort((a, b) => a.dir - b.dir).map(row).join('')}</details>` : `<p>${trainTime ? 'No trains are reporting on this line.' : 'Loading trains…'}</p>`}
  <h2>Stations</h2>${(main?.[2] || []).map(i => `<button class="item" data-act="station" data-id="${i}"><span></span><span><b>${esc(stations[i].name)}</b></span><span class="end">›</span></button>`).join('')}`;
}

/* ---------- actions ---------- */
function openStation(i) {
  if (typeof i === 'string' && stationNo.has(i)) i = stationNo.get(i);
  const s = stations[+i]; if (!s) return;
  open({ name: 'station', id: +i }); flyTo(s.lon, s.lat, 15.6); loadLifts();
}
function openTrain(id) {
  const t = trains.get(id); if (!t) return notice('That train is not running right now.');
  open({ name: 'train', id, line: t.line }); if (t.now) flyTo(lonOf(t.now[0]), latOf(t.now[1]), 15.6);
}
function openLine(l) {
  if (!lineInfo.has(l)) return;
  open({ name: 'line', id: l });
  const mine = stations.filter(s => s.routes.includes(l)); if (mine.length) fitTo(mine.map(s => [s.lon, s.lat]));
}
let liftsAt = 0;
const loadLifts = () => { if (Date.now() - liftsAt < 3e5) return; liftsAt = Date.now(); return getJson('/api/train', { action: 'elevators' }).then(d => { lifts = d; render(); }).catch(() => { liftsAt = 0; }); };

let trainBusy = false, lastTrains = 0, lastTrainAlerts = 0;
async function pollTrains() {
  if (trainBusy || document.hidden || !SUB) return;
  trainBusy = true; lastTrains = Date.now();
  try {
    const d = await getJson('/api/train', { action: 'trains' });
    if (d.t !== trainTime) applyTrains(d); else lastTrains -= 15000;
    trainError = '';
    if (Date.now() - lastTrainAlerts > 9e4) { lastTrainAlerts = Date.now(); getJson('/api/train', { action: 'alerts' }).then(a => { trainAlerts = a.alerts; render(); }).catch(() => { lastTrainAlerts = 0; }); }
  } catch (e) { trainError = e.message; }
  trainBusy = false;
  if (view.name === 'plan') replan();
  if (view.name !== 'results') render();
  checkBells(); status();
}
