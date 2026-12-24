// Mock Radarr (v5) and Sonarr (v4): just enough of the v3 API for Magnus. Their queue and history
// follow the mock SABnzbd and NZBGet simulators, so downloads match by id (SABnzbd) or by name
// (NZBGet, whose id Radarr and Sonarr keep in a "drone" parameter Magnus can't see).
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { deflateSync } from 'node:zlib';
import type { Sim } from './sim.ts';

export type ArrKind = 'radarr' | 'sonarr';
export interface MockArrOptions { apiKey?: string; user?: string; pass?: string; authDisabled?: boolean }

interface Media { id: number; title: string; year: number; color: [number, number, number]; match?: string; hasFile: boolean; monitored: boolean; inLibrary: boolean; tmdbId?: number; tvdbId?: number; imdbId?: string; digital?: number; profile?: number; seasonsOff?: number[] }
interface Episode { id: number; seriesId: number; season: number; episode: number; title: string; air: number; hasFile: boolean; match?: string }

const day = 86_400_000;

// ---- a tiny PNG, so posters have something to show
function crc32(b: Buffer) { let c = ~0; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; }
function chunk(type: string, data: Buffer) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function poster([r, g, b]: [number, number, number]) {
  const w = 100, h = 150;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    // darker towards the bottom, with a light band: enough to tell posters apart
    const f = y > 100 && y < 112 ? 1.35 : 1 - (y / h) * 0.45;
    for (let x = 0; x < w; x++) {
      const o = y * (w * 3 + 1) + 1 + x * 3;
      raw[o] = Math.min(255, r * f); raw[o + 1] = Math.min(255, g * f); raw[o + 2] = Math.min(255, b * f);
    }
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

export function startMockArr(port: number, kind: ArrKind, sims: Sim[], opts: MockArrOptions = {}): Server {
  // 32 hex characters, like the real keys.
  const apiKey = opts.apiKey ?? (kind === 'radarr' ? 'a1b2c3d4e5f60718293a4b5c6d7e8f90' : 'f0e1d2c3b4a5968778695a4b3c2d1e0f');
  const user = opts.user ?? 'mock', pass = opts.pass ?? 'mock-pass';
  const appName = kind === 'radarr' ? 'Radarr' : 'Sonarr';
  const now = Date.now();

  const media: Media[] = kind === 'radarr' ? [
    { id: 1, title: 'Sintel', year: 2010, color: [160, 68, 43], match: 'sintel2010', hasFile: false, monitored: true, inLibrary: true, tmdbId: 45745, imdbId: 'tt1727587' },
    { id: 2, title: 'Big Buck Bunny', year: 2008, color: [92, 140, 60], match: 'bigbuckbunny2008', hasFile: false, monitored: true, inLibrary: true, tmdbId: 10378, imdbId: 'tt1254207' },
    { id: 3, title: 'Tears of Steel', year: 2012, color: [43, 94, 138], match: 'tearsofsteel2012', hasFile: true, monitored: true, inLibrary: true, tmdbId: 133701, imdbId: 'tt2285752' },
    { id: 4, title: 'Elephants Dream', year: 2006, color: [74, 74, 82], match: 'elephantsdream2006', hasFile: false, monitored: true, inLibrary: true, tmdbId: 9761, imdbId: 'tt0807840' },
    { id: 5, title: 'Cosmos Laundromat', year: 2015, color: [120, 70, 150], match: 'cosmoslaundromat2015', hasFile: true, monitored: true, inLibrary: true, tmdbId: 358332 },
    { id: 6, title: 'Spring', year: 2019, color: [47, 122, 91], match: 'spring2019', hasFile: false, monitored: true, inLibrary: true, tmdbId: 593691 },
    { id: 7, title: 'Sprite Fright', year: 2021, color: [196, 120, 40], hasFile: false, monitored: true, inLibrary: true, tmdbId: 853413, digital: now + 2 * day },
    { id: 8, title: 'Agent 327: Operation Barbershop', year: 2017, color: [107, 63, 160], match: 'agent3272017', hasFile: true, monitored: true, inLibrary: true, tmdbId: 457251 },
    { id: 0, title: 'Glass Half', year: 2015, color: [30, 120, 150], hasFile: false, monitored: false, inLibrary: false, tmdbId: 369557 },
    { id: 0, title: 'Charge', year: 2022, color: [180, 50, 50], hasFile: false, monitored: false, inLibrary: false, tmdbId: 1009000 },
  ] : [
    { id: 1, title: 'Caminandes', year: 2013, color: [210, 150, 60], hasFile: false, monitored: true, inLibrary: true, tvdbId: 300001 },
    { id: 2, title: 'Wing It!', year: 2023, color: [60, 110, 170], hasFile: false, monitored: true, inLibrary: true, tvdbId: 300002 },
    { id: 3, title: 'Open Movie Shorts', year: 2019, color: [120, 160, 80], hasFile: true, monitored: true, inLibrary: true, tvdbId: 300003 },
    { id: 0, title: 'Blender Studio Weekly', year: 2024, color: [200, 90, 120], hasFile: false, monitored: false, inLibrary: false, tvdbId: 300004 },
  ];
  const episodes: Episode[] = kind === 'sonarr' ? [
    { id: 101, seriesId: 1, season: 1, episode: 1, title: 'Gran Dillama', air: now - 400 * day, hasFile: true },
    { id: 102, seriesId: 1, season: 1, episode: 2, title: 'Gran Dillama Returns', air: now - 300 * day, hasFile: false },
    { id: 103, seriesId: 1, season: 1, episode: 3, title: 'Llamigos', air: now - 200 * day, hasFile: true, match: 'caminandesllamigos2016' },
    { id: 201, seriesId: 2, season: 1, episode: 1, title: 'Pilot', air: now - 20 * day, hasFile: false },
    { id: 202, seriesId: 2, season: 1, episode: 2, title: 'Lift Off', air: now + 1 * day + 3 * 3600_000, hasFile: false },
    { id: 203, seriesId: 2, season: 1, episode: 3, title: 'Orbit', air: now + 5 * day, hasFile: false },
    { id: 104, seriesId: 1, season: 2, episode: 1, title: 'Coati Calamity', air: now + 3 * day, hasFile: false },
  ] : [];

  // Downloads Radarr/Sonarr "sent" (by name), and what happened after.
  const blocked = new Set<string>(); // download ids taken out of the queue with blocklist
  const commands: { id: number; name: string; ids: number[]; at: number; found: boolean }[] = [];
  let nextId = 900;

  const images = (m: Media) => [{ coverType: 'poster', url: `/MediaCover/${m.id || 9000 + (m.tmdbId ?? m.tvdbId ?? 0) % 1000}/poster.jpg?lastWrite=1`, remoteUrl: '' }];
  const movieJson = (m: Media) => ({ id: m.id, title: m.title, year: m.year, hasFile: m.hasFile, monitored: m.monitored, isAvailable: !m.digital, tmdbId: m.tmdbId, imdbId: m.imdbId, digitalRelease: m.digital ? new Date(m.digital).toISOString() : undefined, images: images(m), overview: `${m.title} is an open movie by the Blender Studio.`, sizeOnDisk: m.hasFile ? 2.1e9 : 0, qualityProfileId: m.profile ?? 1, rootFolderPath: '/data/movies',
    runtime: 8 + (m.id * 3) % 10, genres: ['Animation', 'Short', 'Fantasy'], certification: 'PG', studio: 'Blender Studio', inCinemas: new Date(Date.UTC(m.year, 2, 10)).toISOString(),
    ratings: { imdb: { value: 6 + (m.id % 4) * 0.45, votes: 2000 }, tmdb: { value: 6.2 + (m.id % 3) * 0.4, votes: 200 }, rottenTomatoes: { value: 70 + m.id * 3, votes: 0 } },
    ...(m.hasFile ? { movieFile: { size: 2.1e9, quality: { quality: { name: 'WEBDL-1080p' } } } } : {}) });
  const seriesJson = (m: Media) => {
    const eps = episodes.filter((e) => e.seriesId === m.id && e.air < now);
    return { id: m.id, title: m.title, year: m.year, monitored: m.monitored, tvdbId: m.tvdbId, images: images(m), overview: `${m.title}, an open series.`, statistics: { episodeCount: eps.length, episodeFileCount: eps.filter((e) => e.hasFile).length, totalEpisodeCount: eps.length }, seasons: [...new Set(episodes.filter((e) => e.seriesId === m.id).map((e) => e.season))].map((n) => { const se = eps.filter((e) => e.season === n); return { seasonNumber: n, monitored: m.seasonsOff?.includes(n) ? false : true, statistics: { episodeCount: se.length, episodeFileCount: se.filter((e) => e.hasFile).length } }; }),
      qualityProfileId: m.profile ?? 1, rootFolderPath: '/data/tv', network: 'Blender Studio', runtime: 3, genres: ['Animation', 'Comedy'], ratings: { value: 7.6, votes: 120 },
      firstAired: new Date(Date.UTC(m.year, 0, 15)).toISOString() };
  };
  const episodeJson = (e: Episode) => ({ id: e.id, seriesId: e.seriesId, seasonNumber: e.season, episodeNumber: e.episode, title: e.title, airDateUtc: new Date(e.air).toISOString(), hasFile: e.hasFile, monitored: true });

  /** Which library item a download name belongs to. */
  function matchName(name: string): { m?: Media; e?: Episode } {
    const n = norm(name);
    if (kind === 'sonarr') {
      const e = episodes.find((x) => x.match && n.startsWith(x.match));
      if (e) return { m: media.find((s) => s.id === e.seriesId), e };
      const se = name.match(/^(.+?)[. ]S(\d+)E(\d+)/i);
      if (se) {
        const m = media.find((s) => s.inLibrary && norm(s.title) === norm(se[1]!));
        const e2 = m && episodes.find((x) => x.seriesId === m.id && x.season === +se[2]! && x.episode === +se[3]!);
        if (m && e2) return { m, e: e2 };
      }
      return {};
    }
    return { m: media.find((m) => m.inLibrary && ((m.match && n.startsWith(m.match)) || n.startsWith(norm(m.title) + m.year))) };
  }
  // NZBGet's id is not what Radarr/Sonarr keep: there they keep a "drone" value of their own.
  const downloadId = (sim: Sim, id: string) => (sim === sims[0] ? id : `drone-${id}`);

  function queueRecords() {
    const out: unknown[] = [];
    let qid = 1;
    for (const sim of sims) {
      for (const j of sim.jobs) {
        const { m, e } = matchName(j.name);
        if (!m) continue;
        const did = downloadId(sim, j.id);
        if (blocked.has(did)) continue;
        out.push({ id: qid++, downloadId: did, title: j.name, size: j.size, sizeleft: j.size - j.done, status: j.paused ? 'paused' : 'downloading', trackedDownloadStatus: 'ok', trackedDownloadState: 'downloading', statusMessages: [], protocol: 'usenet', downloadClient: sim === sims[0] ? 'SABnzbd' : 'NZBGet',
          ...(kind === 'radarr' ? { movieId: m.id, movie: movieJson(m) } : { seriesId: m.id, episodeId: e!.id, series: seriesJson(m), episode: episodeJson(e!) }) });
      }
      // A finished download Radarr could not import (Elephants Dream): it waits in the queue.
      for (const h of sim.hist) {
        const { m, e } = matchName(h.name);
        const did = downloadId(sim, h.id);
        if (!m || !h.ok || blocked.has(did) || !norm(h.name).startsWith('elephantsdream')) continue;
        out.push({ id: qid++, downloadId: did, title: h.name, size: h.size, sizeleft: 0, status: 'completed', trackedDownloadStatus: 'warning', trackedDownloadState: 'importBlocked',
          statusMessages: [{ title: h.name, messages: ['No video files were found in the selected folder.'] }], protocol: 'usenet', downloadClient: 'SABnzbd',
          ...(kind === 'radarr' ? { movieId: m.id, movie: movieJson(m) } : { seriesId: m.id, episodeId: e!.id, series: seriesJson(m), episode: episodeJson(e!) }) });
      }
    }
    return out;
  }

  function historyRecords() {
    const out: { id: number; date: string; [k: string]: unknown }[] = [];
    let hid = 1;
    for (const sim of sims) {
      for (const h of sim.hist) {
        const { m, e } = matchName(h.name);
        if (!m) continue;
        const did = downloadId(sim, h.id);
        const base = { downloadId: did, sourceTitle: h.name, ...(kind === 'radarr' ? { movieId: m.id, movie: movieJson(m) } : { seriesId: m.id, episodeId: e!.id, series: seriesJson(m), episode: episodeJson(e!) }) };
        out.push({ id: hid++, eventType: 'grabbed', date: new Date(h.at - h.secs * 1000).toISOString(), data: { indexer: 'Mock Indexer' }, ...base });
        if (!h.ok) out.push({ id: hid++, eventType: 'downloadFailed', date: new Date(h.at).toISOString(), data: { message: 'Download failed in the download client' }, ...base });
        else if (!norm(h.name).startsWith('elephantsdream')) out.push({ id: hid++, eventType: 'downloadFolderImported', date: new Date(h.at + 5000).toISOString(), data: { importedPath: kind === 'radarr' ? `/data/movies/${m.title} (${m.year})` : `/data/tv/${m.title}` }, ...base });
      }
    }
    return out.sort((a, b) => b.date.localeCompare(a.date));
  }

  function grab(m: Media, e?: Episode) {
    const name = kind === 'radarr' ? `${m.title.replace(/[^A-Za-z0-9]+/g, '.')}.${m.year}.1080p.WEB-DL` : `${m.title.replace(/[^A-Za-z0-9]+/g, '.')}.S${String(e!.season).padStart(2, '0')}E${String(e!.episode).padStart(2, '0')}.1080p.WEB-DL`;
    sims[0]!.add(name, kind === 'radarr' ? 'movies' : 'tv');
  }

  async function body(req: IncomingMessage): Promise<string> {
    const parts: Buffer[] = [];
    for await (const c of req) parts.push(c as Buffer);
    return Buffer.concat(parts).toString('utf8');
  }

  const server = createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    const send = (o: unknown, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    const cookie = req.headers.cookie ?? '';
    const loggedIn = opts.authDisabled || cookie.includes(`${kind}auth=ok`);

    // The web UI: its title says what it is (Magnus's discovery reads it).
    if (req.method === 'GET' && (u.pathname === '/' || u.pathname === '/login')) {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end(`<!doctype html><html><head><title>${appName}</title></head><body>${appName}</body></html>`);
    }
    if (req.method === 'POST' && u.pathname === '/login') {
      const f = new URLSearchParams(await body(req));
      if (f.get('username') === user && f.get('password') === pass) {
        res.writeHead(302, { location: '/', 'set-cookie': `${kind}auth=ok; Path=/; HttpOnly` });
      } else {
        res.writeHead(302, { location: '/login?loginFailed=true' });
      }
      return res.end();
    }
    if (u.pathname === '/initialize.json') {
      if (!loggedIn) { res.writeHead(302, { location: '/login' }); return res.end(); }
      return send({ apiRoot: '/api/v3', apiKey, release: 'main', version: kind === 'radarr' ? '5.14.0.9383' : '4.0.11.2680', instanceName: appName, urlBase: '' });
    }
    const m = u.pathname.match(/^(?:\/api\/v3)?\/MediaCover\/(\d+)\/poster(?:-\d+)?\.jpg$/);
    if (m) {
      const key = req.headers['x-api-key'] ?? u.searchParams.get('apikey');
      if (key !== apiKey) { res.writeHead(401); return res.end(); }
      const id = +m[1]!;
      const item = media.find((x) => x.id === id) ?? media.find((x) => 9000 + (x.tmdbId ?? x.tvdbId ?? 0) % 1000 === id);
      res.writeHead(200, { 'content-type': 'image/png' });
      return res.end(poster(item?.color ?? [90, 90, 90]));
    }
    if (!u.pathname.startsWith('/api/v3/')) return send({ message: 'Not Found' }, 404);
    const key = req.headers['x-api-key'] ?? u.searchParams.get('apikey');
    if (key !== apiKey) return send({ message: 'Unauthorized' }, 401);
    const path = u.pathname.slice('/api/v3'.length);
    const q = u.searchParams;

    if (path === '/system/status') return send({ appName, instanceName: appName, version: kind === 'radarr' ? '5.14.0.9383' : '4.0.11.2680' });
    if (path === '/queue') { const r = queueRecords(); return send({ page: 1, pageSize: 200, totalRecords: r.length, records: r }); }
    if (path === '/history') { const r = historyRecords(); return send({ page: 1, pageSize: +(q.get('pageSize') ?? 50), totalRecords: r.length, records: r.slice(0, +(q.get('pageSize') ?? 50)) }); }
    if (path === '/qualityprofile') return send([{ id: 1, name: 'HD-1080p' }, { id: 4, name: 'Ultra-HD' }]);
    if (path === '/rootfolder') return send([{ id: 1, path: kind === 'radarr' ? '/data/movies' : '/data/tv', freeSpace: 3.2e12 }]);
    if (path === '/calendar') {
      const start = Date.parse(q.get('start') ?? '') || now, end = Date.parse(q.get('end') ?? '') || now + 7 * day;
      if (kind === 'radarr') return send(media.filter((x) => x.inLibrary && x.digital && x.digital >= start && x.digital <= end).map(movieJson));
      return send(episodes.filter((e) => e.air >= start && e.air <= end).map((e) => ({ ...episodeJson(e), series: seriesJson(media.find((s) => s.id === e.seriesId)!) })));
    }
    if (path === '/movie' && req.method === 'GET') return send(media.filter((x) => x.inLibrary).map(movieJson));
    if (path === '/series' && req.method === 'GET') return send(media.filter((x) => x.inLibrary).map(seriesJson));
    if (path === '/wanted/missing') {
      if (kind === 'radarr') { const r = media.filter((x) => x.inLibrary && x.monitored && !x.hasFile && !x.digital).map(movieJson); return send({ page: 1, pageSize: 50, totalRecords: r.length, records: r }); }
      const r = episodes.filter((e) => !e.hasFile && e.air < now).map((e) => ({ ...episodeJson(e), series: seriesJson(media.find((s) => s.id === e.seriesId)!) }));
      return send({ page: 1, pageSize: 50, totalRecords: r.length, records: r });
    }
    if (path === '/movie/lookup' || path === '/series/lookup') {
      const term = (q.get('term') ?? '').toLowerCase();
      const hits = media.filter((x) => term.startsWith('imdb:') ? x.imdbId === term.slice(5) : term.startsWith('tmdb:') ? String(x.tmdbId) === term.slice(5) : norm(x.title).includes(norm(term)) || norm(term).includes(norm(x.title)));
      return send(hits.map((x) => ({ ...(kind === 'radarr' ? movieJson(x) : seriesJson(x)), id: x.inLibrary ? x.id : undefined })));
    }
    if ((path === '/movie' || path === '/series') && req.method === 'POST') {
      const b = JSON.parse(await body(req));
      const item = media.find((x) => (b.tmdbId && x.tmdbId === b.tmdbId) || (b.tvdbId && x.tvdbId === b.tvdbId));
      if (!item) return send([{ errorMessage: 'Not found' }], 400);
      if (item.inLibrary) return send([{ errorMessage: 'This movie has already been added' }], 400);
      item.inLibrary = true; item.monitored = true; item.id = Math.max(...media.map((x) => x.id)) + 1;
      if (kind === 'sonarr') episodes.push({ id: item.id * 100 + 1, seriesId: item.id, season: 1, episode: 1, title: 'Episode 1', air: now - 10 * day, hasFile: false });
      if (b.addOptions?.searchForMovie || b.addOptions?.searchForMissingEpisodes) grab(item, episodes.find((e) => e.seriesId === item.id));
      return send(kind === 'radarr' ? movieJson(item) : seriesJson(item), 201);
    }
    if (path === '/release/push' && req.method === 'POST') {
      const b = JSON.parse(await body(req));
      const { m: hit, e } = matchName(String(b.title ?? ''));
      if (!hit) return send([{ title: b.title, approved: false, rejections: [kind === 'radarr' ? 'Unknown Movie' : 'Unknown Series'] }]);
      sims[0]!.add(String(b.title), kind === 'radarr' ? 'movies' : 'tv');
      return send([{ title: b.title, approved: true, rejections: [], ...(kind === 'radarr' ? { movieId: hit.id } : { seriesId: hit.id, episodeIds: e ? [e.id] : [] }) }]);
    }
    if (path === '/command' && req.method === 'POST') {
      const b = JSON.parse(await body(req));
      const ids: number[] = b.movieIds ?? b.episodeIds ?? [];
      // Sintel, Big Buck Bunny and series searches find something; the others don't (to show both answers).
      const found = b.name !== 'MoviesSearch' || ids.some((id) => media.find((y) => y.id === id)?.match);
      const c = { id: ++nextId, name: String(b.name), ids, at: Date.now(), found };
      commands.push(c);
      if ((b.name === 'SeriesSearch' || b.name === 'SeasonSearch') && b.seriesId) {
        const e = episodes.find((y) => y.seriesId === b.seriesId && !y.hasFile && y.air < now && (b.seasonNumber == null || y.season === b.seasonNumber));
        const s = media.find((y) => y.id === b.seriesId);
        if (e && s) setTimeout(() => grab(s, e), 4000);
      }
      if (b.name === 'MoviesSearch') for (const id of ids) { const x = media.find((y) => y.id === id); if (x && !x.hasFile && x.match) setTimeout(() => grab(x), 4000); }
      if (b.name === 'EpisodeSearch') for (const id of ids) { const e = episodes.find((y) => y.id === id); const s = e && media.find((y) => y.id === e.seriesId); if (e && s) grab(s, e); }
      if (b.name === 'MissingMoviesSearch') for (const x of media.filter((y) => y.inLibrary && y.monitored && !y.hasFile && !y.digital)) grab(x);
      if (b.name === 'MissingEpisodeSearch') for (const e of episodes.filter((y) => !y.hasFile && y.air < now)) grab(media.find((s) => s.id === e.seriesId)!, e);
      return send({ id: c.id, name: c.name, status: 'queued' }, 201);
    }
    const cm = path.match(/^\/command\/(\d+)$/);
    if (cm) {
      const c = commands.find((x) => x.id === +cm[1]!);
      if (!c) return send({ message: 'Not Found' }, 404);
      const done = Date.now() - c.at > 5000;
      return send({ id: c.id, name: c.name, status: done ? 'completed' : 'started', result: done ? 'successful' : 'unknown', message: done ? (c.found ? 'Completed' : '0 reports downloaded.') : 'Searching indexers' });
    }
    const item = path.match(/^\/(movie|series)\/(\d+)$/);
    if (item) {
      const m = media.find((x) => x.inLibrary && x.id === +item[2]!);
      if (!m) return send({ message: 'Not Found' }, 404);
      if (req.method === 'DELETE') {
        // Out of the library (back to a lookup result), as Radarr/Sonarr delete it.
        m.inLibrary = false;
        if (q.get('deleteFiles') === 'true') { m.hasFile = false; for (const e of episodes) if (e.seriesId === m.id) e.hasFile = false; }
        return send({});
      }
      if (req.method === 'PUT') {
        const b = JSON.parse(await body(req));
        if (typeof b.monitored === 'boolean') m.monitored = b.monitored;
        if (b.qualityProfileId) m.profile = +b.qualityProfileId;
        if (Array.isArray(b.seasons)) m.seasonsOff = b.seasons.filter((x: { monitored: boolean }) => !x.monitored).map((x: { seasonNumber: number }) => x.seasonNumber);
      }
      return send(kind === 'radarr' ? movieJson(m) : seriesJson(m), req.method === 'PUT' ? 202 : 200);
    }
    // Sonarr: a series' episodes and its files on disk (one file per episode here).
    if (path === '/episode' && req.method === 'GET') {
      const id = +(q.get('seriesId') ?? 0);
      return send(episodes.filter((e) => e.seriesId === id).map((e) => ({ id: e.id, seriesId: id, seasonNumber: e.season, episodeNumber: e.episode, title: e.title, hasFile: e.hasFile, episodeFileId: e.hasFile ? 1000 + e.id : 0 })));
    }
    if (path === '/episodefile' && req.method === 'GET') {
      const id = +(q.get('seriesId') ?? 0);
      return send(episodes.filter((e) => e.seriesId === id && e.hasFile).map((e) => ({ id: 1000 + e.id, seriesId: id, seasonNumber: e.season, relativePath: `Season ${e.season}/${e.title}.mkv`, size: 1.2e9, quality: { quality: { name: 'WEBDL-1080p' } } })));
    }
    const ef = path.match(/^\/episodefile\/(\d+)$/);
    if (ef && req.method === 'DELETE') {
      const e = episodes.find((x) => 1000 + x.id === +ef[1]!);
      if (!e) return send({ message: 'Not Found' }, 404);
      e.hasFile = false;
      return send({});
    }
    if (path === '/queue/details') {
      const id = +(q.get('movieId') ?? q.get('seriesId') ?? 0);
      return send((queueRecords() as { movieId?: number; seriesId?: number }[]).filter((r) => (r.movieId ?? r.seriesId) === id));
    }
    if (path === '/release' && req.method === 'GET') {
      const id = +(q.get('movieId') ?? q.get('seriesId') ?? 0);
      const m = media.find((x) => x.inLibrary && x.id === id);
      if (!m) return send([]);
      await new Promise((r) => setTimeout(r, 1500));
      const base = kind === 'radarr' ? `${m.title.replace(/[^A-Za-z0-9]+/g, '.')}.${m.year}` : `${m.title.replace(/[^A-Za-z0-9]+/g, '.')}.S${String(+(q.get('seasonNumber') ?? 1)).padStart(2, '0')}`;
      const rel = (n: number, suffix: string, quality: string, size: number, age: number, rejections: string[]) =>
        ({ guid: `mock-${kind}-${id}-${n}`, indexerId: 1, indexer: 'Mock Indexer', title: `${base}.${suffix}`, size, age, approved: rejections.length === 0, rejections, protocol: 'usenet', quality: { quality: { name: quality } } });
      return send([
        rel(1, '1080p.WEB-DL.H264', 'WEBDL-1080p', 2.2e9, 3, []),
        rel(2, '1080p.BluRay.x264', 'Bluray-1080p', 6.8e9, 40, []),
        rel(3, '2160p.WEB-DL.HDR', 'WEBDL-2160p', 14.1e9, 2, ['2160p is not wanted in profile']),
        rel(4, '720p.HDTV', 'HDTV-720p', 0.9e9, 900, ['720p is not wanted in profile', 'Release is older than the maximum age']),
      ]);
    }
    if (path === '/release' && req.method === 'POST') {
      const b = JSON.parse(await body(req));
      const g = String(b.guid ?? '').match(/^mock-\w+-(\d+)-(\d+)$/);
      const m = g && media.find((x) => x.id === +g[1]!);
      if (!m) return send({ message: 'Release not found' }, 404);
      const e = kind === 'sonarr' ? episodes.find((y) => y.seriesId === m.id && !y.hasFile && y.air < now) : undefined;
      if (kind === 'sonarr' && !e) return send({ message: 'Nothing missing' }, 400);
      grab(m, e);
      return send({ guid: b.guid, approved: true });
    }
    const dq = path.match(/^\/queue\/(\d+)$/);
    if (dq && req.method === 'DELETE') {
      const rec = queueRecords()[+dq[1]! - 1] as { downloadId: string } | undefined;
      if (!rec) return send({ message: 'Not Found' }, 404);
      if (q.get('blocklist') === 'true') blocked.add(rec.downloadId);
      return send({});
    }
    return send({ message: 'Not Found' }, 404);
  });
  server.listen(port, '127.0.0.1');
  return server;
}
