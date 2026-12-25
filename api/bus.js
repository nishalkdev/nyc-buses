// Small backend between the website and MTA Bus Time.
// Keeps the key private and caches replies so visitors share MTA calls.
import { ApiError, cached, now, param, serve, DAY } from '../lib/serve.js';

const KEY = (process.env.MTA_KEY || '').trim();
const BASE = process.env.MTA_BASE || 'https://bustime-classic.mta.info';
const ALL_BUSES = 31; // the MTA may revoke keys that poll all buses faster than every 30 s

const badKey = () => new ApiError('bad_key', 'The MTA did not accept the key saved in Vercel.');

async function mta(path, query = {}, wait = 20000) {
  const url = `${BASE}${path}?` + Object.entries({ ...query, key: KEY }).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
  let res, body;
  try { res = await fetch(url, { signal: AbortSignal.timeout(wait), headers: { 'user-agent': 'nyc-buses-3d/2.0' } }); body = await res.text(); }
  catch { throw new ApiError('mta_down', 'Could not reach the MTA bus feed.'); }
  if (res.status === 401 || res.status === 403 || /API key is/i.test(body.slice(0, 2000))) throw badKey();
  try { if (res.ok) return JSON.parse(body); } catch {}
  throw new ApiError('mta_down', `The MTA bus feed returned an error (${res.status}).`);
}

/* ---------- reading MTA replies ---------- */
// SIRI v2 wraps many strings in one-item arrays; v1 does not.
function text(v) {
  while (v && typeof v === 'object') v = Array.isArray(v) ? v[0] : v.value ?? Object.values(v)[0];
  return v == null || v === '' ? null : String(v);
}
const tail = v => String(text(v) ?? '').replace(/^.*_/, '');
const epoch = v => { const t = Date.parse(text(v) ?? ''); return Number.isNaN(t) ? null : Math.floor(t / 1000); };
const whole = v => v == null || v === '' || Number.isNaN(+v) ? null : Math.trunc(+v);
const list = v => Array.isArray(v) ? v : v ? [v] : [];
const metresTo = c => whole(c.DistanceFromStop ?? c.Extensions?.Distances?.DistanceFromCall);
// Alerts arrive with HTML in them; keep plain text and line breaks.
const plain = v => text(v)?.replace(/<br\s*\/?>|<\/(p|li|div)>/gi, '\n').replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&amp;/g, '&').replace(/\n{3,}/g, '\n\n').trim() || null;
const slim = o => Object.fromEntries(Object.entries(o).filter(([, v]) => v != null));

function journey(activity) {
  const j = activity.MonitoredVehicleJourney;
  if (!j?.VehicleRef) return null;
  const call = j.MonitoredCall || {}, dist = call.Extensions?.Distances || {}, cap = call.Extensions?.Capacities || {};
  const eta = epoch(call.ExpectedArrivalTime), aimed = epoch(call.AimedArrivalTime), status = text(j.ProgressStatus) || '', rate = text(j.ProgressRate);
  return slim({
    id: text(j.VehicleRef), r: text(j.LineRef), n: text(j.PublishedLineName) || tail(j.LineRef), d: text(j.DestinationName), dir: text(j.DirectionRef),
    lat: +(+(j.VehicleLocation?.Latitude ?? 0)).toFixed(6), lon: +(+(j.VehicleLocation?.Longitude ?? 0)).toFixed(6),
    // The MTA counts degrees counter-clockwise from east; convert to a compass heading.
    h: j.Bearing == null ? null : +((450 - j.Bearing) % 360).toFixed(1),
    p: rate === 'layover' || status.includes('layover') ? 'layover' : rate === 'noProgress' ? 'stopped' : 'moving',
    o: text(j.Occupancy), pc: whole(cap.EstimatedPassengerCount), cap: whole(cap.EstimatedPassengerCapacity),
    ns: text(call.StopPointName), nid: text(call.StopPointRef), near: text(call.ArrivalProximityText ?? dist.PresentableDistance),
    away: whole(call.NumberOfStopsAway ?? dist.StopsFromCall), m: metresTo(call), eta, late: eta && aimed ? eta - aimed : null, at: epoch(activity.RecordedAtTime)
  });
}
function situations(delivery) {
  const out = new Map();
  for (const sx of list(delivery.SituationExchangeDelivery)) for (const s of list(sx.Situations?.PtSituationElement)) {
    const title = plain(s.Summary), full = plain(s.Description), body = title && full?.startsWith(title) ? full.slice(title.length).trim() || null : full, id = text(s.SituationNumber) || title || body;
    if (id) out.set(id, { id, title: title ?? body ?? 'Service alert', body: title ? body : null, routes: [...new Set(list(s.Affects?.VehicleJourneys?.AffectedVehicleJourney).map(a => text(a.LineRef)).filter(Boolean))] });
  }
  return [...out.values()];
}
function delivery(siri, kind) {
  const d = siri.Siri?.ServiceDelivery || {}, error = text(d[kind]?.[0]?.ErrorCondition?.OtherError?.ErrorText);
  if (error) throw /key/i.test(error) ? badKey() : new ApiError('mta_error', 'The MTA bus feed could not answer that request.');
  return d;
}
const stopRow = s => ({ id: s.id, name: s.name, code: s.code ?? tail(s.id), lat: s.lat, lon: s.lon, dir: s.direction ?? '', routes: s.routeIds ?? (s.routes || []).map(r => r.id) });

