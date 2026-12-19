// Minimal fake Newznab indexer (the API that NZBGeek, NZBFinder, Prowlarr and NZBHydra2 expose).
// Supports t=caps, t=search (also movie/tvsearch), and t=get. Not a full implementation.
import { createServer, type Server } from 'node:http';
import { deflateSync } from 'node:zlib';

export interface MockRelease {
  id: string;
  title: string;
  /** Newznab category ids: parent first, then the sub-category. */
  cats: [number, number];
  size: number;
  grabs: number;
  /** ms since epoch */
  posted: number;
  group: string;
  poster: string;
  /** newznab:attr password: 0 none, 1 passworded. */
  password: number;
}

export const CATEGORIES: { id: number; name: string; subs: { id: number; name: string }[] }[] = [
  { id: 2000, name: 'Movies', subs: [{ id: 2030, name: 'SD' }, { id: 2040, name: 'HD' }, { id: 2045, name: 'UHD' }] },
  { id: 3000, name: 'Audio', subs: [{ id: 3010, name: 'MP3' }, { id: 3040, name: 'Lossless' }] },
  { id: 4000, name: 'PC', subs: [{ id: 4020, name: 'ISO' }, { id: 4050, name: 'Games' }] },
  { id: 5000, name: 'TV', subs: [{ id: 5030, name: 'SD' }, { id: 5040, name: 'HD' }, { id: 5045, name: 'UHD' }] },
  { id: 7000, name: 'Books', subs: [{ id: 7020, name: 'Ebook' }, { id: 7030, name: 'Comics' }] },
];

const GB = 1024 ** 3, MB = 1024 ** 2;

// Openly licensed or freely distributable things, so the mock never lists real piracy.
const SEEDS: { title: string; cat: number; size: number; group: string }[] = [
  { title: 'Big.Buck.Bunny.2008.{q}.BluRay.x264-OPEN', cat: 2040, size: 3.4 * GB, group: 'alt.binaries.movies' },
  { title: 'Sintel.2010.{q}.BluRay.x264-BLENDER', cat: 2040, size: 3.7 * GB, group: 'alt.binaries.movies' },
  { title: 'Sintel.2010.DUTCH.{q}.BluRay.x264-NLGRP', cat: 2040, size: 3.5 * GB, group: 'alt.binaries.movies' },
  { title: 'Big.Buck.Bunny.2008.2160p.UHD.BluRay.REMUX.HDR.HEVC.MULTI-OPEN', cat: 2045, size: 38 * GB, group: 'alt.binaries.movies' },
  { title: 'Tears.of.Steel.2012.2160p.WEB-DL.DV.HDR10.x265.NLSubs-MANGO', cat: 2045, size: 9.8 * GB, group: 'alt.binaries.hdtv' },
  { title: 'Tears.of.Steel.2012.{q}.WEB-DL.x265-MANGO', cat: 2045, size: 2.4 * GB, group: 'alt.binaries.hdtv' },
  { title: 'Elephants.Dream.2006.{q}.BluRay.x264-ORANGE', cat: 2040, size: 1.9 * GB, group: 'alt.binaries.movies' },
  { title: 'Cosmos.Laundromat.2015.{q}.WEB-DL-GOOSEBERRY', cat: 2040, size: 1.2 * GB, group: 'alt.binaries.hdtv' },
  { title: 'Spring.2019.{q}.WEB-DL.x265-BLENDER', cat: 2045, size: 0.9 * GB, group: 'alt.binaries.hdtv' },
  { title: 'Agent.327.Operation.Barbershop.2017.{q}.WEB-DL', cat: 2030, size: 0.4 * GB, group: 'alt.binaries.movies' },
  { title: 'Charge.2022.{q}.WEB-DL.x264-BLENDER', cat: 2040, size: 1.1 * GB, group: 'alt.binaries.movies' },
  { title: 'Open.Source.Stories.S01E0{e}.{q}.WEB-DL.x264-COMMONS', cat: 5040, size: 1.3 * GB, group: 'alt.binaries.tv' },
  { title: 'Public.Domain.Theatre.S02E0{e}.{q}.HDTV.x264-ARCHIVE', cat: 5030, size: 0.6 * GB, group: 'alt.binaries.tv' },
  { title: 'Nature.Footage.Collection.S01E0{e}.2160p.WEB.x265-NASA', cat: 5045, size: 4.1 * GB, group: 'alt.binaries.hdtv' },
  { title: 'Debian.13.{v}.amd64.DVD-ISO', cat: 4020, size: 3.8 * GB, group: 'alt.binaries.linux' },
  { title: 'Ubuntu.24.04.{v}.Desktop.amd64.ISO', cat: 4020, size: 5.9 * GB, group: 'alt.binaries.linux' },
  { title: 'Fedora.Workstation.41.{v}.x86_64.ISO', cat: 4020, size: 2.2 * GB, group: 'alt.binaries.linux' },
  { title: 'LibreOffice.24.{v}.Win.x64.MSI', cat: 4020, size: 0.35 * GB, group: 'alt.binaries.cd.image' },
  { title: 'SuperTuxKart.1.{v}.Linux.x64-FOSS', cat: 4050, size: 0.7 * GB, group: 'alt.binaries.games' },
  { title: '0.A.D.Alpha.2{v}.Win64-WILDFIRE', cat: 4050, size: 1.6 * GB, group: 'alt.binaries.games' },
  { title: 'Musopen.Chopin.Nocturnes.Vol.{e}.FLAC', cat: 3040, size: 0.45 * GB, group: 'alt.binaries.sounds.flac' },
  { title: 'Creative.Commons.Jazz.Sampler.Vol.{e}.MP3.320', cat: 3010, size: 0.14 * GB, group: 'alt.binaries.sounds.mp3' },
  { title: 'Project.Gutenberg.Classics.Pack.{e}.EPUB', cat: 7020, size: 0.08 * GB, group: 'alt.binaries.ebook' },
  { title: 'Pepper.and.Carrot.Episodes.{e}.CBZ', cat: 7030, size: 0.25 * GB, group: 'alt.binaries.comics' },
];
const QUALITY = ['1080p', '2160p', '720p'];
const VERSION = ['1', '2', '3', '4'];

