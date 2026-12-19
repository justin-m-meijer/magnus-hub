// A SABnzbd mock with a large queue and history, to try Magnus with 600 jobs:
//   npx tsx mock/big.ts   then launch with MAGNUS_SAB_PORT=18082
import { startMockSab } from './sab.ts';

const { sim } = startMockSab(18082);
sim.keepAlive = false;
for (let i = 0; i < 600; i++) sim.add(`Detective.Conan.S18E${String(i % 99 + 1).padStart(2, '0')}.1080p.WEB.Part${i}`, i % 3 ? 'tv' : 'movies');
for (let i = 0; i < 2000; i++) {
  sim.hist.push({ id: sim.nextId(), name: `Show.${i % 40}.S01E${String(i % 50 + 1).padStart(2, '0')}.720p`, cat: 'tv', size: 7e8, ok: i % 17 !== 0, at: Date.now() - i * 600_000, secs: 30 });
}
console.log('big mock SABnzbd http://127.0.0.1:18082 with', sim.jobs.length, 'jobs and', sim.hist.length, 'history items');