// Every bus in the city as short rows, with repeated names sent once. About half the download.
function pack({ t, buses, alerts }) {
  const table = () => { const ids = new Map(), rows = []; return { rows, add(key, row) { if (key == null) return -1; if (!ids.has(key)) { ids.set(key, rows.length); rows.push(row); } return ids.get(key); } }; };
  const routes = table(), dests = table(), stops = table(), e5 = v => Math.round(v * 1e5), gap = (v, from) => v == null ? null : v - from;
  const crowd = ['seatsAvailable', 'standingAvailable', 'full'], doing = ['moving', 'stopped', 'layover'];
  const rows = buses.map(b => {
    const r = [b.id.replace('MTA NYCT_', ''), routes.add(b.r, [b.r, b.n]), dests.add(b.d, b.d), b.dir ?? '', e5(b.lat), e5(b.lon), b.h == null ? null : Math.round(b.h), doing.indexOf(b.p),
      stops.add(b.nid, [b.nid, b.ns]), b.away ?? null, b.m ?? null, gap(b.eta, t), b.late ?? null, gap(b.at, t), b.pc ?? null, b.cap ?? null, crowd.indexOf(b.o)];
    if (b.was) r.push(e5(b.was[1]) - r[4], e5(b.was[0]) - r[5]);
    return r;
  });
  return { t, routes: routes.rows, dests: dests.rows, stops: stops.rows, rows, alerts };
}

/* ---------- requests ---------- */
function coord(q, name, min, max) {
  const v = +param(q, name, /^-?\d{1,3}(\.\d{1,12})?$/);
  if (v < min || v > max) throw new ApiError('out_of_area', 'That spot is outside New York City.', 400);
  return (Math.round(v / .005) * .005).toFixed(3);
}
const stopRef = q => param(q, 'stop', /^(MTA_)?\d{4,7}$/).replace('MTA_', '');

