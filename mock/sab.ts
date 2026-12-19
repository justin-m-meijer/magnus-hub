// Minimal fake SABnzbd API for development and tests. Not a full implementation.
import { createServer, type Server } from 'node:http';
import { Sim } from './sim.ts';

const MB = 1024 * 1024;
const fmtTime = (s: number) => { s = Math.round(s); return `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
const PRIO_NAME: Record<number, string> = { 2: 'Force', 1: 'High', 0: 'Normal', [-1]: 'Low' };

export function startMockSab(port: number, apiKey = 'mock-sab-key'): { server: Server; sim: Sim } {
  const sim = new Sim('SABnzbd_nzo_');
  const server = createServer(async (req, res) => {
    const u = new URL(req.url!, 'http://x');
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const send = (o: unknown, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (u.pathname !== '/api') return send({ error: 'not found' }, 404);
    const q = Object.fromEntries(u.searchParams);
    if (q.mode === 'version') return send({ version: '4.5.5' });
    if (q.apikey !== apiKey) return send({ status: false, error: 'API Key Incorrect' });
    const ids = (q.value ?? '').split(',');
    switch (q.mode) {
      case 'queue': {
        if (q.name === 'pause' || q.name === 'resume') { for (const j of sim.jobs) if (ids.includes(j.id)) j.paused = q.name === 'pause'; return send({ status: true }); }
        if (q.name === 'delete') { sim.jobs = sim.jobs.filter((j) => !ids.includes(j.id)); return send({ status: true }); }
        if (q.name === 'priority') { const j = sim.jobs.find((x) => x.id === q.value); if (j) { j.prio = Number(q.value2); sim.sort(); } return send({ position: 0 }); }
        let cum = 0;
        const left = sim.jobs.reduce((a, j) => a + j.size - j.done, 0);
        return send({ queue: {
          version: '4.5.5', status: sim.paused ? 'Paused' : sim.speed ? 'Downloading' : 'Idle', paused: sim.paused,
          kbpersec: (sim.speed / 1024).toFixed(2), speed: `${(sim.speed / MB).toFixed(1)} M`, mbleft: (left / MB).toFixed(2),
          speedlimit: '100', speedlimit_abs: String(sim.limit || 0), diskspace1: '812.40',
          pause_int: sim.resumeAt ? (() => { const s = Math.max(0, Math.round((sim.resumeAt - Date.now()) / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; })() : '0',
          slots: sim.jobs.map((j, index) => {
            const l = j.size - j.done; cum += j.paused ? 0 : l;
            const st = j.done >= j.size ? 'Checking' : j.paused ? 'Paused' : sim.active() === j ? 'Downloading' : 'Queued';
            return { nzo_id: j.id, filename: j.name, status: st, index, cat: j.cat || '*', priority: PRIO_NAME[j.prio] ?? 'Normal',
              mb: (j.size / MB).toFixed(2), mbleft: (l / MB).toFixed(2), percentage: String(Math.floor((j.done / j.size) * 100)),
              timeleft: sim.speed ? fmtTime(cum / sim.speed) : '0:00:00' };
          }),
        } });
      }
      case 'history':
        if (q.name === 'delete') { sim.hist = sim.hist.filter((h) => !ids.includes(h.id)); return send({ status: true }); }
        return send({ history: { slots: sim.hist.filter((h) => !q.search || h.name.toLowerCase().includes(q.search.toLowerCase())).slice(0, Number(q.limit ?? 50)).map((h) => ({
          nzo_id: h.id, name: h.name, status: h.ok ? 'Completed' : 'Failed', category: h.cat || '*', bytes: h.size,
          completed: Math.floor(h.at / 1000), download_time: h.secs, fail_message: h.ok ? '' : 'Repair failed, not enough repair blocks',
          storage: `/downloads/complete/${h.name}` })) } });
      case 'pause': sim.paused = true; return send({ status: true });
      case 'resume': sim.resume(); return send({ status: true });
      case 'switch': sim.move(q.value!, Number(q.value2)); return send({ result: { position: Number(q.value2), priority: 0 } });
      case 'change_cat': { const j = sim.jobs.find((x) => x.id === q.value); if (j) j.cat = q.value2 === '*' ? '' : q.value2!; return send({ status: true }); }
      case 'config':
        if (q.name === 'set_pause') { sim.pauseFor(Number(q.value ?? 0)); return send({ status: true }); }
        if (q.name === 'speedlimit') { const v = q.value ?? '0'; sim.limit = v.endsWith('K') ? parseFloat(v) * 1024 : v.endsWith('M') ? parseFloat(v) * MB : 0; return send({ status: true }); }
        return send({ status: true });
      case 'server_stats': {
        const daily: Record<string, number> = {};
        for (let i = 0; i < 30; i++) { const d = new Date(Date.now() - i * 86_400_000); daily[d.toISOString().slice(0, 10)] = Math.round((2 + Math.sin(i) * 1.5 + (i % 5)) * 1e9); }
        const sum = Object.values(daily).reduce((a, b) => a + b, 0);
        return send({ total: sum * 4, month: sum, week: sum / 4, day: daily[new Date().toISOString().slice(0, 10)],
          servers: { 'news.eweka.nl': { total: sum * 3, month: sum * 0.8, week: 0, day: 0, daily },
                     'news.newsgroupdirect.com': { total: sum, month: sum * 0.2, week: 0, day: 0, daily: {} } } });
      }
      case 'warnings':
        if (q.name === 'clear') { sim.warnings = []; return send({ status: true }); }
        return send({ warnings: sim.warnings.map((w) => ({ text: w.text, type: w.error ? 'ERROR' : 'WARNING', time: Math.floor(w.at / 1000) })) });
      case 'get_cats': return send({ categories: ['*', 'movies', 'software', 'tv'] });
      case 'addurl': { const j = sim.add(q.nzbname || decodeURIComponent(q.name!).split('/').pop()!.replace(/\.nzb$/, ''), q.cat, Number(q.priority ?? 0), q.priority === '-2'); return send({ status: true, nzo_ids: [j.id] }); }
      case 'addfile': {
        const body = Buffer.concat(chunks).toString('latin1');
        const m = body.match(/filename="([^"]+)"/);
        if (!m) return send({ status: false, error: 'No file' });
        const j = sim.add(m[1]!.replace(/\.nzb$/i, ''), q.cat, Number(q.priority ?? 0), q.priority === '-2');
        return send({ status: true, nzo_ids: [j.id] });
      }
      case 'retry': { const h = sim.hist.find((x) => x.id === q.value); if (h) { sim.hist = sim.hist.filter((x) => x !== h); sim.add(h.name, h.cat); } return send({ status: true }); }
      default: return send({ status: false, error: `not implemented: ${q.mode}` });
    }
  });
  server.listen(port, '127.0.0.1');
  return { server, sim };
}
