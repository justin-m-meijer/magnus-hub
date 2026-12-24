// The automatic cart on the hub (Magnus 1.3, Justin 24 Dec 2026): saved searches with "Add New
// Releases to Cart" on are looked up here every half hour, also while the phone is off or Magnus
// is closed. What fits waits in a per-phone "pending" list; the app takes it into its cart when it
// opens, comes to the front or gets a background refresh, and acknowledges it (by key, so twice is
// harmless). With a push relay (a subscription) the phone also gets "added to your cart".
//
// The same rules as the app (AutoCart.swift): the saved search's own filters, never passworded,
// one release per film or episode (1080p first, then 2160p, 720p, then most grabbed), never one
// already seen, pending, in the cart, queue or history, at most 5 per search per day and no more
// once the cart would hold 40. The app checks everything again when it takes them.
//
// Indexer API keys come from the app with the searches, are stored like the download servers'
// keys (config.json, mode 0600) and never leave the hub except to the indexer itself.
import type { Snapshot } from '../shared/types.ts';
import { save, type StoredConfig } from './config.ts';
import type { AlertPayload, PushSink } from './push.ts';

export const AUTOCART_EVERY_MS = Number(process.env.MAGNUS_AUTOCART_MINUTES ?? 30) * 60_000;
export const PER_SEARCH_PER_DAY = 5;
export const CART_CAP = 40;
const FIRST_LOOK_MS = 86_400_000;
const SEEN_LIMIT = 3000;
const MAX_BACKOFF_MS = 6 * 3_600_000;

export interface HubFilter {
  minSize?: number; maxSize?: number; maxAgeDays?: number; minGrabs?: number;
  include?: string; exclude?: string;
  resolutions?: string[]; sources?: string[]; codecs?: string[]; hdrOnly?: boolean; languages?: string[];
  /** Indexer ids; empty means all the search's indexers. */
  indexers?: string[];
}

export interface AutoCartIndexer { id: string; name: string; url: string; apiKey: string }

export interface AutoCartSearch {
  id: string; name: string; query: string; categories: number[];
  indexers: AutoCartIndexer[];
  filter: HubFilter;
  /** Releases posted before this are never added (when auto-add was turned on, less a day). */
  since: number;
  lastCheck: number;
}

export interface PendingRelease {
  key: string; searchId: string; indexerId: string; indexerName: string; guid: string; title: string;
  size: number; grabs?: number; posted?: number; categories: number[];
  nzbURL: string; detailsURL?: string; passworded?: boolean; addedAt: number;
}

export interface AutoCartDevice {
  deviceId: string;
  /** APNs device token, only when the phone wants pushes (a subscription: the relay refuses others). */
  token?: string;
  searches: AutoCartSearch[];
  /** Keys ("indexerId:guid") and titles in the cart when the phone last synced. */
  cartKeys: string[]; cartTitles: string[];
  pending: PendingRelease[];
  /** Keys and films/episodes ever added (or sent by the app as added): never again. */
  seen: string[]; works: string[];
  day: string; counts: Record<string, number>;
  updatedAt: number;
}

/** An indexer that failed or hit its limit waits before it is asked again. */
interface Backoff { until: number; failures: number }

export class AutoCart {
  private timer: NodeJS.Timeout | null = null;
  private backoff = new Map<string, Backoff>();

  constructor(private cfg: StoredConfig, private sink: PushSink, private snapshot: () => Snapshot, private now = () => Date.now()) {
    cfg.autocart ??= {};
  }

  // ---------- from the app ----------

