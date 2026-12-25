// Live subway trains, delays and elevators from the MTA's public feeds. No key needed.
import { ApiError, cached, now, serve, DAY } from '../lib/serve.js';

const BASE = process.env.MTA_FEEDS || 'https://api-endpoint.mta.info/Dataservice/mtagtfsfeeds/';
const FEEDS = ['gtfs', 'gtfs-ace', 'gtfs-bdfm', 'gtfs-g', 'gtfs-jz', 'gtfs-nqrw', 'gtfs-l', 'gtfs-si'].map(f => 'nyct%2F' + f);

async function get(path) {
  const res = await fetch(BASE + path, { signal: AbortSignal.timeout(12000), headers: { 'user-agent': 'nyc-transit-3d/3.0' } });
  if (!res.ok) throw new ApiError('mta_down', `The MTA subway feed returned an error (${res.status}).`);
  return res;
}

/* ---------- a small reader for the MTA's binary format (protocol buffers) ---------- */
// Calls on(field, value) for each field. Numbers arrive as numbers, everything else as bytes.
function read(buf, on) {
  let i = 0;
  const varint = () => { let v = 0, m = 1, b; do { if (i >= buf.length) throw Error('cut off'); b = buf[i++]; v += (b & 127) * m; m *= 128; } while (b > 127); return v; };
  while (i < buf.length) {
    const tag = varint(), type = tag & 7, field = Math.floor(tag / 8);
    if (type === 0) on(field, varint());
    else if (type === 2) { const n = varint(); if (i + n > buf.length) throw Error('cut off'); on(field, buf.subarray(i, i += n)); }
    else if (type === 5) i += 4;
    else if (type === 1) i += 8;
    else throw Error('bad field');
  }
}
const str = b => Buffer.from(b).toString('utf8');
const when = b => { let t = null; read(b, (f, v) => { if (f === 2) t = v; }); return t; };
function trip(b) {
  const o = { id: '', route: '', assigned: false, dir: null };
  read(b, (f, v) => {
    if (f === 1) o.id = str(v); else if (f === 5) o.route = str(v);
    else if (f === 1001) read(v, (g, w) => { if (g === 2) o.assigned = !!w; else if (g === 3) o.dir = w === 1 ? 0 : w === 3 ? 1 : null; });
  });
  return o;
}
export function parse(buf) {
  const trips = [], cars = new Map(); let stamp = 0;
  read(buf, (f, v) => {
    if (f === 1) read(v, (g, w) => { if (g === 3) stamp = w; });
    if (f !== 2) return;
    read(v, (g, w) => {
      if (g === 3) {
        const t = { stops: [] };
        read(w, (h, x) => {
          if (h === 1) Object.assign(t, trip(x));
          else if (h === 2) {
            const s = {};
            read(x, (k, y) => { if (k === 4) s.id = str(y); else if (k === 2) s.arr = when(y); else if (k === 3) s.dep = when(y); });
            if (s.id && (s.arr || s.dep)) t.stops.push(s);
          }
        });
        if (t.id && t.stops.length) trips.push(t);
      } else if (g === 4) {
        const c = { status: 2 }; let id = '';
        read(w, (h, x) => { if (h === 1) id = trip(x).id; else if (h === 4) c.status = x; else if (h === 5) c.at = x; else if (h === 7) c.stop = str(x); });
        cars.set(id, c);
      }
    });
  });
  return { stamp, trips, cars };
}

const plain = v => String(v ?? '').replace(/<br\s*\/?>|<\/(p|li|div)>/gi, '\n').replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#0?39;|&rsquo;/g, "'").replace(/&quot;/g, '"').replace(/\n{3,}/g, '\n\n').trim();
const english = t => { const l = t?.translation || []; return plain((l.find(x => x.language === 'en') || l[0])?.text); };

// The MTA feed sometimes drops a whole line for one update. Keep that line's last known trains for a few minutes.
const lastSeen = new Map();
export function steady(rows, t) {
  const have = new Set(rows.map(r => r[1]));
  for (const [route, old] of lastSeen) {
    const gap = t - old.t;
    if (have.has(route)) continue;
    if (gap > 180) { lastSeen.delete(route); continue; }
    for (const r of old.rows) rows.push([...r.slice(0, 5), r[5] == null ? null : r[5] - gap, r[6], r[7].map((c, i) => i ? c : c - gap)]);
  }
  for (const route of have) { const mine = rows.filter(r => r[1] === route); if (mine.filter(r => r[3]).length >= 3) lastSeen.set(route, { t, rows: mine }); else lastSeen.delete(route); }
  return rows;
}

