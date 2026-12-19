import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { HistoryItem, Snapshot } from '../shared/types.ts';

process.env.MAGNUS_DATA = mkdtempSync(join(tmpdir(), 'magnus-'));
const { load } = await import('../server/config.ts');
const { Hub } = await import('../server/hub.ts');
const { Notifier, DISK_LOW_BYTES } = await import('../server/notifications.ts');
const { MemorySink } = await import('../server/push.ts');

const token = 'ab'.repeat(32);
const hist = (state: 'completed' | 'failed'): HistoryItem => ({
  id: `s:${state}`, nativeId: '1', serverId: 's', name: 'Sintel.2010.1080p', state, rawStatus: '', category: '',
  sizeBytes: 1, completedAt: 1, downloadTimeSec: 1, failMessage: state === 'failed' ? 'Repair failed' : undefined,
});
const snap = (queue: number, freeDiskBytes: number | null): Snapshot => ({
  ts: 0, history: [], categories: {},
  queue: Array.from({ length: queue }, (_, i) => ({ id: `s:${i}` }) as Snapshot['queue'][number]),
  servers: [{ serverId: 's', online: true, paused: false, speedBps: 0, speedLimitBps: 0, remainingBytes: 0, etaSec: null, freeDiskBytes, queueCount: queue, speedHistory: [], lastUpdate: 0 }],
});

let clock = 1_000_000_000;
async function setup(events = {}) {
  const cfg = await load();
  cfg.devices = [];
  const sink = new MemorySink();
  const n = new Notifier(new Hub(), cfg, sink, () => clock);
  n.register({ deviceId: 'phone-1', token, events });
  return { cfg, sink, n };
}

test('finished and failed downloads notify the phones that asked', async () => {
  const { sink, n } = await setup({ finished: false });
  await n.finished(hist('completed'));
  assert.equal(sink.alerts.length, 0);
  await n.finished(hist('failed'));
  assert.equal(sink.alerts.length, 1);
  assert.equal(sink.alerts[0]!.payload.aps.alert.title, 'Download failed');
  assert.equal(sink.alerts[0]!.payload.aps.alert.subtitle, 'Repair failed');
  assert.equal(sink.alerts[0]!.deviceToken, token);
});

test('disk full notifies once until space comes back; an emptied queue notifies when asked', async () => {
  const { sink, n } = await setup({ queueEmpty: true });
  await n.snapshot(snap(2, DISK_LOW_BYTES - 1));
  await n.snapshot(snap(2, DISK_LOW_BYTES - 2));
  assert.deepEqual(sink.alerts.map((a) => a.payload.aps.alert.title), ['Disk almost full']);
  await n.snapshot(snap(0, DISK_LOW_BYTES * 2));
  await n.snapshot(snap(0, DISK_LOW_BYTES * 2));
  assert.deepEqual(sink.alerts.map((a) => a.payload.aps.alert.title), ['Disk almost full', 'All downloads done']);
});

test('a saved search notifies only about releases that are new since the last check', async () => {
  const { cfg, sink, n } = await setup();
  n.register({
    deviceId: 'phone-1', token,
    searches: [{ id: 'q1', name: 'Sintel', query: 'sintel', categories: [2000], indexers: [{ name: 'X', url: 'http://idx.test', apiKey: 'k' }], seen: [], lastCheck: 0 }],
  });
  let items = ['a', 'b'];
  const urls: string[] = [];
  const fetcher = (async (u: URL) => {
    urls.push(String(u));
    return new Response(`<rss><channel>${items.map((g) => `<item><title>Sintel ${g}</title><guid>${g}</guid></item>`).join('')}</channel></rss>`);
  }) as unknown as typeof fetch;
  await n.runSearches(fetcher);
  assert.equal(sink.alerts.length, 0, 'the first check only remembers what is there');
  assert.match(urls[0]!, /^http:\/\/idx\.test\/api\?t=search&apikey=k&q=sintel&cat=2000/);
  assert.equal(cfg.devices[0]!.searches[0]!.seen.length, 2);
  clock += 16 * 60_000;
  items = ['c', 'a', 'b'];
  await n.runSearches(fetcher);
  assert.equal(sink.alerts.length, 1);
  assert.equal(sink.alerts[0]!.payload.aps.alert.body, 'Sintel c');
  assert.equal(sink.alerts[0]!.payload.search, 'q1');
});

test('registration checks the token and forgets a phone whose token is gone', async () => {
  const { cfg, n } = await setup();
  assert.throws(() => n.register({ deviceId: 'phone-2', token: 'nothex' }));
  const gone = new MemorySink();
  gone.alert = async () => ({ ok: false, status: 410, gone: true });
  const n2 = new Notifier(new Hub(), cfg, gone);
  await n2.finished(hist('completed'));
  assert.equal(cfg.devices.length, 0);
  n.stop(); n2.stop();
});