  /** Body: {token?, searches: [{id, name, query, categories, indexers: [{id,name,url,apiKey}], filter}], cart: [{key,title}], seen?: [key]} */
  sync(deviceId: string, b: any): AutoCartDevice {
    if (!/^[\w-]{4,80}$/.test(deviceId)) throw new Error('deviceId is required');
    const token = typeof b?.token === 'string' ? b.token.toLowerCase() : undefined;
    if (token !== undefined && !/^[0-9a-f]{32,400}$/.test(token)) throw new Error('token must be a hex APNs device token');
    const prev = this.cfg.autocart![deviceId];
    const now = this.now();
    const searches = (Array.isArray(b?.searches) ? b.searches : []).slice(0, 50).map((s: any): AutoCartSearch => {
      const filter = cleanFilter(s.filter);
      const old = prev?.searches.find((p) => p.id === String(s.id) && p.query === String(s.query ?? '') && JSON.stringify(p.filter) === JSON.stringify(filter));
      return {
        id: String(s.id), name: String(s.name ?? s.query ?? ''), query: String(s.query ?? ''),
        categories: (Array.isArray(s.categories) ? s.categories : []).map(Number).filter(Number.isFinite),
        indexers: (Array.isArray(s.indexers) ? s.indexers : [])
          .filter((i: any) => typeof i?.url === 'string' && /^https?:\/\//i.test(i.url))
          .map((i: any) => ({ id: String(i.id ?? i.url), name: String(i.name ?? ''), url: i.url, apiKey: String(i.apiKey ?? '') })),
        filter,
        // A new or changed search looks back one day, as the app does.
        since: old?.since ?? now - FIRST_LOOK_MS, lastCheck: old?.lastCheck ?? 0,
      };
    });
    const cart = (Array.isArray(b?.cart) ? b.cart : []).slice(0, 500);
    const d: AutoCartDevice = {
      deviceId, token, searches,
      cartKeys: cart.map((c: any) => String(c.key ?? '')).filter(Boolean),
      cartTitles: cart.map((c: any) => String(c.title ?? '')).filter(Boolean),
      pending: (prev?.pending ?? []).filter((p) => searches.some((s: AutoCartSearch) => s.id === p.searchId)),
      seen: dedupe([...(Array.isArray(b?.seen) ? b.seen.map(String) : []), ...(prev?.seen ?? [])]).slice(0, SEEN_LIMIT),
      works: prev?.works ?? [],
      day: prev?.day ?? '', counts: prev?.counts ?? {},
      updatedAt: now,
    };
    if (!searches.length) { delete this.cfg.autocart![deviceId]; void save(); return d; }
    this.cfg.autocart![deviceId] = d;
    void save();
    this.schedule(5_000);
    return d;
  }

  unregister(deviceId: string) {
    if (this.cfg.autocart?.[deviceId]) { delete this.cfg.autocart[deviceId]; void save(); }
  }

  pending(deviceId: string): PendingRelease[] { return this.cfg.autocart?.[deviceId]?.pending ?? []; }

  /** The app took these (or decided against them): off the list, never again. */
  ack(deviceId: string, keys: string[]) {
    const d = this.cfg.autocart?.[deviceId];
    if (!d) return;
    const set = new Set(keys.map(String));
    d.pending = d.pending.filter((p) => !set.has(p.key));
    d.seen = dedupe([...set, ...d.seen]).slice(0, SEEN_LIMIT);
    void save();
  }

  // ---------- looking ----------

  schedule(delay = AUTOCART_EVERY_MS) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(async () => {
      await this.run().catch(() => {});
      this.schedule();
    }, delay);
    this.timer.unref?.();
  }

  stop() { if (this.timer) clearTimeout(this.timer); }

  async run(fetcher: typeof fetch = fetch) {
    const devices = Object.values(this.cfg.autocart ?? {});
    if (!devices.length) return;
    const snap = this.snapshot();
    const downloaded = new Set([...snap.queue.map((q) => plain(q.name)), ...snap.history.map((h) => plain(h.name))]);
    let changed = false;
    for (const d of devices) {
      const today = dayKey(this.now());
      if (d.day !== today) { d.day = today; d.counts = {}; }
      const added: PendingRelease[] = [];
      for (const s of d.searches) {
        if (this.now() - s.lastCheck < AUTOCART_EVERY_MS - 30_000) continue;
        const room = Math.min(PER_SEARCH_PER_DAY - (d.counts[s.id] ?? 0), CART_CAP - d.cartKeys.length - d.pending.length);
        s.lastCheck = this.now();
        changed = true;
        if (room <= 0) continue;
        const use = s.indexers.filter((i) => !s.filter.indexers?.length || s.filter.indexers.includes(i.id));
        const found = (await Promise.all(use.map((i) => this.ask(i, s, fetcher)))).flat();
        const skip = new Set([...d.seen, ...d.cartKeys, ...d.pending.map((p) => p.key)]);
        const inCart = new Set(d.cartTitles.map(plain));
        const works = new Set([...d.works, ...d.pending.map((p) => workKey(p.title))]);
        const picks = pick(found, s.filter, Math.max(s.since, this.now() - (s.filter.maxAgeDays ?? 2) * 86_400_000), this.now(), room,
          (r) => skip.has(r.key) || inCart.has(plain(r.title)) || downloaded.has(plain(r.title)) || works.has(workKey(r.title)));
        for (const r of picks) {
          const p: PendingRelease = { ...r, searchId: s.id, addedAt: this.now() };
          d.pending.push(p); added.push(p);
          d.works = [workKey(r.title), ...d.works].slice(0, SEEN_LIMIT);
        }
        d.counts[s.id] = (d.counts[s.id] ?? 0) + picks.length;
      }
      if (added.length && d.token) {
        const r = await this.sink.alert(d.token, cartAlert(added.map((a) => a.title)), 'autocart').catch(() => null);
        if (r?.gone) d.token = undefined;
      }
    }
    if (changed) await save();
  }

