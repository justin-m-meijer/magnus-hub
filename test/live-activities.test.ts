import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Snapshot } from '../shared/types.ts';

process.env.MAGNUS_DATA = mkdtempSync(join(tmpdir(), 'magnus-'));
process.env.MAGNUS_LA_INTERVAL_S = '0';
const { load } = await import('../server/config.ts');
const { Hub } = await import('../server/hub.ts');
const { LiveActivityManager, contentFor, normalizeUrl, resolveItemId } = await import('../server/live-activities.ts');
const { MemorySink, RelaySink } = await import('../server/push.ts');

const item = (progress: number, state = 'downloading') => ({
  id: 's:1', nativeId: '1', serverId: 's', name: 'Big.Buck.Bunny', state, rawStatus: '', category: 'movies', priority: 'normal',
  sizeBytes: 1000, remainingBytes: 1000 * (1 - progress), progress, etaSec: 30, position: 0, health: null,
}) as Snapshot['queue'][number];
const snap = (queue: Snapshot['queue'], history: Snapshot['history'] = []): Snapshot => ({
  ts: Date.now(), queue, history, categories: {},
  servers: [{ serverId: 's', online: true, paused: false, speedBps: 2048, speedLimitBps: 0, remainingBytes: 0, etaSec: 0, freeDiskBytes: 0, queueCount: queue.length, speedHistory: [], lastUpdate: 0 }],
});

test('contentFor: single item and whole queue', () => {
  const reg = { activityId: 'a', pushToken: 'ab'.repeat(16), itemId: 's:1', createdAt: Date.now() };
  assert.equal(contentFor(reg, snap([item(0.5)]))!.progress, 0.5);
  assert.equal(contentFor(reg, snap([])), null);
  assert.equal(contentFor({ ...reg, itemId: '*' }, snap([item(0.25), { ...item(0.75), id: 's:2' }]))!.itemCount, 2);
});

test('contentFor: paused items and servers stay on screen as paused', () => {
  const reg = { activityId: 'a', pushToken: 'ab'.repeat(16), itemId: 's:1', createdAt: Date.now() };
  // Every item paused one by one: the queue activity stays, as paused.
  const all = contentFor({ ...reg, itemId: '*' }, snap([item(0.5, 'paused'), { ...item(0.2, 'paused'), id: 's:2' }]))!;
  assert.equal(all.state, 'paused');
  assert.equal(all.itemCount, 2);
  // The server paused as a whole: its queued item shows as paused.
  const s = snap([item(0.5, 'queued')]);
  s.servers[0]!.paused = true;
  assert.equal(contentFor(reg, s)!.state, 'paused');
  assert.equal(contentFor({ ...reg, itemId: '*' }, s)!.state, 'paused');
});

test('manager pushes updates on progress steps and ends when finished', async () => {
  const cfg = await load();
  const hub = new Hub();
  const sink = new MemorySink();
  const mgr = new LiveActivityManager(hub, cfg, sink);
  await mgr.register({ activityId: 'act1', pushToken: 'ab'.repeat(32), itemId: 's:1' });
  hub.stop();
  const emit = async (s: Snapshot) => { hub.emit('snapshot', s); await new Promise((r) => setTimeout(r, 20)); };

  await emit(snap([item(0.10)]));
  await emit(snap([item(0.11)])); // same 5% bucket -> no push
  await emit(snap([item(0.30)]));
  await emit(snap([item(0.30, 'paused')])); // state change -> high priority
  assert.equal(sink.sent.length, 3);
  assert.equal(sink.sent[2]!.priority, 10);
  assert.equal(sink.sent[0]!.payload.aps.event, 'update');

  await emit(snap([], [{ id: 's:1', nativeId: '1', serverId: 's', name: 'Big.Buck.Bunny', state: 'completed', rawStatus: 'Completed', category: '', sizeBytes: 1, completedAt: Date.now(), downloadTimeSec: 1 }]));
  const last = sink.sent.at(-1)!;
  assert.equal(last.payload.aps.event, 'end');
  assert.equal(last.payload.aps.alert?.title, 'Download complete');
  assert.equal(mgr.count, 0);
});

