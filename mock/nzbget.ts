// Minimal fake NZBGet JSON-RPC for development and tests. Not a full implementation.
import { createServer, type Server } from 'node:http';
import { Sim } from './sim.ts';

const MB = 1024 * 1024;
const split = (n: number) => ({ Lo: n % 2 ** 32, Hi: Math.floor(n / 2 ** 32), MB: Math.floor(n / MB) });
const big = (name: string, n: number) => { const s = split(n); return { [`${name}Lo`]: s.Lo, [`${name}Hi`]: s.Hi, [`${name}MB`]: s.MB }; };
const toNzbPrio = (p: number) => (p >= 2 ? 900 : p === 1 ? 50 : p === -1 ? -50 : 0);
const fromNzbPrio = (p: number) => (p >= 900 ? 2 : p > 0 ? 1 : p < 0 ? -1 : 0);

export function startMockNzbget(port: number, user = 'nzbget', pass = 'tegbzn6789'): { server: Server; sim: Sim } {
  const sim = new Sim('', 4, 7);
  const expected = 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64');
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== expected) { res.writeHead(401, { 'www-authenticate': 'Basic realm="NZBGet"' }); return res.end(); }
    if (req.url !== '/jsonrpc' || req.method !== 'POST') { res.writeHead(404); return res.end(); }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const { id, method, params = [] } = JSON.parse(Buffer.concat(chunks).toString());
    const ok = (result: unknown) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ version: '1.1', id, result })); };
    const fail = (message: string) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ version: '1.1', id, error: { name: 'JSONRPCError', code: 1, message } })); };
    switch (method) {
      case 'version': return ok('25.4');
      case 'status': {
        const left = sim.jobs.reduce((a, j) => a + j.size - j.done, 0);
        return ok({ ...big('DownloadRate', Math.round(sim.speed)), DownloadRate: Math.round(sim.speed), ...big('RemainingSize', left),
          DownloadPaused: sim.paused, DownloadLimit: sim.limit, ResumeTime: Math.round(sim.resumeAt / 1000), ...big('FreeDiskSpace', 1.6e12), ServerStandBy: !sim.speed });
      }
      case 'listgroups': return ok(sim.jobs.map((j) => {
        const st = j.done >= j.size ? 'UNPACKING' : j.paused ? 'PAUSED' : sim.active() === j ? 'DOWNLOADING' : 'QUEUED';
        return { NZBID: Number(j.id), NZBName: j.name, Kind: 'NZB', Status: st, Category: j.cat, MaxPriority: toNzbPrio(j.prio),
          ...big('FileSize', j.size), ...big('RemainingSize', j.size - j.done), ...big('PausedSize', j.paused ? j.size - j.done : 0),
          Health: 1000, CriticalHealth: 898, PostInfoText: st === 'UNPACKING' ? 'Unpacking' : '', PostStageProgress: st === 'UNPACKING' ? Math.round((1 - j.pp / 6) * 1000) : 0 };
      }));
      case 'history': return ok(sim.hist.map((h) => ({ NZBID: Number(h.id), Kind: 'NZB', Name: h.name, Category: h.cat, ...big('FileSize', h.size),
        HistoryTime: Math.floor(h.at / 1000), Status: h.ok ? 'SUCCESS/ALL' : 'FAILURE/PAR', DownloadTimeSec: h.secs, DestDir: `/downloads/${h.name}` })));
      case 'config': return ok([{ Name: 'MainDir', Value: '/downloads' }, { Name: 'Category1.Name', Value: 'movies' }, { Name: 'Category2.Name', Value: 'software' }]);
      case 'log': return ok(sim.warnings.map((w, i) => ({ ID: i + 1, Kind: w.error ? 'ERROR' : 'WARNING', Time: Math.floor(w.at / 1000), Text: w.text })));
      // Like NZBGet 26.3: pausing ends a timed pause; scheduleresume 0 means "resume now".
      case 'pausedownload': sim.paused = true; sim.resumeAt = 0; return ok(true);
      case 'resumedownload': sim.resume(); return ok(true);
      case 'scheduleresume': { const s = Number(params[0]); sim.resumeAt = Date.now() + Math.max(0, s) * 1000; return ok(true); }
      case 'rate': sim.limit = Number(params[0]) * 1024; return ok(true);
      case 'editqueue': {
        const [cmd, param, ids] = params as [string, string, number[]];
        const sel = (ids ?? []).map(String);
        const jobs = sim.jobs.filter((j) => sel.includes(j.id));
        switch (cmd) {
          case 'GroupPause': jobs.forEach((j) => (j.paused = true)); break;
          case 'GroupResume': jobs.forEach((j) => (j.paused = false)); break;
          case 'GroupPauseExtraPars': break;
          case 'GroupDelete': case 'GroupFinalDelete': sim.jobs = sim.jobs.filter((j) => !sel.includes(j.id)); break;
          case 'GroupSetPriority': jobs.forEach((j) => (j.prio = fromNzbPrio(Number(param)))); sim.sort(); break;
          case 'GroupApplyCategory': jobs.forEach((j) => (j.cat = param)); break;
          case 'GroupMoveTop': jobs.forEach((j) => sim.move(j.id, 0)); break;
          case 'GroupMoveBottom': jobs.forEach((j) => sim.move(j.id, sim.jobs.length)); break;
          case 'GroupMoveOffset': jobs.forEach((j) => sim.move(j.id, sim.jobs.indexOf(j) + Number(param))); break;
          case 'HistoryDelete': sim.hist = sim.hist.filter((h) => !sel.includes(h.id)); break;
          case 'HistoryRedownload': { const h = sim.hist.find((x) => sel.includes(x.id)); if (h) { sim.hist = sim.hist.filter((x) => x !== h); sim.add(h.name, h.cat); } break; }
          default: return fail(`not implemented: ${cmd}`);
        }
        return ok(true);
      }
      case 'append': {
        // Emulate a current build: 11 params (with AutoCategory)
        if (params.length !== 11) return fail('Invalid parameter count');
        const [filename, content, cat, prio, , paused] = params as [string, string, string, number, boolean, boolean];
        const name = (filename || String(content).split('/').pop() || 'download').replace(/\.nzb$/i, '');
        const j = sim.add(name, cat, fromNzbPrio(prio), paused);
        return ok(Number(j.id));
      }
      default: return fail(`Method not found: ${method}`);
    }
  });
  server.listen(port, '127.0.0.1');
  return { server, sim };
}
