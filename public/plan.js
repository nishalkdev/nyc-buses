'use strict';
/* Directions, arrival alerts, Home and Work, sharing. Shares its helpers and state with index.html. */

const clockText = t => new Date(t * 1000).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' });
const here2 = p => ({ lat: +p.lat, lon: +p.lon, label: p.label, station: p.station });
let spots = store.get('spots', {});           // Home and Work, kept on this device only
let plan = { from: null, to: null, opts: null, stepFree: store.get('stepfree', false) };

/* ---------- choosing a place ---------- */
let picker = null, pickRows = [], pickNo = 0, pickTimer;
function choose(title, done, mine = true) { picker = { title, done, mine }; pickRows = []; open({ name: 'pick' }); $('#pickq')?.focus(); }
const viewPick = () => `<h2>${esc(picker?.title || '')}</h2><input id="pickq" type="search" autocomplete="off" placeholder="Address, place or station" aria-label="Address, place or station"><div id="picklist">${pickList()}</div>`;
function pickList() {
  const quick = [];
  if (picker?.mine) quick.push(['◎', 'My location', 'Uses your phone', 'here']);
  for (const k of ['home', 'work']) if (spots[k]) quick.push([k === 'home' ? 'Home' : 'Work', spots[k].label, '', k]);
  const q = $('#pickq')?.value.trim();
  return (q ? '' : quick.map(([t, b, s, k]) => `<button class="item" data-act="quick" data-k="${k}"><span class="tag stop">${t}</span><span><b>${esc(b)}</b><small>${s}</small></span><span class="end">›</span></button>`).join('')) +
    pickRows.map((r, i) => `<button class="item" data-act="choose" data-i="${i}">${r.station != null ? `<span class="chips">${[...new Set(stations[r.station].group.flatMap(x => x.routes))].slice(0, 4).map(lineTag).join('')}</span>` : '<span class="tag stop">Place</span>'}<span><b>${esc(r.label)}</b><small>${esc(r.sub)}</small></span><span class="end">›</span></button>`).join('');
}
function findStations(q, n = 5) {
  const words = q.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\bstreet\b/g, 'st').replace(/\bavenue\b/g, 'av').replace(/(\d)(st|nd|rd|th)\b/g, '$1').split(/\s+/).filter(Boolean), seen = new Set();
  if (!words.length) return [];
  return stations.map(s => { const name = ' ' + s.name.toLowerCase().replace(/[^a-z0-9]+/g, ' ') + ' '; return [words.every(w => name.includes(' ' + w)) ? name.startsWith(' ' + words[0]) ? 0 : 1 : 9, name.length, s]; })
    .filter(x => x[0] < 9).sort((a, b) => a[0] - b[0] || b[2].group.length - a[2].group.length || a[1] - b[1]).map(x => x[2]).filter(s => !seen.has(s.hub + s.name) && seen.add(s.hub + s.name)).slice(0, n);
}
async function findPlaces(q) {
  const d = await (await fetch('https://geosearch.planninglabs.nyc/v2/autocomplete?' + new URLSearchParams({ text: q }), { signal: AbortSignal.timeout(8000) })).json();
  return (d.features || []).slice(0, 6).map(f => ({ lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0], label: f.properties.name, sub: String(f.properties.label || '').replace(f.properties.name + ', ', '') }));
}
document.addEventListener('input', e => {
  if (e.target.id !== 'pickq') return;
  clearTimeout(pickTimer); const no = ++pickNo, q = e.target.value.trim(), draw = () => { if (no === pickNo && $('#picklist')) $('#picklist').innerHTML = pickList(); };
  pickRows = q ? findStations(q).map(s => ({ lat: s.lat, lon: s.lon, label: s.name, sub: 'Subway station', station: s.i })) : []; draw();
  if (q.length > 2) pickTimer = setTimeout(async () => { try { const more = await findPlaces(q); if (no === pickNo) pickRows.push(...more); } catch {} draw(); }, 280);
});
const whereAmI = () => new Promise((ok, no) => {
  if (!navigator.geolocation || !isSecureContext) return no(Error('Location needs an https:// address. Type an address instead.'));
  navigator.geolocation.getCurrentPosition(p => ok({ lat: p.coords.latitude, lon: p.coords.longitude, label: 'My location' }), e => no(Error(e.code === 1 ? 'Location is blocked. Allow it in your browser, or type an address.' : 'Your location could not be found. Type an address instead.')), { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 });
});
async function picked(p) {
  const done = picker?.done; picker = null;
  if (view.name === 'pick') view = history_.pop() || { name: 'home' };
  try { done?.(p === 'here' ? await whereAmI() : p); } catch (e) { notice(e.message); }
}

