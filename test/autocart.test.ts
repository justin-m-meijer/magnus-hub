import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { Snapshot } from '../shared/types.ts';

process.env.MAGNUS_DATA = mkdtempSync(join(tmpdir(), 'magnus-ac-'));
const { load } = await import('../server/config.ts');
const { AutoCart, AUTOCART_EVERY_MS, matches, pick, redact, searchFull, traits, workKey } = await import('../server/autocart.ts');
const { MemorySink } = await import('../server/push.ts');
const { startMockNewznab } = await import('../mock/newznab.ts');

const token = 'cd'.repeat(32);
const HOUR = 3_600_000;
let clock = Date.UTC(2026, 11, 24, 12);
let snap: Snapshot = { ts: 0, servers: [], queue: [], history: [], categories: {} };

/** A fake indexer: items posted `ago` hours before the clock. */
type Item = { title: string; guid: string; ago: number; size?: number; grabs?: number; password?: string };
let items: Item[] = [];
const urls: string[] = [];
let status = 200;
const fetcher = (async (u: URL) => {
  urls.push(String(u));
  const xml = `<rss xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel>${items.map((i) => `<item><title>${i.title}</title><guid>https://idx.test/details/${i.guid}</guid><link>https://idx.test/getnzb/${i.guid}.nzb&amp;i=1&amp;r=SECRET</link><pubDate>${new Date(clock - i.ago * HOUR).toUTCString()}</pubDate><newznab:attr name="guid" value="${i.guid}"/><newznab:attr name="size" value="${i.size ?? 2e9}"/><newznab:attr name="grabs" value="${i.grabs ?? 1}"/><newznab:attr name="password" value="${i.password ?? '0'}"/><newznab:attr name="category" value="2040"/></item>`).join('')}</channel></rss>`;
  return new Response(xml, { status });
}) as unknown as typeof fetch;

async function setup(filter = {}, extra = {}) {
  const cfg = await load();
  cfg.autocart = {};
  const sink = new MemorySink();
  const ac = new AutoCart(cfg, sink, () => snap, () => clock);
  ac.sync('phone-1', {
    token, cart: [], ...extra,
    searches: [{ id: 's1', name: 'Sintel', query: 'sintel', categories: [2000], indexers: [{ id: 'ix', name: 'Idx', url: 'https://idx.test', apiKey: 'SECRET' }], filter }],
  });
  ac.stop();
  return { cfg, sink, ac };
}

test('new releases wait in the pending list, one per film, the best; the push names them', async () => {
  items = [
    { title: 'Sintel.2010.720p.BluRay.x264-GRP', guid: 'a', ago: 2, grabs: 50 },
    { title: 'Sintel.2010.1080p.BluRay.x264-GRP', guid: 'b', ago: 3, grabs: 5 },
    { title: 'Sintel.2010.2160p.WEB-DL.x265-GRP', guid: 'c', ago: 1 },
    { title: 'Spring.2019.1080p.WEB-DL.x264-GRP', guid: 'd', ago: 1 },
    { title: 'Old.Film.2001.1080p.BluRay.x264-GRP', guid: 'e', ago: 30 },
    { title: 'Locked.2020.1080p.WEB-DL.x264-GRP', guid: 'f', ago: 1, password: '1' },
  ];
  const { ac, sink } = await setup();
  await ac.run(fetcher);
  const p = ac.pending('phone-1');
  assert.deepEqual(p.map((r) => r.guid).sort(), ['b', 'd'], 'the 1080p Sintel, Spring; not too old, not passworded');
  assert.equal(p[0]!.key.startsWith('ix:'), true);
  assert.match(urls.at(-1)!, /t=search&apikey=SECRET&q=sintel&cat=2000&maxage=2&limit=50&extended=1/);
  assert.equal(sink.alerts.length, 1);
  assert.equal(sink.alerts[0]!.payload.aps.alert['title-loc-key'], 'Added to Your Cart');
  assert.equal(sink.alerts[0]!.payload.aps.alert.body.split('\n').length, 2);
  assert.equal(sink.alerts[0]!.payload.open, 'cart');

  // Taken by the app: never again, not even another release of the same film.
  ac.ack('phone-1', p.map((r) => r.key));
  assert.equal(ac.pending('phone-1').length, 0);
  clock += AUTOCART_EVERY_MS;
  items.push({ title: 'Sintel.2010.1080p.WEB-DL.x265-OTHER', guid: 'g', ago: 0.5 });
  await ac.run(fetcher);
  assert.equal(ac.pending('phone-1').length, 0);
  assert.equal(sink.alerts.length, 1);
});

test('at most 5 per search per day, and nothing once the cart is full', async () => {
  items = Array.from({ length: 9 }, (_, n) => ({ title: `Show.S01E0${n + 1}.1080p.WEB-DL.x264-GRP`, guid: `e${n}`, ago: 1 }));
  const { ac } = await setup();
  await ac.run(fetcher);
  assert.equal(ac.pending('phone-1').length, 5);
  clock += AUTOCART_EVERY_MS;
  await ac.run(fetcher);
  assert.equal(ac.pending('phone-1').length, 5, 'the day is used up');

  const full = await setup({}, { cart: Array.from({ length: 40 }, (_, n) => ({ key: `x:${n}`, title: `T${n}` })) });
  await full.ac.run(fetcher);
  assert.equal(full.ac.pending('phone-1').length, 0);
});

