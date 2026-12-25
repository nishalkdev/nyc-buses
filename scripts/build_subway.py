"""Builds public/subway.json from the MTA's subway schedule (GTFS).

    npm pack mta-gtfs-static && tar xzf mta-gtfs-static-*.tgz && unzip package/gtfs_json.zip 'gtfs_json/subway/*'
    python3 scripts/build_subway.py gtfs_json/subway

Run it again when the MTA changes its schedule. The "until" date in the output says when this one ends.
"""
import json, math, sys
from collections import Counter, defaultdict
from statistics import median

src = sys.argv[1]
load = lambda n: json.load(open(f'{src}/{n}.json'))
stops, trips, routes = load('stops'), load('trips'), load('routes')
KX, KY = math.cos(math.radians(40.73)) * 111320, 110574  # metres per degree in NYC

# ---------- stations ----------
parents = [s for s in stops if s['location_type'] == '1']
pid = {s['stop_id']: i for i, s in enumerate(parents)}
parent = lambda sid: sid if sid in pid else (sid[:-1] if sid[:-1] in pid else None)
pos = [(float(s['stop_lon']) * KX, float(s['stop_lat']) * KY) for s in parents]
root = list(range(len(parents)))
def find(i):
    while root[i] != i: root[i] = root[root[i]]; i = root[i]
    return i
transfers = {}
for t in load('transfers'):
    a, b = pid.get(t['from_stop_id']), pid.get(t['to_stop_id'])
    if a is None or b is None or t['transfer_type'] == '3': continue
    transfers[(a, b)] = int(t['min_transfer_time'] or 180)
    if a != b: root[find(a)] = find(b)

# ---------- trips -> patterns ----------
sec = lambda s: (lambda h, m, x: h * 3600 + m * 60 + x)(*map(int, s.split(':')))
times = defaultdict(list)
for r in load('stop_times'): times[r['trip_id']].append((int(r['stop_sequence']), r['stop_id'], sec(r['arrival_time'])))
services = sorted({t['service_id'] for t in trips})
patterns, shape_of = defaultdict(list), defaultdict(Counter)
served = defaultdict(Counter)
for t in trips:
    st = sorted(times[t['trip_id']])
    seq = tuple(pid[parent(s)] for _, s, _ in st)
    if len(seq) < 2: continue
    d = 0 if st[0][1].endswith('N') else 1
    start = st[0][2]
    patterns[(t['route_id'], d, seq)].append((services.index(t['service_id']), start, [x[2] - start for x in st]))
    if t['shape_id']: shape_of[(t['route_id'], d, seq)][t['shape_id']] += 1
    for s in seq: served[s][t['route_id']] += 1

# ---------- track geometry ----------
shapes = defaultdict(list)
for p in load('shapes'): shapes[p['shape_id']].append((int(p['shape_pt_sequence']), float(p['shape_pt_lon']), float(p['shape_pt_lat'])))
xy = {k: [(x * KX, y * KY) for _, x, y in sorted(v)] for k, v in shapes.items()}

def simplify(pts, tol):
    if len(pts) < 3: return pts
    keep, stack = {0, len(pts) - 1}, [(0, len(pts) - 1)]
    while stack:
        a, b = stack.pop(); (ax, ay), (bx, by) = pts[a], pts[b]; l = math.hypot(bx - ax, by - ay) or 1e-9; best, k = 0, None
        for i in range(a + 1, b):
            px, py = pts[i]; f = max(0, min(1, ((px - ax) * (bx - ax) + (py - ay) * (by - ay)) / l / l))
            d = math.hypot(ax + (bx - ax) * f - px, ay + (by - ay) * f - py)
            if d > best: best, k = d, i
        if best > tol: keep.add(k); stack += [(a, k), (k, b)]
    return [pts[i] for i in sorted(keep)]

def cut(line, seq):
    """Split a track line at each stop. Returns one piece per hop, or None if the line does not fit."""
    cum = [0]
    for a, b in zip(line, line[1:]): cum.append(cum[-1] + math.dist(a, b))
    at, lo = [], 0
    for s in seq:
        px, py = pos[s]; best = (1e9, 0, 0)
        for i in range(lo, len(line) - 1):
            (ax, ay), (bx, by) = line[i], line[i + 1]; l2 = (bx - ax) ** 2 + (by - ay) ** 2 or 1e-9
            f = max(0, min(1, ((px - ax) * (bx - ax) + (py - ay) * (by - ay)) / l2)); q = (ax + (bx - ax) * f, ay + (by - ay) * f)
            d = math.dist(q, pos[s])
            if d < best[0] - 1: best = (d, i, cum[i] + math.dist((ax, ay), q), q)
            elif best[0] < 60 and d > 700: break
        if best[0] > 250: return None
        at.append(best[1:]); lo = best[1]
    out = []
    for (i, sa, qa), (j, sb, qb) in zip(at, at[1:]):
        if sb < sa: return None
        out.append([qa] + [line[k] for k in range(i + 1, j + 1) if sa < cum[k] < sb] + [qb])
    return out