/* ---------- finding a way ---------- */
const TZ = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
function nycDay(t) { // midnight in New York for this moment, plus the date and weekday (Monday = 0)
  const p = Object.fromEntries(TZ.formatToParts(new Date(t * 1000)).map(x => [x.type, +x.value]));
  return { start: Math.floor(t) - p.hour * 3600 - p.minute * 60 - p.second, date: `${p.year}${String(p.month).padStart(2, '0')}${String(p.day).padStart(2, '0')}`, week: (new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay() + 6) % 7 };
}
const LIVE = 20 * 60; // trust the live feed for this long, then add the timetable
function connections(now, hours = 3.5) {
  const list = [], live = new Set([...trains.values()].map(t => t.line)), end = now + hours * 3600;
  const add = (trip, stops, at, from) => { for (let i = 0; i < stops.length - 1; i++) if (at[i] >= now - 60 && at[i] < end) list.push([at[i] + (trip.live && i ? 15 : 0), Math.max(at[i + 1], at[i] + 16), stops[i], stops[i + 1], trip, i, at[i] >= from]); };
  for (const t of trains.values()) add({ live: true, id: t.id, route: t.route, dest: t.dest, stops: t.stops, at: t.at }, t.stops, t.at, 0);
  for (const back of [0, 1]) {
    const day = nycDay(now - back * 86400), off = SUB.dates[day.date] || {};
    for (const [route, , seq, gaps, svc] of SUB.table) for (const s in svc) {
      if (!(off[s] ?? SUB.services[s][day.week])) continue;
      let c = 0, whole = null;
      for (const g of svc[s]) {
        c += g; const start = day.start + c * 30; if (start > end || start < now - 10800) continue;
        whole ??= gaps.reduce((a, x) => (a.push(a[a.length - 1] + x), a), [0]);
        add({ live: false, route, dest: stations[seq[seq.length - 1]].name, stops: seq, at: whole.map(x => start + x) }, seq, whole.map(x => start + x), live.has(lineOf(route)) ? now + LIVE : now);
      }
    }
  }
  return list.sort((a, b) => a[0] - b[0]);
}
const openTo = s => !plan.stepFree || !lifts || (lifts.stepFree.includes(s.id) && !lifts.out.some(o => o.stops.includes(s.id)));
function walkTo(p) { // stations within reach, with minutes on foot
  const all = p.station != null ? stations[p.station].group.map(s => ({ s, sec: 60 })) : stations.map(s => ({ s, m: metres(p, s) })).sort((a, b) => a.m - b.m).filter((x, i) => x.m < 1500 || i < 3).map(x => ({ s: x.s, sec: walkMin(x.m) * 60 + 75 }));
  return all.filter(x => openTo(x.s));
}
let changes = null;
const FERRY = 45 * 60; // Staten Island Ferry: about 25 minutes across, plus the usual wait and walk
function ride1(cons, now, from, to, { ban = new Set(), slack = 0 } = {}) {
  if (!changes) { changes = stations.map(() => []); SUB.transfers.forEach(([a, b, t]) => changes[a].push([b, Math.max(120, t)]));
    const si = stationNo.get('S31'); for (const id of ['142', 'R27', '420']) { const m = stationNo.get(id); if (si != null && m != null) { changes[si].push([m, FERRY, true]); changes[m].push([si, FERRY, true]); } } }
  const ready = new Float64Array(stations.length).fill(Infinity), how = [], on = new Map(), goal = new Map(to.map(x => [x.s.i, x.sec]));
  for (const x of from) { ready[x.s.i] = now + x.sec; how[x.s.i] = { walk: x }; }
  let best = Infinity, last = null;
  const boat = (at, prev, c, sec) => { // reaching c by ferry, which can also be the end of the trip
    if (at + sec + 45 < ready[c] && openTo(stations[c])) { ready[c] = at + sec + 45; how[c] = { change: true, ferry: true, prev, to: c }; }
    if (goal.has(c) && at + sec + goal.get(c) < best) { best = at + sec + goal.get(c); last = { change: true, ferry: true, prev, to: c }; }
  };
  for (const x of from) for (const [c, sec, f] of changes[x.s.i]) if (f) boat(now + x.sec, how[x.s.i], c, sec);
  for (let i = 0; i < cons.length; i++) {
    const [dep, arr, a, b, trip, k, board] = cons[i];
    if (dep > best) break;
    if (ban.has(lineOf(trip.route))) continue;
    let got = on.get(trip);
    if (!got) { if (!board || ready[a] > dep) continue; got = { trip, k, prev: how[a], a }; on.set(trip, got); }
    if (arr + 45 + slack < ready[b]) {
      const step = { ride: got, to: b, k2: k + 1, arr };
      ready[b] = arr + 45 + slack; how[b] = step;
      for (const [c, sec, f] of changes[b]) if (f) boat(arr, step, c, sec); else if (arr + sec + slack < ready[c] && openTo(stations[c])) { ready[c] = arr + sec + slack; how[c] = { change: true, prev: step, to: c }; }
    }
    if (goal.has(b) && arr + goal.get(b) < best) { best = arr + goal.get(b); last = { ride: got, to: b, k2: k + 1, arr }; }
  }
  if (!last) return null;
  const legs = []; let s = last;
  while (s) {
    if (s.ride) { const { trip, k, a, prev } = s.ride; legs.unshift({ kind: 'train', live: trip.live, id: trip.id, route: trip.route, dest: trip.dest, from: a, to: s.to, dep: trip.at[k], arr: s.arr, stops: trip.stops.slice(k, s.k2 + 1) }); s = prev; }
    else if (s.change) { if (s.ferry) legs.unshift({ kind: 'walk', ferry: true, sec: FERRY, to: s.to }); s = s.prev; }
    else { legs.unshift({ kind: 'walk', sec: s.walk.sec, to: s.walk.s.i }); s = null; }
  }
  legs.push({ kind: 'walk', sec: goal.get(last.to), from: last.to, end: true });
  const first = legs.find(l => l.kind === 'train'), lead = legs.slice(0, legs.indexOf(first)).reduce((a, l) => a + l.sec, 0);
  return { dep: first ? first.dep - lead : now, arr: best, legs };
}
async function oneBus(from, to, now) { // a single live bus that passes near both ends
  const close = async p => (await stopsNear(p.lat, p.lon)).map(s => ({ s, m: metres(p, s) })).filter(x => x.m < 750).sort((a, b) => a.m - b.m);
  const [a, b] = await Promise.all([close(from), close(to)]), ends = new Set(b.flatMap(x => x.s.routes)), found = [];
  const tryThese = [...new Set(a.flatMap(x => x.s.routes))].filter(r => ends.has(r)).slice(0, 6);
  await Promise.all(tryThese.map(async r => {
    const g = await loadRoute(r); let best = null;
    for (const d of g.dirs) for (const x of a) { const i = d.stops.indexOf(x.s.id); if (i < 0) continue; for (const y of b) { const j = d.stops.indexOf(y.s.id); if (j > i && (!best || x.m + y.m < best.w)) best = { w: x.m + y.m, d, i, j, x, y }; } }
    if (!best) return;
    await loadArrivals(best.x.s.id);
    const walk = walkMin(best.x.m) * 60, bus = (arrivals.get(best.x.s.id)?.rows || []).filter(v => v.r === r && v.eta && v.eta > now + walk - 30).sort((p, q) => p.eta - q.eta)[0];
    if (!bus) return;
    const pts = best.d.stops.slice(best.i, best.j + 1).map(id => stopsById.get(id)).filter(Boolean), len = pts.slice(1).reduce((s, p, i) => s + metres(pts[i], p), 0), arr = bus.eta + len * 1.15 / 3.6 + pts.length * 6, off = walkMin(best.y.m) * 60;
    found.push({ dep: bus.eta - walk, arr: arr + off, bus: true, legs: [{ kind: 'walk', sec: walk, stop: best.x.s.name }, { kind: 'bus', live: true, id: bus.id, r, n: bus.n, dest: bus.d, from: best.x.s, to: best.y.s, dep: bus.eta, arr, count: best.j - best.i, pts }, { kind: 'walk', sec: off, end: true }] });
  }));
  return found;
}
let planNo = 0;
async function replan() {
  const { from, to } = plan; if (!from || !to) return;
  const no = ++planNo, now = Date.now() / 1000, m = metres(from, to), opts = [];
  if (m < 3200) opts.push({ dep: now, arr: now + walkMin(m) * 60, legs: [{ kind: 'walk', sec: walkMin(m) * 60, end: true, all: true }] });
  const settle = () => {
    if (no !== planNo) return;
    const seen = new Set(), key = o => o.legs.filter(l => l.kind !== 'walk').map(l => (l.route ? lineOf(l.route) : l.n) + (l.from.id || l.from)).join('>');
    const cost = o => o.arr + 150 * Math.max(0, o.legs.filter(l => l.kind !== 'walk').length - 1) + (o.legs[0].all ? 0 : o.legs.reduce((s, l) => s + (l.kind === 'walk' ? l.sec * .4 : 0), 0));
    const quick = Math.min(...opts.map(o => o.arr - now));
    plan.opts = opts.sort((a, b) => cost(a) - cost(b)).filter(o => { const k = key(o); return !seen.has(k) && seen.add(k) && o.arr - now < quick * 2 + 900; }).slice(0, 5);
    if (view.name === 'plan') render();
  };
  const sameStation = from.station != null && to.station != null && stations[from.station].hub === stations[to.station].hub;
  if (SUB && !sameStation) {
    if (plan.stepFree) await loadLifts();
    const cons = connections(now), a = walkTo(from), b = walkTo(to), go = o => { const r = a.length && b.length && ride1(cons, now, a, b, o); if (r) opts.push(r); return r; };
    const first = go({}); go({ slack: 300 });
    if (first) for (const l of new Set(first.legs.filter(l => l.kind === 'train').map(l => lineOf(l.route)))) go({ ban: new Set([l]) });
  }
  if (no !== planNo) return;
  settle();
  if (!plan.stepFree || opts.length < 3) try { opts.push(...await oneBus(from, to, now)); settle(); } catch {}
  if (no === planNo) { plan.done = true; if (view.name === 'plan') render(); }
}
function directions(to, from) {
  plan = { ...plan, to: to ? here2(to) : plan.to, from: from ? here2(from) : plan.from || (place ? { ...here2(place), label: place.label === 'your location' ? 'My location' : place.label } : null), opts: null, done: false };
  if (view.name !== 'plan') open({ name: 'plan' }); else render();
  if (!plan.from) whereAmI().then(p => { plan.from ??= p; render(); replan(); }).catch(() => render()); else replan();
}