test('the saved search’s filters, the queue and history, and the cart are respected', async () => {
  items = [
    { title: 'Sintel.2010.1080p.BluRay.x264-GRP', guid: 'a', ago: 1 },
    { title: 'Spring.2019.2160p.WEB-DL.HDR.x265-GRP', guid: 'b', ago: 1 },
    { title: 'Charge.2022.2160p.WEB-DL.x265-GRP', guid: 'c', ago: 1 },
    { title: 'Cosmos.Laundromat.2015.2160p.WEB-DL.HDR.x265-GRP', guid: 'd', ago: 1 },
  ];
  snap = { ...snap, history: [{ name: 'Spring.2019.2160p.WEB-DL.HDR.x265-GRP' } as Snapshot['history'][number]] };
  const { ac } = await setup({ resolutions: ['uhd'], hdrOnly: true }, { cart: [{ key: 'other:1', title: 'Cosmos.Laundromat.2015.2160p.WEB-DL.HDR.x265-GRP' }] });
  await ac.run(fetcher);
  assert.deepEqual(ac.pending('phone-1').map((r) => r.guid), [], 'Sintel is 1080p, Spring was downloaded, Charge is not HDR, Cosmos is in the cart');
  snap = { ...snap, history: [] };
});

test('an indexer that fails waits longer each time; a limit waits for the next day', async () => {
  items = [{ title: 'Sintel.2010.1080p.BluRay.x264-GRP', guid: 'a', ago: 1 }];
  const { ac } = await setup();
  status = 500;
  const before = urls.length;
  await ac.run(fetcher);
  clock += AUTOCART_EVERY_MS;
  await ac.run(fetcher);
  assert.equal(urls.length - before, 1, 'not asked again during the backoff');
  status = 200;
  clock += 2 * AUTOCART_EVERY_MS;
  await ac.run(fetcher);
  assert.equal(ac.pending('phone-1').length, 1);
});

test('without a device token there is no push (lifetime: the relay is for subscribers)', async () => {
  items = [{ title: 'Sintel.2010.1080p.BluRay.x264-GRP', guid: 'z', ago: 1 }];
  const cfg = await load();
  cfg.autocart = {};
  const sink = new MemorySink();
  const ac = new AutoCart(cfg, sink, () => snap, () => clock);
  ac.sync('phone-2', { searches: [{ id: 's', name: 'S', query: 's', indexers: [{ id: 'ix', name: 'I', url: 'https://idx.test', apiKey: 'k' }] }] });
  ac.stop();
  await ac.run(fetcher);
  assert.equal(ac.pending('phone-2').length, 1);
  assert.equal(sink.alerts.length, 0);
  assert.throws(() => ac.sync('phone-2', { token: 'nothex', searches: [] }));
  ac.sync('phone-2', { searches: [] });
  assert.equal(cfg.autocart['phone-2'], undefined, 'no searches left: the phone is forgotten');
});

test('rules match the app: traits, work keys, filters, redaction', () => {
  assert.deepEqual({ ...traits('Movie.2010.2160p.UHD.BluRay.REMUX.HDR.HEVC.DUTCH-GRP'), languages: [...traits('Movie.2010.2160p.UHD.BluRay.REMUX.HDR.HEVC.DUTCH-GRP').languages] },
    { resolution: 'uhd', source: 'remux', codec: 'hevc', hdr: true, languages: ['dutch'] });
  assert.equal(workKey('Pioneer.One.S01E04.1080p.WEB-DL'), 'pioneerone|1|4');
  assert.equal(workKey('Sintel.2010.1080p.BluRay'), 'sintel2010');
  const r = { key: 'k', indexerId: 'i', indexerName: 'I', guid: 'g', title: 'Sintel.2010.1080p.BluRay.x264', size: 2e9, categories: [], nzbURL: 'u', posted: clock };
  assert.equal(matches(r, { include: 'sintel 1080p', exclude: 'cam' }, clock), true);
  assert.equal(matches(r, { maxSize: 1e9 }, clock), false);
  assert.equal(pick([r], {}, clock - HOUR, clock, 0, () => false).length, 0);
  assert.equal(redact('https://idx.test/api?t=search&apikey=SECRET&q=x'), 'https://idx.test/api?t=search&apikey=…&q=x');
});

test('the mock indexer works end to end', async () => {
  const { server } = startMockNewznab(18195);
  after(() => server.close());
  const { items: found } = await searchFull(
    { id: 'm', name: 'Mock', url: 'http://127.0.0.1:18195', apiKey: 'mock-indexer-key' },
    { id: 's', name: 'Sintel', query: 'sintel', categories: [], indexers: [], filter: { maxAgeDays: 3650 }, since: 0, lastCheck: 0 },
  );
  assert.ok(found.length > 0);
  for (const f of found) { assert.match(f.title, /Sintel/i); assert.ok(f.size > 0); assert.ok(f.posted); }
});