  /** One indexer, or nothing while it waits after a failure or a reached limit. */
  private async ask(i: AutoCartIndexer, s: AutoCartSearch, fetcher: typeof fetch): Promise<Found[]> {
    const b = this.backoff.get(i.url);
    if (b && b.until > this.now()) return [];
    try {
      const { items, limitReached } = await searchFull(i, s, fetcher);
      if (limitReached) this.backoff.set(i.url, { until: nextUtcMidnight(this.now()), failures: 0 });
      else this.backoff.delete(i.url);
      return items;
    } catch (e) {
      const failures = (b?.failures ?? 0) + 1;
      const wait = (e as IndexerError).status === 429 ? MAX_BACKOFF_MS : Math.min(MAX_BACKOFF_MS, AUTOCART_EVERY_MS * 2 ** failures);
      this.backoff.set(i.url, { until: this.now() + wait, failures });
      return [];
    }
  }
}

// ---------- rules (the same as the app's) ----------

export type Found = Omit<PendingRelease, 'searchId' | 'addedAt'>;

export function pick(found: Found[], f: HubFilter, since: number, now: number, room: number, skip: (r: Found) => boolean): Found[] {
  if (room <= 0) return [];
  const fresh = found.filter((r) => (r.posted ?? 0) > since && !isPassworded(r) && matches(r, f, now) && !skip(r));
  const best = new Map<string, Found>();
  for (const r of fresh) {
    const k = workKey(r.title);
    const have = best.get(k);
    if (have && !better(r, have)) continue;
    best.set(k, r);
  }
  return [...best.values()].sort((a, b) => (b.posted ?? 0) - (a.posted ?? 0)).slice(0, room);
}

function better(a: Found, b: Found) {
  const ra = rank(a.title), rb = rank(b.title);
  return ra !== rb ? ra < rb : (a.grabs ?? 0) > (b.grabs ?? 0);
}

/** 1080p first (what most Radarr and Sonarr profiles want), then 2160p, then 720p. */
export function rank(title: string) {
  const q = /\b(2160p|1080p|720p|480p)\b/i.exec(title.replace(/[._]/g, ' '))?.[1]?.toLowerCase();
  return q === '1080p' ? 0 : q === '2160p' ? 1 : q === '720p' ? 2 : 3;
}

export function isPassworded(r: Found) {
  return r.passworded === true || /\b(passworded|password)\b/i.test(r.title.replace(/[._-]/g, ' '));
}

export function matches(r: Found, f: HubFilter, now: number): boolean {
  if (f.minSize != null && r.size < f.minSize) return false;
  if (f.maxSize != null && r.size > f.maxSize) return false;
  if (f.maxAgeDays != null && r.posted != null && now - r.posted > f.maxAgeDays * 86_400_000) return false;
  if (f.minGrabs != null && (r.grabs ?? 0) < f.minGrabs) return false;
  const title = r.title.toLowerCase().replace(/[._-]/g, ' ');
  if (!words(f.include).every((w) => title.includes(w))) return false;
  if (words(f.exclude).some((w) => title.includes(w))) return false;
  const t = traits(r.title);
  if (f.resolutions?.length && !(t.resolution && f.resolutions.includes(t.resolution))) return false;
  if (f.sources?.length && !(t.source && f.sources.includes(t.source))) return false;
  if (f.codecs?.length && !(t.codec && f.codecs.includes(t.codec))) return false;
  if (f.hdrOnly && !t.hdr) return false;
  if (f.languages?.length && !f.languages.some((l) => t.languages.has(l))) return false;
  return true;
}

function words(s?: string) {
  return (s ?? '').toLowerCase().split(/[ ,]+/).filter(Boolean).map((w) => w.replace(/\./g, ' '));
}