export default serve({
  // One row per train: [id, route, direction, running, standing at stop, last report, station ids, times].
  // Direction 0 is north, 1 is south. Times are seconds after `t`, each one counted from the one before.
  trains: () => cached('trains', 25, async () => {
    const got = await Promise.allSettled(FEEDS.map(async f => parse(new Uint8Array(await (await get(f)).arrayBuffer()))));
    const ok = got.filter(g => g.status === 'fulfilled').map(g => g.value).filter(g => g.stamp > now() - 600);
    if (!ok.length) throw new ApiError('mta_down', 'Could not reach the MTA subway feed.');
    const t = now(), rows = [];
    for (const { trips, cars } of ok) for (const x of trips) {
      const car = cars.get(x.id), dir = x.dir ?? (x.stops[0].id.endsWith('N') ? 0 : 1);
      const stops = x.stops.map(s => [s.id.slice(0, 3), s.arr || s.dep, s.dep || s.arr]).filter(([, a, d], i, all) => d > t - 45 || i === all.length - 1 && a > t - 45);
      if (!stops.length || !x.route) continue;
      const standing = car && car.status === 1 && car.stop?.slice(0, 3) === stops[0][0];
      // At its first stop a train waits for its departure time, so use that one.
      const clock = stops.map(([, a, d], i) => (i === 0 && x.stops[0].id.slice(0, 3) === stops[0][0] && !x.stops[0].arr ? d : a) - t);
      rows.push([x.id, x.route, dir, x.assigned || car?.at ? 1 : 0, standing ? 1 : 0, car?.at ? car.at - t : null, stops.map(s => s[0]).join(' '), clock.map((c, i) => i ? c - clock[i - 1] : c)]);
    }
    return { t, late: FEEDS.length - ok.length, rows: steady(rows, t) };
  }, 300),

  // Delays and changes that apply right now.
  alerts: () => cached('alerts', 60, async () => {
    const d = await (await get('camsys%2Fsubway-alerts.json')).json(), t = now(), out = [];
    for (const e of d.entity || []) {
      const a = e.alert; if (!a) continue;
      const spans = a.active_period || [];
      if (spans.length && !spans.some(s => (+s.start || 0) <= t && (!+s.end || +s.end > t))) continue;
      const routes = [...new Set((a.informed_entity || []).map(i => i.route_id).filter(Boolean))], title = english(a.header_text);
      if (!title || !routes.length) continue;
      const m = a['transit_realtime.mercury_alert'] || {};
      const body = english(a.description_text);
      const twin = out.find(o => o.title === title); // the same news is often listed once per line
      if (twin) { twin.routes = [...new Set([...twin.routes, ...routes])]; continue; }
      out.push({ id: e.id, kind: plain(m.alert_type) || 'Service change', title, body: body && body !== title ? body.slice(0, 1200) : null, routes });
    }
    return { t, alerts: out };
  }, 1800),

  // Elevators that are out, and which stations have step-free access at all.
  elevators: () => cached('elevators', 300, async () => {
    const [out, all] = await Promise.all([
      get('nyct%2Fnyct_ene.json').then(r => r.json()),
      cached('equipment', DAY, async () => (await get('nyct%2Fnyct_ene_equipments.json')).json(), DAY * 7).then(c => c.data)
    ]);
    const ids = e => String(e?.elevatorsgtfsstopid || '').split(/[/,\s]+/).filter(Boolean), byNo = new Map(all.map(e => [e.equipmentno, e]));
    const lifts = all.filter(e => e.equipmenttype === 'EL' && e.ADA === 'Y');
    return {
      t: now(), stepFree: [...new Set(lifts.flatMap(ids))],
      out: out.filter(o => o.equipmenttype === 'EL' && o.isupcomingoutage !== 'Y').map(o => ({ stops: ids(byNo.get(o.equipment)), station: o.station, serving: o.serving, reason: o.reason, back: o.estimatedreturntoservice, ada: o.ADA === 'Y' }))
    };
  }, DAY)
});
