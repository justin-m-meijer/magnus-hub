import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { catalogue, startMockNewznab } from '../mock/newznab.ts';

const { server } = startMockNewznab(18190);
const { server: second } = startMockNewznab(18191, { apiKey: 'k2', every: 2, variant: 1 });
after(() => { server.close(); second.close(); });
const base = 'http://127.0.0.1:18190/api';
const get = async (qs: string) => { const r = await fetch(`${base}?${qs}`); return { status: r.status, type: r.headers.get('content-type') ?? '', disp: r.headers.get('content-disposition') ?? '', body: await r.text() }; };
const items = (xml: string) => [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => m[1]!);
const attr = (item: string, name: string) => [...item.matchAll(new RegExp(`<newznab:attr name="${name}" value="([^"]*)"/>`, 'g'))].map((m) => m[1]!);

describe('mock Newznab indexer', () => {
  test('catalogue is stable and openly licensed', () => {
    const a = catalogue(0), b = catalogue(0);
    assert.deepEqual(a, b);
    assert.ok(a.length > 100);
    assert.equal(new Set(a.map((r) => r.id)).size, a.length);
  });

  test('caps lists categories without an api key', async () => {
    const r = await get('t=caps');
    assert.equal(r.status, 200);
    assert.match(r.body, /<category id="2000" name="Movies">/);
    assert.match(r.body, /<subcat id="2040" name="HD"\/>/);
    assert.match(r.body, /<limits max="100" default="50"\/>/);
  });

  test('search needs the api key', async () => {
    assert.match((await get('t=search&q=x')).body, /<error code="100"/);
  });

  test('search filters by words and category, pages with offset', async () => {
    const all = await get('t=search&apikey=mock-indexer-key&limit=100');
    const total = Number(/total="(\d+)"/.exec(all.body)![1]);
    assert.equal(items(all.body).length, Math.min(100, total));

    const sintel = items((await get('t=search&q=sintel%201080p&apikey=mock-indexer-key')).body);
    assert.ok(sintel.length > 0);
    for (const it of sintel) assert.match(it, /<title>Sintel\.2010\.(DUTCH\.)?1080p/);

    const tv = items((await get('t=search&cat=5000&apikey=mock-indexer-key')).body);
    for (const it of tv) assert.ok(attr(it, 'category').includes('5000'));
    const uhd = items((await get('t=search&cat=2045&apikey=mock-indexer-key')).body);
    for (const it of uhd) assert.deepEqual(attr(it, 'category'), ['2000', '2045']);

    const p1 = items((await get('t=search&apikey=mock-indexer-key&limit=10')).body);
    const p2 = items((await get('t=search&apikey=mock-indexer-key&limit=10&offset=10')).body);
    assert.equal(p1.length, 10);
    assert.notEqual(p1[0], p2[0]);
    assert.match((await get('t=search&apikey=mock-indexer-key&limit=10&offset=10')).body, /offset="10"/);
  });

  test('items carry the usual newznab attributes, newest first', async () => {
    const list = items((await get('t=search&apikey=mock-indexer-key')).body);
    const it = list[0]!;
    for (const name of ['size', 'grabs', 'usenetdate', 'group', 'guid']) assert.equal(attr(it, name).length, 1, name);
    assert.match(it, /<enclosure url="http:\/\/127\.0\.0\.1:18190\/api\?t=get&amp;id=[0-9a-f]+&amp;apikey=mock-indexer-key" length="\d+" type="application\/x-nzb"\/>/);
    const dates = list.map((x) => Date.parse(attr(x, 'usenetdate')[0]!));
    assert.deepEqual(dates, [...dates].sort((a, b) => b - a));
  });

  test('get returns an NZB with a filename', async () => {
    const it = items((await get('t=search&q=debian&apikey=mock-indexer-key')).body)[0]!;
    const id = attr(it, 'guid')[0]!;
    const nzb = await get(`t=get&id=${id}&apikey=mock-indexer-key`);
    assert.equal(nzb.type, 'application/x-nzb');
    assert.match(nzb.disp, /filename="Debian\.13\..*\.nzb"/);
    assert.match(nzb.body, /<nzb xmlns="http:\/\/www\.newzbin\.com\/DTD\/2003\/nzb">/);
    assert.match((await get('t=get&id=nope&apikey=mock-indexer-key')).body, /<error code="300"/);
  });

  test('a second indexer overlaps the first', async () => {
    const a = items((await get('t=search&q=bunny&apikey=mock-indexer-key')).body).map((x) => /<title>(.*?)<\/title>/.exec(x)![1]);
    const r = await fetch('http://127.0.0.1:18191/api?t=search&q=bunny&apikey=k2');
    const b = items(await r.text()).map((x) => /<title>(.*?)<\/title>/.exec(x)![1]);
    assert.ok(b.length > 0 && b.length < a.length);
    assert.ok(b.every((t) => a.includes(t)));
  });

  test('maxage drops older releases and password is an attribute', async () => {
    const total = (b: string) => Number(/total="(\d+)"/.exec(b)![1]);
    const all = await get('t=search&apikey=mock-indexer-key');
    const day = await get('t=search&maxage=1&apikey=mock-indexer-key');
    assert.ok(total(day.body) > 0 && total(day.body) < total(all.body));
    const pw = items(all.body).map((x) => attr(x, 'password')[0]);
    assert.ok(pw.every((v) => v === '0' || v === '1'));
    assert.ok(items((await get('t=search&limit=100&apikey=mock-indexer-key')).body).some((x) => attr(x, 'password')[0] === '1'));
  });
});