/** A stable catalogue: same input, same releases. `posted` is relative to `now`. */
export function catalogue(now = Date.now(), variant = 0): MockRelease[] {
  const out: MockRelease[] = [];
  let n = 0;
  for (let round = 0; round < 6; round++) {
    for (const [i, s] of SEEDS.entries()) {
      const q = s.cat === 2045 || s.cat === 5045 ? '2160p' : s.cat === 2030 ? '480p' : QUALITY[(i + round) % 3]!;
      const title = s.title.replace('{q}', q).replace('{e}', String(round + 1)).replace('{v}', VERSION[round % 4]! + (round > 3 ? '.1' : ''));
      const parent = Math.floor(s.cat / 1000) * 1000;
      n++;
      out.push({
        id: `${(n * 2654435761 >>> 0).toString(16)}${round}`,
        title,
        cats: [parent, s.cat],
        size: Math.round(s.size * (1 + ((i * 7 + round * 3) % 11) / 40) / 1000) * 1000,
        grabs: ((i + 1) * 37 + round * 113 + variant * 9) % 900,
        posted: now - (n * 47 + round * 600) * 60_000,
        group: s.group,
        poster: 'mock@nzb.magnus',
        password: (i * 5 + round) % 13 === 0 ? 1 : 0,
      });
    }
  }
  return out;
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const catName = (id: number) => {
  for (const c of CATEGORIES) {
    if (c.id === id) return c.name;
    const s = c.subs.find((x) => x.id === id);
    if (s) return `${c.name} > ${s.name}`;
  }
  return 'Other';
};

export interface MockIndexerOptions {
  apiKey?: string;
  title?: string;
  /** Keep every n-th release only, so two indexers overlap but differ. */
  every?: number;
  variant?: number;
  /** Answer searches this much later, like a slow indexer. */
  delayMs?: number;
}

export function startMockNewznab(port: number, opts: MockIndexerOptions = {}): { server: Server; releases: MockRelease[] } {
  const apiKey = opts.apiKey ?? 'mock-indexer-key';
  const title = opts.title ?? 'Mock Indexer';
  const releases = catalogue(Date.now(), opts.variant ?? 0).filter((_, i) => i % (opts.every ?? 1) === 0);
  const server = createServer(async (req, res) => {
    const u = new URL(req.url!, `http://${req.headers.host ?? `127.0.0.1:${port}`}`);
    if (opts.delayMs && u.searchParams.get('t') !== 'caps') await new Promise((r) => setTimeout(r, opts.delayMs));
    const q = Object.fromEntries(u.searchParams);
    const xml = (body: string, code = 200) => { res.writeHead(code, { 'content-type': 'application/xml; charset=utf-8' }); res.end(`<?xml version="1.0" encoding="UTF-8"?>\n${body}`); };
    const error = (code: number, description: string) => xml(`<error code="${code}" description="${esc(description)}"/>`);
    // Like nZEDb indexers' coverurl: a cover per film on the indexer itself (here a plain coloured poster).
    if (u.pathname.startsWith('/covers/')) {
      res.writeHead(200, { 'content-type': 'image/png' });
      return res.end(coverPNG(u.pathname));
    }
    if (u.pathname !== '/api') { res.writeHead(404); return res.end(); }
    if (q.t === 'caps') {
      return xml(`<caps>
  <server version="1.0" title="${esc(title)}" strapline="Openly licensed test data" url="${u.origin}/"/>
  <limits max="100" default="50"/>
  <searching>
    <search available="yes" supportedParams="q"/>
    <tv-search available="yes" supportedParams="q,season,ep"/>
    <movie-search available="yes" supportedParams="q"/>
  </searching>
  <categories>
${CATEGORIES.map((c) => `    <category id="${c.id}" name="${esc(c.name)}">\n${c.subs.map((s) => `      <subcat id="${s.id}" name="${esc(s.name)}"/>`).join('\n')}\n    </category>`).join('\n')}
  </categories>
</caps>`);
    }
    if (q.apikey !== apiKey) return error(100, 'Incorrect user credentials');
    if (q.t === 'get') {
      const r = releases.find((x) => x.id === q.id);
      if (!r) return error(300, 'No such item');
      res.writeHead(200, { 'content-type': 'application/x-nzb', 'content-disposition': `attachment; filename="${r.title}.nzb"` });
      return res.end(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE nzb PUBLIC "-//newzBin//DTD NZB 1.1//EN" "http://www.newzbin.com/DTD/nzb/nzb-1.1.dtd">
<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">
  <head><meta type="name">${esc(r.title)}</meta></head>
  <file poster="${esc(r.poster)}" date="${Math.floor(r.posted / 1000)}" subject="${esc(r.title)} [1/1] - &quot;${esc(r.title)}.bin&quot; yEnc (1/1)">
    <groups><group>${esc(r.group)}</group></groups>
    <segments>${Array.from({ length: 60 }, (_, n) => `<segment bytes="${Math.round(r.size / 60)}" number="${n + 1}">${r.id}.${n + 1}@nzb.mock</segment>`).join('')}</segments>
  </file>
</nzb>`);
    }
    if (q.t === 'search' || q.t === 'tvsearch' || q.t === 'movie') {
      const words = (q.q ?? '').toLowerCase().split(/[\s.]+/).filter(Boolean);
      const cats = (q.cat ?? '').split(',').map(Number).filter(Boolean);
      const hits = releases
        .filter((r) => words.every((w) => r.title.toLowerCase().includes(w)))
        .filter((r) => !cats.length || cats.some((c) => r.cats.includes(c)))
        .filter((r) => !(Number(q.maxage) > 0) || Date.now() - r.posted <= Number(q.maxage) * 86_400_000)
        .sort((a, b) => b.posted - a.posted);
      const offset = Math.max(0, Number(q.offset) || 0);
      const limit = Math.min(100, Math.max(1, Number(q.limit) || 50));
      const page = hits.slice(offset, offset + limit);
      const items = page.map((r) => {
        const date = new Date(r.posted).toUTCString().replace('GMT', '+0000');
        const link = `${u.origin}/api?t=get&id=${r.id}&apikey=${apiKey}`;
        return `    <item>
      <title>${esc(r.title)}</title>
      <guid isPermaLink="true">${u.origin}/details/${r.id}</guid>
      <link>${esc(link)}</link>
      <comments>${u.origin}/details/${r.id}#comments</comments>
      <pubDate>${date}</pubDate>
      <category>${esc(catName(r.cats[1]))}</category>
      <description>${esc(r.title)}</description>
      <enclosure url="${esc(link)}" length="${r.size}" type="application/x-nzb"/>
      <newznab:attr name="category" value="${r.cats[0]}"/>
      <newznab:attr name="category" value="${r.cats[1]}"/>
      <newznab:attr name="size" value="${r.size}"/>
      <newznab:attr name="files" value="1"/>
      <newznab:attr name="grabs" value="${r.grabs}"/>
      <newznab:attr name="usenetdate" value="${date}"/>
      <newznab:attr name="group" value="${esc(r.group)}"/>
      <newznab:attr name="poster" value="${esc(r.poster)}"/>
      <newznab:attr name="guid" value="${r.id}"/>
      <newznab:attr name="password" value="${r.password}"/>${r.cats[0] === 2000 ? `
      <newznab:attr name="coverurl" value="${u.origin}/covers/${encodeURIComponent(r.title.split(/\.(?:19|20)\d\d\./)[0] ?? r.title)}.png"/>` : ''}
    </item>`;
      });
      return xml(`<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/">
  <channel>
    <title>${esc(title)}</title>
    <description>${esc(title)} API results</description>
    <newznab:response offset="${offset}" total="${hits.length}"/>
${items.join('\n')}
  </channel>
</rss>`);
    }
    return error(202, `No such function (${q.t ?? ''})`);
  });
  server.listen(port, '127.0.0.1');
  return { server, releases };
}

export { MB };

/** A 200x300 PNG in one colour taken from the path, so each film gets its own cover. */
function coverPNG(path: string): Buffer {
  let h = 0;
  for (const c of path) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const [r, g, b] = [60 + (h & 0x7f), 60 + ((h >> 7) & 0x7f), 60 + ((h >> 14) & 0x7f)];
  const W = 200, H = 300, row = Buffer.alloc(1 + W * 3);
  for (let x = 0; x < W; x++) row.set([r, g, b], 1 + x * 3);
  const raw = Buffer.concat(Array.from({ length: H }, () => row));
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf: Buffer) => { let c = 0xffffffff; for (const x of buf) c = crcTable[(c ^ x) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Buffer) => {
    const t = Buffer.concat([Buffer.from(type), data]), len = Buffer.alloc(4), sum = Buffer.alloc(4);
    len.writeUInt32BE(data.length); sum.writeUInt32BE(crc(t));
    return Buffer.concat([len, t, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