/** What a scene-style title says about itself; the app's TitleTraits. */
export function traits(title: string) {
  const t = title.split(/[ ._\-\[\](){}+,]+/).filter(Boolean).map((w) => w.toUpperCase());
  const set = new Set(t);
  const has = (...w: string[]) => w.some((x) => set.has(x));
  const pair = (a: string, b: string) => t.some((x, i) => x === a && t[i + 1] === b);
  let resolution: string | undefined, source: string | undefined, codec: string | undefined;
  if (has('2160P', '4K', 'UHD')) resolution = 'uhd';
  else if (has('1080P', '1080I')) resolution = 'fhd';
  else if (has('720P')) resolution = 'hd';
  else if (has('576P', '480P', 'SD', 'DVDRIP', 'XVID', 'SDTV')) resolution = 'sd';
  if (has('REMUX')) source = 'remux';
  else if (has('BLURAY', 'BDRIP', 'BRRIP', 'BDREMUX') || pair('BLU', 'RAY')) source = 'bluray';
  else if (has('WEB', 'WEBDL', 'WEBRIP')) source = 'web';
  else if (has('HDTV', 'PDTV', 'SDTV')) source = 'hdtv';
  else if (has('DVDRIP', 'DVD9', 'DVD5', 'DVDR') || (has('DVD') && resolution)) source = 'dvd';
  if (has('X265', 'H265', 'HEVC')) codec = 'hevc';
  else if (has('X264', 'H264', 'AVC')) codec = 'avc';
  else if (has('AV1')) codec = 'av1';
  const dv = has('DV', 'DOVI', 'DOLBYVISION') || pair('DOLBY', 'VISION');
  const hdr = dv || has('HDR', 'HDR10', 'HDR10PLUS', 'HLG') || t.some((x) => x.startsWith('HDR10'));
  const languages = new Set<string>();
  if (has('NLSUBS', 'NLSUB', 'NLSUBBED') || pair('NL', 'SUBS') || pair('NL', 'SUBBED') || pair('DUTCH', 'SUBS')) languages.add('dutchSubs');
  if ((has('DUTCH', 'NLD', 'FLEMISH', 'VLAAMS') || (has('NL') && !languages.has('dutchSubs'))) && !pair('DUTCH', 'SUBS')) languages.add('dutch');
  if (has('MULTI', 'MULTISUBS')) languages.add('multi');
  if (has('ENGLISH', 'ENG')) languages.add('english');
  if (has('GERMAN', 'GER')) languages.add('german');
  if (has('FRENCH', 'TRUEFRENCH', 'VFF', 'VOSTFR')) languages.add('french');
  if (has('SPANISH', 'ESP', 'CASTELLANO', 'LATINO')) languages.add('spanish');
  if (has('ITALIAN', 'ITA')) languages.add('italian');
  return { resolution, source, codec, hdr, languages };
}

/** The film or episode a release is of: "sintel2010", "pioneerone|1|4". */
export function workKey(title: string) {
  const s = title.replace(/[._]/g, ' ');
  const ep = /^(.*?)\bS(\d{1,2})E(\d{1,3})/i.exec(s);
  if (ep) return `${plain(ep[1]!.replace(/\b(19|20)\d{2}\s*$/, ''))}|${Number(ep[2])}|${Number(ep[3])}`;
  const film = /^(.+?)\s\(?((?:19|20)\d{2})\)?\b/.exec(s);
  if (film) return plain(`${film[1]}${film[2]}`);
  return plain(s.split(/\b(2160p|1080p|720p|480p|WEB|BluRay|HDTV|x264|x265)\b/i)[0] ?? s);
}

export function plain(s: string) { return s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, ''); }

function cleanFilter(f: any): HubFilter {
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  const list = (v: unknown) => (Array.isArray(v) ? v.map(String).slice(0, 20) : []);
  return {
    minSize: num(f?.minSize), maxSize: num(f?.maxSize), maxAgeDays: num(f?.maxAgeDays), minGrabs: num(f?.minGrabs),
    include: typeof f?.include === 'string' ? f.include : '', exclude: typeof f?.exclude === 'string' ? f.exclude : '',
    resolutions: list(f?.resolutions), sources: list(f?.sources), codecs: list(f?.codecs), hdrOnly: f?.hdrOnly === true,
    languages: list(f?.languages), indexers: list(f?.indexers),
  };
}