test('normalizeUrl ignores case, trailing slashes and a missing scheme', () => {
  assert.equal(normalizeUrl('HTTP://NAS.local:8080/'), 'http://nas.local:8080');
  assert.equal(normalizeUrl('192.168.1.10:6789'), 'http://192.168.1.10:6789');
  assert.equal(normalizeUrl('https://host/sabnzbd//'), 'https://host/sabnzbd');
  assert.equal(normalizeUrl('http://host:80'), 'http://host');
});

test('resolveItemId maps the app view (url + kind + native id) to the hub id', () => {
  const servers = [
    { id: 'h1', name: 'SAB', kind: 'sabnzbd', url: 'http://nas:8080', enabled: true },
    { id: 'h2', name: 'NZBGet', kind: 'nzbget', url: 'http://nas:6789', enabled: true },
    { id: 'h3', name: 'Old', kind: 'sabnzbd', url: 'http://old:8080', enabled: false },
  ] as Parameters<typeof resolveItemId>[1];
  const base = { activityId: 'a', pushToken: 'ab'.repeat(16) };
  assert.equal(resolveItemId({ ...base, serverUrl: 'http://NAS:8080/', kind: 'sabnzbd', nativeId: 'SABnzbd_nzo_1' }, servers), 'h1:SABnzbd_nzo_1');
  assert.equal(resolveItemId({ ...base, serverUrl: 'nas:6789', kind: 'nzbget', nativeId: '7' }, servers), 'h2:7');
  assert.equal(resolveItemId({ ...base, serverUrl: 'http://x', kind: 'nzbget', nativeId: '*' }, servers), '*');
  assert.equal(resolveItemId({ ...base, itemId: 'h2:9' }, servers), 'h2:9');
  // Same URL but another kind, or a disabled server, is not a match.
  assert.throws(() => resolveItemId({ ...base, serverUrl: 'http://nas:8080', kind: 'nzbget', nativeId: '1' }, servers), /no nzbget server/);
  assert.throws(() => resolveItemId({ ...base, serverUrl: 'http://old:8080', kind: 'sabnzbd', nativeId: '1' }, servers), /no sabnzbd server/);
  assert.throws(() => resolveItemId(base, servers), /required/);
});

test('manager registers by server url', async () => {
  const cfg = await load();
  cfg.servers = [{ id: 's', name: 'SAB', kind: 'sabnzbd', url: 'http://127.0.0.1:18080', enabled: true }];
  const hub = new Hub();
  const mgr = new LiveActivityManager(hub, cfg, new MemorySink());
  const reg = await mgr.register({ activityId: 'act2', pushToken: 'cd'.repeat(32), serverUrl: '127.0.0.1:18080/', kind: 'sabnzbd', nativeId: '1' });
  hub.stop(); // register() kicks a poll
  assert.equal(reg.itemId, 's:1');
  await mgr.unregister('act2');
  await assert.rejects(mgr.register({ activityId: 'x', pushToken: 'zz', itemId: '*' }), /hex/);
});

test('RelaySink sends the request the relay Worker expects', async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ ok: false, status: 410, reason: 'Unregistered', gone: true }), { status: 200 });
  }) as typeof fetch;
  try {
    const r = await new RelaySink('https://relay.example/', 'key123').send('ab'.repeat(16), { aps: { timestamp: 1, event: 'update', 'content-state': {} } }, 5);
    assert.equal(calls[0]!.url, 'https://relay.example/v1/live-activity');
    assert.equal((calls[0]!.init.headers as Record<string, string>).authorization, 'Bearer key123');
    assert.deepEqual(JSON.parse(calls[0]!.init.body as string), { pushToken: 'ab'.repeat(16), priority: 5, payload: { aps: { timestamp: 1, event: 'update', 'content-state': {} } } });
    assert.equal(r.gone, true);
  } finally { globalThis.fetch = realFetch; }
});
