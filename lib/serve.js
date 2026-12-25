// Shared by the bus and train backends: caching, limits and replies.
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';

export class ApiError extends Error {
  constructor(slug, message, status = 502) { super(message); this.slug = slug; this.status = status; }
}
export const now = () => Math.floor(Date.now() / 1000);
export const DAY = 86400;

/* One upstream call at a time per item, and the older copy while the source is down. */
const cache = new Map(), RETRY = 31;
export async function cached(name, ttl, build, maxStale = 600) {
  const clock = () => Date.now() / 1000;
  let e = cache.get(name);
  if (!e) {
    if (cache.size > 800) for (const k of [...cache.keys()].slice(0, 200)) if (k.includes(' ')) cache.delete(k);
    cache.set(name, e = { at: 0, tried: 0 });
  }
  const left = () => Math.max(1, Math.floor(ttl - (clock() - e.at)));
  if (e.data && clock() - e.at < ttl) return { data: e.data, left: left() };
  const usable = e.data && clock() - e.at < maxStale;
  if (!e.job) {
    if (e.error && clock() - e.tried < Math.min(ttl, RETRY)) { // wait before trying again after a failure
      if (usable) return { data: e.data, left: 5 };
      throw e.error;
    }
    e.tried = clock();
    e.job = build(e.data).then(d => { e.data = d; e.at = e.tried; e.error = null; }, err => { e.error = err; }).finally(() => { e.job = null; });
  }
  await e.job;
  if (e.error) { if (usable && e.error.slug !== 'bad_key') return { data: e.data, left: 5 }; throw e.error; }
  return { data: e.data, left: left() };
}

// Stops one visitor from using up the feeds. Shared copies from Vercel's edge do not count.
const visits = new Map();
function limit(req) {
  const who = String(req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || '').split(',')[0], minute = Math.floor(Date.now() / 60000);
  if (visits.minute !== minute) { visits.clear(); visits.minute = minute; }
  const n = (visits.get(who) || 0) + 1;
  visits.set(who, n);
  if (who && n > 200) throw new ApiError('too_many', 'Too many requests. Try again in a minute.', 429);
}

export function param(q, name, pattern) {
  const v = q.get(name) ?? '';
  if (!pattern.test(v)) throw new ApiError('bad_request', `Missing or invalid: ${name}`, 400);
  return v;
}

export function serve(actions, check = () => {}) {
  return async function handler(req, res) {
    let status = 200, body, shared = 'no-store';
    try {
      limit(req);
      check();
      const q = new URL(req.url, 'http://localhost').searchParams, action = q.get('action') || '';
      if (!Object.hasOwn(actions, action)) throw new ApiError('bad_request', 'Unknown action.', 400);
      const { data, left } = await actions[action](q);
      body = data;
      // Vercel's edge shares this copy between visitors, and hands out the last one while it fetches the next.
      shared = `max-age=${left}, stale-while-revalidate=120`;
    } catch (e) {
      if (!(e instanceof ApiError)) console.error('api:', e.message);
      status = e.status || 500;
      body = { error: e.slug || 'server', message: e instanceof ApiError ? e.message : 'The server hit an unexpected problem.' };
    }
    const json = JSON.stringify(body);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Vercel-CDN-Cache-Control', shared);
    if (status === 200) { // lets a phone skip the download when nothing has changed
      const tag = `"${createHash('sha1').update(json).digest('base64url').slice(0, 20)}"`;
      res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
      res.setHeader('ETag', tag);
      if ((req.headers['if-none-match'] || '').includes(tag)) { res.statusCode = 304; return res.end(); }
    } else res.setHeader('Cache-Control', 'no-store');
    res.statusCode = status;
    res.setHeader('Vary', 'Accept-Encoding');
    if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) { res.setHeader('Content-Encoding', 'gzip'); res.end(gzipSync(json)); }
    else res.end(json);
  };
}