def encode(pts):
    out, px, py = [], 0, 0
    for x, y in pts:
        lat, lon = round(y / KY * 1e5), round(x / KX * 1e5)
        for v in (lat - py, lon - px):
            v = ~(v << 1) if v < 0 else v << 1
            while v >= 32: out.append(chr((32 | (v & 31)) + 63)); v >>= 5
            out.append(chr(v + 63))
        px, py = lon, lat
    return ''.join(out)

segs, runs, missed = {}, defaultdict(list), 0
for key, runs_ in patterns.items():
    seq = key[2]
    for _, _, off in runs_:
        for a, b, x, y in zip(seq, seq[1:], off, off[1:]): runs[(a, b)].append(y - x)
for key in sorted(patterns, key=lambda k: -len(patterns[k])):
    seq = key[2]
    if all((a, b) in segs for a, b in zip(seq, seq[1:])): continue
    pieces = None
    for sid, _ in shape_of[key].most_common(): 
        pieces = cut(xy[sid], seq)
        if pieces: break
    if not pieces: missed += 1; continue
    for a, b, p in zip(seq, seq[1:], pieces): segs.setdefault((a, b), p)
for a, b in list(runs):  # any hop without its own track: use the opposite direction, else a straight line
    if (a, b) not in segs: segs[(a, b)] = segs[(b, a)][::-1] if (b, a) in segs else [pos[a], pos[b]]

# ---------- coloured lines for the map (each piece of track once per colour) ----------
color = {r['route_id']: '#' + (r.get('route_color') or '6E7277') for r in routes}
order = []
for r in routes:
    if color[r['route_id']] not in order: order.append(color[r['route_id']])
edge = defaultdict(set); npt = lambda p: (round(p[0] / 4), round(p[1] / 4)); real = {}
for (route, d, seq), n in patterns.items():
    if d == 1 or len(n) < 8: continue
    for sid, _ in shape_of[(route, d, seq)].most_common(1):
        pts = simplify(xy[sid], 3)
        # keep every station on the line, so different routes share the same break points
        for a, b in zip(pts, pts[1:]): pass
        for a, b in zip(xy[sid], xy[sid][1:]):
            ka, kb = npt(a), npt(b); real.setdefault(ka, a); real.setdefault(kb, b)
            if ka != kb: edge[(ka, kb) if ka < kb else (kb, ka)].add(color[route])
lines = []
groups = defaultdict(set)
for e, cs in edge.items(): groups[tuple(sorted(cs, key=order.index))].add(e)
for cs, es in groups.items():
    adj = defaultdict(set)
    for a, b in es: adj[a].add(b); adj[b].add(a)
    left = set(es)
    pop = lambda a, b: left.discard((a, b) if a < b else (b, a))
    has = lambda a, b: ((a, b) if a < b else (b, a)) in left
    starts = [n for n in adj if len(adj[n]) != 2] + list(adj)
    for s in starts:
        for n in list(adj[s]):
            if not has(s, n): continue
            chain = [s, n]; pop(s, n)
            while len(adj[chain[-1]]) == 2:
                nxt = [x for x in adj[chain[-1]] if has(chain[-1], x)]
                if not nxt: break
                pop(chain[-1], nxt[0]); chain.append(nxt[0])
            pts = simplify([real[k] for k in chain], 4)
            if sum(math.dist(a, b) for a, b in zip(pts, pts[1:])) > 25: lines.append([[order.index(c) for c in cs], encode(pts)])

# ---------- timetable ----------
table = []
for (route, d, seq), rows in sorted(patterns.items(), key=lambda kv: (kv[0][0], kv[0][1], -len(kv[1]))):
    off = [round(median(r[2][i] for r in rows) / 5) * 5 for i in range(len(seq))]
    svc = {}
    for s in range(len(services)):
        st = sorted(round(r[1] / 30) for r in rows if r[0] == s)
        if st: svc[s] = [st[0]] + [b - a for a, b in zip(st, st[1:])]
    table.append([route, d, list(seq), [b - a for a, b in zip([0] + off, off)][1:], svc])

cal = {c['service_id']: c for c in load('calendar')}
days = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']
extra = defaultdict(dict)
for c in load('calendar_dates'): extra[c['date']][services.index(c['service_id'])] = c['exception_type'] == '1'
info = load('feed_info')[0]
seg_out = [[a, b, encode(simplify(p, 3)), round(median(runs[(a, b)]))] for (a, b), p in segs.items() if (a, b) in runs]
out = {
    'until': info['feed_end_date'],
    'colors': order,
    'routes': [[r['route_id'], r['route_short_name'], r['route_long_name'], order.index(color[r['route_id']])] for r in routes],
    'stations': [[s['stop_id'], s['stop_name'], round(float(s['stop_lat']), 5), round(float(s['stop_lon']), 5), find(i), ' '.join(sorted(r for r, n in served[i].items() if n > 12))] for i, s in enumerate(parents)],
    'transfers': [[a, b, t] for (a, b), t in transfers.items() if a != b],
    'segs': seg_out, 'lines': lines, 'table': table,
    'services': [[int(cal[s][d]) for d in days] for s in services], 'dates': extra,
}
json.dump(out, open('public/subway.json', 'w'), separators=(',', ':'))
print('stations', len(parents), 'complexes', len({find(i) for i in range(len(parents))}), 'patterns', len(table), 'hops', len(seg_out), 'no track', missed, 'line pieces', len(lines))
