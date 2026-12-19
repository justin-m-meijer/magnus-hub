import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { Server } from 'node:http';
import { NzbgetAdapter, big, nzbgetHistoryState, nzbgetPriority } from '../server/adapters/nzbget.ts';
import { SabnzbdAdapter, parseTimeLeft, sabBytes, sabPriority, sabQueueState, sabSpeedLimit } from '../server/adapters/sabnzbd.ts';
import { startMockNzbget } from '../mock/nzbget.ts';
import { startMockSab } from '../mock/sab.ts';

describe('pure mappers', () => {
  test('parseTimeLeft', () => {
    assert.equal(parseTimeLeft('0:01:05'), 65);
    assert.equal(parseTimeLeft('1:02:03:04'), 93784);
    assert.equal(parseTimeLeft(''), null);
    assert.equal(parseTimeLeft('x:1'), null);
  });
  test('priorities', () => {
    assert.equal(sabPriority('Force'), 'force');
    assert.equal(sabPriority('-1'), 'low');
    assert.equal(nzbgetPriority(900), 'force');
    assert.equal(nzbgetPriority(100), 'high');
    assert.equal(nzbgetPriority(-100), 'low');
  });
  test('states', () => {
    assert.equal(sabQueueState('Extracting'), 'postprocessing');
    assert.equal(nzbgetHistoryState('FAILURE/UNPACK'), 'failed');
    assert.equal(nzbgetHistoryState('WARNING/SCRIPT'), 'completed');
    assert.equal(nzbgetHistoryState('DELETED/HEALTH'), 'failed');
    assert.equal(nzbgetHistoryState('DELETED/COPY'), 'other');
    // As SABnzbd 5.2 reports it.
    assert.equal(sabSpeedLimit('100', String(10 * 1024 ** 2), 10 * 1024 ** 2), 0);
    assert.equal(sabSpeedLimit('20', '2097152', 10 * 1024 ** 2), 2097152);
    assert.equal(sabSpeedLimit('100', '2097152', 0), 2097152);
    assert.equal(sabSpeedLimit('100', '0', 0), 0);
    assert.equal(sabBytes('10M'), 10 * 1024 ** 2);
  });
  test('64-bit Hi/Lo', () => {
    assert.equal(big({ XLo: 5, XHi: 1 }, 'X'), 2 ** 32 + 5);
    assert.equal(big({ XMB: 2 }, 'X'), 2 * 1024 * 1024);
  });
});

const servers: Server[] = [];
let nzbSim: { resumeAt: number; pauseFor(m: number): void } | undefined;
after(() => servers.forEach((s) => s.close()));

for (const kind of ['sabnzbd', 'nzbget'] as const) {
  describe(`${kind} adapter against mock`, () => {
    let a: SabnzbdAdapter | NzbgetAdapter;
    before(async () => {
      if (kind === 'sabnzbd') {
        servers.push(startMockSab(28080).server);
        a = new SabnzbdAdapter({ id: 's1', name: 'sab', kind, url: 'http://127.0.0.1:28080/', apiKey: 'mock-sab-key', enabled: true });
      } else {
        const m = startMockNzbget(26789);
        servers.push(m.server);
        nzbSim = m.sim;
        a = new NzbgetAdapter({ id: 'n1', name: 'nzbget', kind, url: 'http://127.0.0.1:26789', username: 'nzbget', password: 'tegbzn6789', enabled: true });
      }
      await new Promise((r) => setTimeout(r, 100));
    });

    test('version + live + history + categories', async () => {
      assert.match(await a.version(), /\d/);
      const live = await a.live();
      assert.ok(live.queue.length >= 2);
      assert.ok(live.queue[0]!.id.startsWith(`${a.config.id}:`));
      assert.ok(live.queue.every((q) => q.sizeBytes > 0 && q.progress >= 0 && q.progress <= 1));
      const h = await a.history(10);
      assert.ok(h.some((x) => x.state === 'completed') && h.some((x) => x.state === 'failed'));
      assert.deepEqual((await a.categories()).sort().slice(0, 2), ['movies', 'software']);
    });

    test('pausing again ends a timed pause and leaves no resume behind', async () => {
      if (kind !== 'nzbget') return;
      nzbSim!.pauseFor(1);
      assert.ok(nzbSim!.resumeAt > 0);
      await a.pauseAll();
      assert.equal(nzbSim!.resumeAt, 0);
      await new Promise((r) => setTimeout(r, 50));
      assert.equal((await a.live()).paused, true);
      await a.resumeAll();
    });

    test('pause/resume all + item + speed limit', async () => {
      await a.pauseAll();
      assert.equal((await a.live()).paused, true);
      await a.resumeAll();
      assert.equal((await a.live()).paused, false);
      const first = (await a.live()).queue[0]!;
      await a.pause([first.nativeId]);
      assert.equal((await a.live()).queue.find((q) => q.nativeId === first.nativeId)!.state, 'paused');
      await a.resume([first.nativeId]);
      await a.setSpeedLimit(5 * 1024 * 1024);
      assert.equal((await a.live()).speedLimitBps, 5 * 1024 * 1024);
      await a.setSpeedLimit(0);
      assert.equal((await a.live()).speedLimitBps, 0);
    });

    test('add url + file, priority, move, category, remove', async () => {
      await a.addUrl('https://indexer.example/get/Test.Url.Item.nzb', { category: 'movies' });
      await a.addFile('Test.File.Item.nzb', new TextEncoder().encode('<nzb/>'), { priority: 'low' });
      let q = (await a.live()).queue;
      const u = q.find((x) => x.name === 'Test.Url.Item')!;
      assert.ok(u, 'url item added');
      assert.equal(u.category, 'movies');
      assert.ok(q.find((x) => x.name === 'Test.File.Item'), 'file item added');
      await a.setPriority(u.nativeId, 'high');
      await a.move(u.nativeId, 'top');
      q = (await a.live()).queue;
      assert.equal(q[0]!.nativeId, u.nativeId);
      assert.equal(q[0]!.priority, 'high');
      await a.setCategory(u.nativeId, 'software');
      assert.equal((await a.live()).queue.find((x) => x.nativeId === u.nativeId)!.category, 'software');
      await a.remove([u.nativeId], false);
      assert.ok(!(await a.live()).queue.some((x) => x.nativeId === u.nativeId));
    });

    test('history retry + remove', async () => {
      const failed = (await a.history(10)).find((x) => x.state === 'failed')!;
      await a.historyRetry(failed.nativeId);
      assert.ok(!(await a.history(10)).some((x) => x.nativeId === failed.nativeId));
      const done = (await a.history(10))[0]!;
      await a.historyRemove([done.nativeId]);
      assert.ok(!(await a.history(10)).some((x) => x.nativeId === done.nativeId));
    });

    test('bad credentials surface as a clear error', async () => {
      const bad = kind === 'sabnzbd'
        ? new SabnzbdAdapter({ ...a.config, apiKey: 'nope' })
        : new NzbgetAdapter({ ...a.config, password: 'nope' });
      await assert.rejects(bad.live(), /API Key Incorrect|Authentication failed/);
    });
  });
}

test('unreachable server', async () => {
  const a = new SabnzbdAdapter({ id: 'x', name: 'x', kind: 'sabnzbd', url: 'http://127.0.0.1:1', apiKey: 'k', enabled: true });
  await assert.rejects(a.live(), /Unreachable/);
});