// ---------- the indexer ----------

class IndexerError extends Error { constructor(public status: number) { super(`indexer answered ${status}`); } }

/** A Newznab search with everything the rules need; `limitReached` when the indexer says its API limit is (nearly) used. */
export async function searchFull(i: AutoCartIndexer, s: AutoCartSearch, fetcher: typeof fetch = fetch) {
  const u = new URL(i.url.replace(/\/+$/, '') + (/\/api$/i.test(i.url) ? '' : '/api'));
  u.searchParams.set('t', 'search');
  u.searchParams.set('apikey', i.apiKey);
  if (s.query) u.searchParams.set('q', s.query);
  if (s.categories.length) u.searchParams.set('cat', s.categories.join(','));
  u.searchParams.set('maxage', String(Math.max(1, s.filter.maxAgeDays ?? 2)));
  u.searchParams.set('limit', '50');
  u.searchParams.set('extended', '1');
  const res = await fetcher(u, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new IndexerError(res.status);
  const xml = await res.text();
  const err = /<error[^>]*code="(\d+)"/.exec(xml);
  // 429 or Newznab 500 (request limit reached) / 501 (download limit): wait for the next day.
  if (err) throw new IndexerError(['500', '501', '429'].includes(err[1]!) ? 429 : 400);
  const lim = /<newznab:apilimits[^>]*apicurrent="(\d+)"[^>]*apimax="(\d+)"/.exec(xml);
  const limitReached = !!lim && Number(lim[2]) > 0 && Number(lim[1]) >= Number(lim[2]) * 0.9;
  const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => m[1]!).map((it): Found | null => {
    const tag = (n: string) => unescape(new RegExp(`<${n}(?:\\s[^>]*)?>([\\s\\S]*?)</${n}>`).exec(it)?.[1] ?? '');
    const attrs = [...it.matchAll(/<(?:newznab|torznab):attr\s+name="([^"]+)"\s+value="([^"]*)"\s*\/?>/g)].map((m) => [m[1]!, unescape(m[2]!)] as const);
    const attr = (n: string) => attrs.find((a) => a[0] === n)?.[1];
    const enclosure = /<enclosure[^>]*url="([^"]+)"/.exec(it)?.[1];
    const link = enclosure ? unescape(enclosure) : tag('link');
    const title = tag('title');
    const guid = attr('guid') ?? (tag('guid') || link);
    if (!title || !link || !guid) return null;
    const posted = Date.parse(attr('usenetdate') ?? tag('pubDate'));
    const g = tag('guid');
    const grabs = Number(attr('grabs'));
    return {
      key: `${i.id}:${guid}`, indexerId: i.id, indexerName: i.name, guid, title,
      size: Number(attr('size') ?? /<enclosure[^>]*length="(\d+)"/.exec(it)?.[1] ?? 0) || 0,
      grabs: Number.isFinite(grabs) && attr('grabs') != null ? grabs : undefined,
      posted: Number.isFinite(posted) ? posted : undefined,
      categories: attrs.filter((a) => a[0] === 'category').map((a) => Number(a[1])).filter(Number.isFinite),
      nzbURL: link, detailsURL: g.startsWith('http') ? g.replace('#comments', '') : undefined,
      passworded: attr('password') != null ? attr('password') !== '0' : undefined,
    };
  }).filter((r): r is Found => !!r);
  return { items, limitReached };
}

/** For logs: an indexer or server URL without its key. */
export function redact(s: string) { return s.replace(/([?&](?:apikey|api_key|r|i|key|token)=)[^&\s]+/gi, '$1…'); }

function unescape(s: string) {
  return s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').trim();
}

function dedupe(a: string[]) { return [...new Set(a)]; }
function dayKey(t: number) { const d = new Date(t); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; }
function nextUtcMidnight(t: number) { const d = new Date(t); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) + 5 * 60_000; }

/** Localized on the phone (title-loc-key); the body is release names, which need no translation. */
export function cartAlert(titles: string[]): AlertPayload {
  const shown = titles.slice(0, 3).join('\n') + (titles.length > 3 ? `\n+${titles.length - 3}` : '');
  return {
    aps: {
      alert: { 'title-loc-key': 'Added to Your Cart', title: 'Added to Your Cart', body: shown },
      sound: 'default', 'thread-id': 'autocart', 'filter-criteria': 'autocart',
    },
    open: 'cart',
  };
}