const actions = {
  // The MTA often needs 15 s or more to list every bus.
  vehicles: () => cached('vehicles', ALL_BUSES, async old => {
    const d = delivery(await mta('/api/siri/vehicle-monitoring.json', { version: 2 }, 55000), 'VehicleMonitoringDelivery');
    // Include each bus's previous position, so new visitors see movement straight away.
    const was = new Map(old && now() - old.t < 120 ? old.buses.map(b => [b.id, [b.lon, b.lat]]) : []);
    const buses = list(d.VehicleMonitoringDelivery?.[0]?.VehicleActivity).map(journey).filter(b => b && b.lat && b.lon);
    for (const b of buses) if (was.has(b.id)) b.was = was.get(b.id);
    return { t: now(), buses, alerts: situations(d) };
  }).then(({ data, left }) => ({ data: data.packed ??= pack(data), left })),
  bus: q => {
    const ref = param(q, 'id', /^(MTA NYCT|MTABC)_\d{1,5}$/); // the MTA only finds a bus by its full ID
    return cached(`bus ${ref}`, 20, async () => {
      const d = delivery(await mta('/api/siri/vehicle-monitoring.json', { version: 2, VehicleRef: ref, VehicleMonitoringDetailLevel: 'calls', MaximumNumberOfCallsOnwards: 5 }), 'VehicleMonitoringDelivery');
      const j = d.VehicleMonitoringDelivery?.[0]?.VehicleActivity?.[0]?.MonitoredVehicleJourney || {}, out = new Map();
      for (const c of [...list(j.MonitoredCall), ...list(j.OnwardCalls?.OnwardCall ?? j.OnwardCalls)]) {
        const id = text(c?.StopPointRef);
        if (id && !out.has(id)) out.set(id, { id, n: text(c.StopPointName), eta: epoch(c.ExpectedArrivalTime), m: metresTo(c) });
      }
      return { t: now(), calls: [...out.values()].slice(0, 4) };
    }, 60);
  },
  arrivals: q => {
    const ref = stopRef(q);
    return cached(`arrivals ${ref}`, 20, async () => {
      const d = delivery(await mta('/api/siri/stop-monitoring.json', { version: 2, OperatorRef: 'MTA', MonitoringRef: ref, MaximumStopVisits: 20 }), 'StopMonitoringDelivery');
      return { t: now(), arrivals: list(d.StopMonitoringDelivery?.[0]?.MonitoredStopVisit).map(journey).filter(Boolean), alerts: situations(d) };
    }, 90);
  },
  stop: q => {
    const ref = stopRef(q);
    return cached(`stop ${ref}`, DAY, async () => {
      const d = (await mta(`/api/where/stop/MTA_${ref}.json`)).data, s = d?.entry ?? d;
      if (!s?.id) throw new ApiError('not_found', 'No bus stop has that number.', 404);
      return { stop: stopRow(s) };
    });
  },
  routes: () => cached('routes', DAY, async () => {
    const all = await Promise.all(['MTA NYCT', 'MTABC'].map(a => mta(`/api/where/routes-for-agency/${encodeURIComponent(a)}.json`)));
    const routes = all.flatMap(r => r.data?.list ?? r.data?.routes ?? []).map(r => ({ id: r.id, n: r.shortName ?? tail(r.id), long: r.longName ?? '' }));
    return { routes: routes.sort((a, b) => a.n.localeCompare(b.n, 'en', { numeric: true })) };
  }, DAY * 30),
  route: q => {
    const id = param(q, 'id', /^(MTA NYCT|MTABC)_[A-Za-z0-9+-]{1,12}$/);
    return cached(`route ${id}`, DAY, async () => {
      const d = (await mta(`/api/where/stops-for-route/${encodeURIComponent(id)}.json`, { includePolylines: 'true', version: 2 })).data || {}, e = d.entry ?? d;
      return {
        id, lines: (e.polylines || []).map(p => p.points), stops: (d.references?.stops ?? e.stops ?? []).map(stopRow),
        dirs: (e.stopGroupings?.[0]?.stopGroups || []).map(g => ({ id: String(g.id ?? ''), name: g.name?.name ?? text(g.name?.names) ?? '', stops: g.stopIds || [] }))
      };
    }, DAY * 30);
  },
  stops: q => {
    const lat = coord(q, 'lat', 40.4, 41.1), lon = coord(q, 'lon', -74.4, -73.6);
    return cached(`stops ${lat} ${lon}`, DAY, async () => {
      const d = (await mta('/api/where/stops-for-location.json', { lat, lon, latSpan: '0.016', lonSpan: '0.020' })).data || {};
      return { stops: (d.stops ?? d.list ?? []).map(stopRow) };
    }, DAY * 30);
  }
};

export default serve(actions, () => { if (!KEY) throw new ApiError('no_key', 'Add MTA_KEY in Vercel.', 503); });