/* ---------- showing a way ---------- */
const legTag = l => l.kind === 'train' ? lineTag(l.route) : l.kind === 'bus' ? tag(l.n) : `<span class="walk">${l.ferry ? 'Ferry' : Math.round(l.sec / 60) + ' min walk'}</span>`;
const mins = s => { const m = Math.max(1, Math.round(s / 60)); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} hr ${m % 60} min`; };
function viewPlan() {
  const field = (k, v) => `<button class="field" data-act="field" data-k="${k}"><small>${k === 'from' ? 'From' : 'To'}</small><b>${esc(v?.label || (k === 'from' ? 'Choose a start' : 'Where to?'))}</b></button>`;
  const now = Date.now() / 1000;
  return `<h2>Directions</h2><div class="trip"><div>${field('from', plan.from)}${field('to', plan.to)}</div><button class="btn" data-act="swap" aria-label="Swap start and end">⇅</button></div>
  <label class="check"><input type="checkbox" data-change="stepfree" ${plan.stepFree ? 'checked' : ''}> Step-free stations only</label>
  ${!plan.to ? `<div class="row">${['home', 'work'].map(k => `<button class="btn" data-act="spot" data-k="${k}">${k === 'home' ? 'Home' : 'Work'}</button>`).join('')}</div>` : ''}
  ${!plan.from || !plan.to ? '' : !plan.opts ? '<p>Finding the best way…</p>' : plan.opts.length ? plan.opts.map((o, i) => {
    const first = o.legs.find(l => l.kind !== 'walk');
    return `<button class="opt" data-act="trip" data-i="${i}"><span class="top"><b>${mins(o.arr - now)}</b><span>Arrive ${clockText(o.arr)}</span></span><span class="legs">${o.legs.filter(l => l.kind !== 'walk' || l.sec > 90 || l.all).map(legTag).join('<i>›</i>')}</span><small>${first ? `${o.dep - now < 45 ? 'Leave now' : 'Leave in ' + mins(o.dep - now)}, ${first.kind === 'bus' ? esc(first.from.name) : esc(stations[first.from].name)}` : 'Walk the whole way'}${o.bus ? ', bus time is estimated' : ''}</small></button>`;
  }).join('') + `<p class="fine">Uses live trains and direct buses, then the timetable for later connections. Check alerts before a long trip.</p>` : plan.done ? '<p>No good route found here. It may be too far from a subway station, or no trains are running.</p>' : '<p>Finding the best way…</p>'}
  ${plan.from && plan.to ? `<a class="btn wide" target="_blank" rel="noopener" href="https://www.google.com/maps/dir/?api=1&travelmode=transit&origin=${plan.from.lat},${plan.from.lon}&destination=${plan.to.lat},${plan.to.lon}">Compare in Google Maps</a>` : ''}`;
}
function openTrip(i) {
  const o = plan.opts?.[i]; if (!o) return;
  open({ name: 'trip', o, uses: new Set(o.legs.map(l => l.id).filter(Boolean)), to: plan.to, from: plan.from });
  drawTrip(); fitTo(tripShape(view).flatMap(f => f.pts));
}
function legNow(l) { // latest times for a leg that is being tracked live
  if (l.kind === 'train' && l.live) { const t = trains.get(l.id), a = t ? t.stops.indexOf(l.from) : -1, b = t ? t.stops.indexOf(l.to) : -1; return { dep: a >= 0 ? t.at[a] : l.dep, arr: b >= 0 ? t.at[b] : l.arr, gone: t && a < 0 }; }
  if (l.kind === 'bus') { const b = (arrivals.get(l.from.id)?.rows || []).find(x => x.id === l.id); if (b?.eta) return { dep: b.eta, arr: l.arr + b.eta - l.dep }; }
  return { dep: l.dep, arr: l.arr };
}
function viewTrip() {
  const { o, to } = view; let late = '';
  const steps = o.legs.map((l, i) => {
    if (l.kind === 'walk') { if (l.ferry) return `<li class="w"><b>Staten Island Ferry</b><small>Free. About 25 min across, and boats leave every 15 to 30 min. Check the ferry schedule.</small></li>`; if (l.sec <= 90 && !l.end) return ''; const next = o.legs[i + 1]; return `<li class="w"><b>Walk ${mins(l.sec)}</b><small>to ${esc(l.end ? to.label : l.stop || stations[next.from].name)}</small></li>`; }
    const n = legNow(l), prev = o.legs[i - 1], a = l.kind === 'bus' ? l.from.name : stations[l.from].name, b = l.kind === 'bus' ? l.to.name : stations[l.to].name, stops = l.kind === 'bus' ? l.count : l.stops.length - 1;
    if (prev && prev.kind !== 'walk' && legNow(prev).arr > n.dep - 30) late = 'A connection on this trip looks tight now. Go back for new options.';
    const change = prev && prev.kind === 'train' && prev.to !== l.from ? `<li class="w"><b>Change trains</b><small>Follow signs to ${esc(a)}</small></li>` : '';
    return change + `<li style="--c:${l.kind === 'bus' ? HEX[kindOf(l.n)] : lineColor(l.route)}">${legTag(l)}<b>${esc(a)}</b><small>Toward ${esc(l.dest)}</small>
      <span class="when">${n.gone ? 'On board or departed' : `Leaves ${clockText(n.dep)}, ${eta(n.dep).toLowerCase()}`} <i class="${l.live ? 'ok' : ''}">${l.live ? 'live' : 'timetable'}</i></span>
      <small>Ride ${stops} stop${stops === 1 ? '' : 's'}, ${l.kind === 'bus' ? 'about ' : ''}${mins(n.arr - n.dep)}</small><b>Get off at ${esc(b)}</b><small>${clockText(n.arr)}</small>
      ${l.live && (l.kind === 'bus' ? buses : trains).has(l.id) ? `<span class="row"><button class="btn" data-act="${l.kind}" data-id="${esc(l.id)}">See it live</button>${bell(l.kind, l.id, l.kind === 'bus' ? l.from.id : l.from, `${l.kind === 'bus' ? l.n + ' bus' : lineName(l.route) + ' train'}`, a, true)}</span>` : ''}</li>`;
  }).join('');
  const end = o.legs[o.legs.length - 1], ride = [...o.legs].reverse().find(l => l.kind !== 'walk'), arr = ride ? legNow(ride).arr + (end.kind === 'walk' ? end.sec : 0) : o.arr, notes = alertsFor(new Set(o.legs.filter(l => l.kind === 'train').map(l => lineOf(l.route))));
  return `<div class="sign">${mins(arr - Date.now() / 1000)}<span>Arrive ${clockText(arr)} at ${esc(to.label)}</span></div>${late ? `<div class="note" role="alert">${late}</div>` : ''}<ol class="steps">${steps}</ol>${notes.length ? '<h2>Alerts on the way</h2>' + trainAlertList(notes) : ''}`;
}
function tripShape(v) {
  const ll = p => [lonOf(p[0]), latOf(p[1])], out = []; let at = [v.from.lon, v.from.lat];
  for (const l of v.o.legs) {
    if (l.kind === 'train') { const pts = l.stops.slice(1).flatMap((s, i) => segPath(l.stops[i], s).pts.map(ll)); out.push({ color: lineColor(l.route), pts }); at = pts[pts.length - 1]; }
    else if (l.kind === 'bus') { const a = [mx(l.from.lon), my(l.from.lat)], b = [mx(l.to.lon), my(l.to.lat)]; let pts = null; for (const line of routeGeo.get(l.r)?.lines || []) { const p = snap(line, ...a), q = snap(line, ...b); if (p.d < 60 * UNIT && q.d < 60 * UNIT && q.s > p.s) { pts = line.pts.filter((_, i) => line.cum[i] > p.s && line.cum[i] < q.s).map(ll); break; } } pts = [[l.from.lon, l.from.lat], ...(pts || l.pts.map(s => [s.lon, s.lat])), [l.to.lon, l.to.lat]]; out.push({ color: HEX[kindOf(l.n)], pts }); at = pts[pts.length - 1]; }
    else { const i = v.o.legs.indexOf(l), n = v.o.legs[i + 1], end = l.end ? [v.to.lon, v.to.lat] : n.kind === 'bus' ? [n.from.lon, n.from.lat] : [stations[n.from].lon, stations[n.from].lat]; out.push({ walk: 1, color: theme === 'dark' ? '#ffffff' : '#0d1b36', pts: [at, end] }); at = end; }
  }
  return out;
}
const tripData = () => ({ type: 'FeatureCollection', features: view.name === 'trip' ? tripShape(view).map(f => ({ type: 'Feature', properties: { color: f.color, walk: f.walk || 0 }, geometry: { type: 'LineString', coordinates: f.pts } })) : [] });
function addTripLayers() {
  if (!map || map.getSource('trip')) return;
  const round = { 'line-cap': 'round', 'line-join': 'round' };
  map.addSource('trip', { type: 'geojson', data: tripData() });
  map.addLayer({ id: 'trip-edge', type: 'line', source: 'trip', filter: ['==', ['get', 'walk'], 0], layout: round, paint: { 'line-color': '#fff', 'line-width': 11 } }, map.getLayer('buses-3d') ? 'buses-3d' : undefined);
  map.addLayer({ id: 'trip', type: 'line', source: 'trip', filter: ['==', ['get', 'walk'], 0], layout: round, paint: { 'line-color': ['get', 'color'], 'line-width': 7 } }, map.getLayer('buses-3d') ? 'buses-3d' : undefined);
  map.addLayer({ id: 'trip-walk', type: 'line', source: 'trip', filter: ['==', ['get', 'walk'], 1], layout: round, paint: { 'line-color': ['get', 'color'], 'line-width': 5, 'line-dasharray': [.1, 2] } }, map.getLayer('buses-3d') ? 'buses-3d' : undefined);
}
let tripPins = [];
function drawTrip() {
  map?.getSource('trip')?.setData(tripData());
  tripPins.forEach(m => m.remove()); tripPins = [];
  if (map && view.name === 'trip') for (const [p, c] of [[view.from, 'pin a'], [view.to, 'pin b']]) { const el = document.createElement('div'); el.className = c; tripPins.push(new maplibregl.Marker({ element: el }).setLngLat([p.lon, p.lat]).addTo(map)); }
}

/* ---------- "tell me when it is close" ---------- */
const bells = new Map(); let sound = null;
const bellKey = (kind, id, stop) => `${kind}|${id}|${stop}`;
const bell = (kind, id, stop, what, where, wide) => { const on = bells.has(bellKey(kind, id, stop)); return `<button class="${wide ? 'btn' : 'bell'}" data-act="bell" data-kind="${kind}" data-id="${esc(id)}" data-stop="${esc(stop)}" data-what="${esc(what)}" data-where="${esc(where)}" aria-pressed="${on}" aria-label="${on ? 'Turn off alert' : 'Alert me before it arrives'}">${wide ? (on ? 'Alert is on' : 'Alert me') : '<svg viewBox="0 0 24 24"><path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4zM10 21h4"/></svg>'}</button>`; };
function toggleBell({ kind, id, stop, what, where }) {
  const k = bellKey(kind, id, stop);
  if (bells.delete(k)) return render();
  try { sound ??= new (window.AudioContext || window.webkitAudioContext)(); sound.resume(); } catch {}
  if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission().catch(() => {});
  const s = kind === 'train' ? stations[+stop] : stopsById.get(stop), m = place && s ? metres(place, s) : Infinity, lead = m < 2000 ? walkMin(m) + 2 : 5;
  const b = { kind, id, stop, what, where, lead }, left = (bellEta(b) - Date.now() / 1000) / 60;
  if (left <= lead + 1) b.lead = 1; // already close: ring just before it arrives
  bells.set(k, b);
  notice(`Alert set. You will hear a sound when the ${what} is ${b.lead} min away. Keep this page open.`); checkBells();
}
const bellEta = b => b.kind === 'train' ? (t => { const i = t ? t.stops.indexOf(+b.stop) : -1; return i >= 0 ? t.at[i] : null; })(trains.get(b.id)) : (arrivals.get(b.stop)?.rows || []).find(r => r.id === b.id)?.eta ?? null;
function checkBells() {
  const now = Date.now() / 1000;
  for (const [k, b] of bells) {
    const at = bellEta(b); if (at == null) { if (b.at && now > b.at + 60) bells.delete(k); continue; }
    b.at = at; if (at - now > b.lead * 60 + 20) continue;
    bells.delete(k);
    const text = `${b.what} is ${eta(at) === 'Now' ? 'arriving now' : eta(at) + ' away'} at ${b.where}`;
    try { for (const [i, f] of [660, 880, 1100].entries()) { const o = sound.createOscillator(), g = sound.createGain(), t = sound.currentTime + i * .22; o.frequency.value = f; g.gain.setValueAtTime(.25, t); g.gain.exponentialRampToValueAtTime(.001, t + .5); o.connect(g).connect(sound.destination); o.start(t); o.stop(t + .5); } } catch {}
    navigator.vibrate?.([200, 100, 200]);
    try { if (Notification.permission === 'granted') new Notification('Time to go', { body: text, tag: k }); } catch {}
    notice(text);
  }
}

/* ---------- Home, Work and sharing ---------- */
const spotRows = () => `<h2>Your places</h2>` + ['home', 'work'].map(k => `<div class="with"><button class="item" data-act="spot" data-k="${k}"><span class="tag stop">${k === 'home' ? 'Home' : 'Work'}</span><span><b>${esc(spots[k] ? spots[k].label : `Set ${k}`)}</b><small>${spots[k] ? 'Get directions' : 'Saved only on this device'}</small></span><span class="end">›</span></button>${spots[k] ? `<button class="bell" data-act="forget" data-k="${k}" aria-label="Remove ${k}">✕</button>` : ''}</div>`).join('');
function goSpot(k) {
  if (spots[k]) return directions(spots[k]);
  choose(`Set ${k}`, p => { spots[k] = here2(p); store.set('spots', spots); notice(`${k === 'home' ? 'Home' : 'Work'} is set to ${p.label}.`); }, false);
}
const shareBtn = (kind, id, label) => `<button class="btn" data-act="share" data-kind="${kind}" data-id="${esc(id)}" data-label="${esc(label)}">Share</button>`;
async function share({ kind, id, label }) {
  const url = `${location.origin}/#${kind}=${encodeURIComponent(id)}`;
  try { if (navigator.share && matchMedia('(pointer:coarse)').matches) await navigator.share({ title: label, text: `${label}, live`, url }); else { await navigator.clipboard.writeText(url); notice('Link copied.'); } }
  catch (e) { if (e.name !== 'AbortError') notice(url); }
}
function openLink() { // links like /#station=127 open straight to that place
  const [k, v] = decodeURIComponent(location.hash.slice(1)).split(/=(.*)/s); if (!v) return;
  if (k === 'stop' && /^MTA_\d+$/.test(v)) openStop(v);
  else if (k === 'route' && /^(MTA NYCT|MTABC)_[\w+-]+$/.test(v)) openRoute(v);
  else if (k === 'station') loadSubway.then(() => openStation(v));
  else if (k === 'line') loadSubway.then(() => openLine(v));
}
