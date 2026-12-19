// NZBGet adapter (JSON-RPC): https://nzbget.com/documentation/api
import type { AddOptions, HistoryItem, HistoryState, MoveTarget, Priority, QueueItem, QueueState, ServerConfig } from '../../shared/types.ts';
import { type Adapter, BackendError, type LiveState, request, trimUrl } from './adapter.ts';

const MB = 1024 * 1024;
const PRIO_TO_NZBGET: Record<Priority, number> = { force: 900, high: 50, normal: 0, low: -50 };

export function nzbgetPriority(p: number): Priority {
  if (p >= 900) return 'force';
  if (p > 0) return 'high';
  if (p < 0) return 'low';
  return 'normal';
}

export function nzbgetQueueState(status: string): QueueState {
  switch (status) {
    case 'DOWNLOADING': return 'downloading';
    case 'QUEUED': return 'queued';
    case 'PAUSED': return 'paused';
    case 'FETCHING': return 'fetching';
    case 'PP_QUEUED': case 'LOADING_PARS': case 'VERIFYING_SOURCES': case 'REPAIRING':
    case 'VERIFYING_REPAIRED': case 'RENAMING': case 'UNPACKING': case 'MOVING':
    case 'EXECUTING_SCRIPT': case 'PP_FINISHED': return 'postprocessing';
    default: return 'other';
  }
}

export function nzbgetHistoryState(status: string): HistoryState {
  const head = status.split('/')[0];
  if (head === 'SUCCESS') return 'completed';
  // DELETED/HEALTH: NZBGet gave up on it (too many articles missing).
  if (head === 'FAILURE' || status === 'DELETED/HEALTH') return 'failed';
  if (head === 'WARNING') return 'completed';
  return 'other';
}

/** 64-bit values come split into Hi/Lo unsigned 32-bit halves. */
export function big(o: Record<string, any>, field: string): number {
  const lo = o[`${field}Lo`];
  const hi = o[`${field}Hi`];
  if (typeof lo === 'number') return (typeof hi === 'number' ? hi : 0) * 2 ** 32 + lo;
  if (typeof o[`${field}MB`] === 'number') return o[`${field}MB`] * MB;
  return typeof o[field] === 'number' ? o[field] : 0;
}

export class NzbgetAdapter implements Adapter {
  private endpoint: string;
  private auth: string | undefined;
  private seq = 0;
  private appendArity: 10 | 11 = 11;

  constructor(readonly config: ServerConfig) {
    this.endpoint = `${trimUrl(config.url)}/jsonrpc`;
    if (config.username || config.password) {
      this.auth = 'Basic ' + Buffer.from(`${config.username ?? ''}:${config.password ?? ''}`).toString('base64');
    }
  }

  async rpc<T = any>(method: string, params: unknown[] = []): Promise<T> {
    const res = await request(this.endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(this.auth ? { authorization: this.auth } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++this.seq, method, params }),
    });
    let json: any;
    try { json = await res.json(); } catch { throw new BackendError('Not an NZBGet JSON-RPC response (check the URL)'); }
    if (json.error) {
      const msg = typeof json.error === 'string' ? json.error : json.error.message ?? json.error.faultString ?? 'RPC error';
      throw new BackendError(`${method}: ${msg}`);
    }
    return json.result as T;
  }

  private async edit(command: string, param: string, ids: string[]) {
    const ok = await this.rpc<boolean>('editqueue', [command, param, ids.map(Number)]);
    if (ok === false) throw new BackendError(`NZBGet rejected ${command}`);
  }

  async version(): Promise<string> {
    return this.rpc<string>('version');
  }

  async live(): Promise<LiveState> {
    const [status, groups, version] = await Promise.all([
      this.rpc<Record<string, any>>('status'),
      this.rpc<Record<string, any>[]>('listgroups'),
      this.rpc<string>('version'),
    ]);
    const speedBps = typeof status.DownloadRateLo === 'number' ? big(status, 'DownloadRate') : (status.DownloadRate ?? 0);
    let cumulative = 0;
    const items: QueueItem[] = groups.map((g, i) => {
      const size = big(g, 'FileSize');
      const left = big(g, 'RemainingSize');
      const state = nzbgetQueueState(g.Status);
      cumulative += state === 'paused' ? 0 : left;
      const eta = speedBps > 0 && (state === 'downloading' || state === 'queued') && !status.DownloadPaused
        ? Math.round(cumulative / speedBps) : null;
      return {
        id: `${this.config.id}:${g.NZBID}`,
        nativeId: String(g.NZBID),
        serverId: this.config.id,
        name: g.NZBName,
        state,
        rawStatus: g.Status,
        category: g.Category ?? '',
        priority: nzbgetPriority(g.MaxPriority ?? 0),
        sizeBytes: size,
        remainingBytes: left,
        progress: state === 'postprocessing' && g.PostStageProgress != null
          ? g.PostStageProgress / 1000
          : size > 0 ? 1 - left / size : 0,
        etaSec: eta,
        position: i,
        health: typeof g.Health === 'number' ? g.Health / 1000 : null,
        detail: g.PostInfoText || undefined,
      };
    });
    return {
      version,
      paused: !!status.DownloadPaused,
      speedBps,
      speedLimitBps: status.DownloadLimit ?? 0,
      remainingBytes: big(status, 'RemainingSize'),
      freeDiskBytes: typeof status.FreeDiskSpaceLo === 'number' || typeof status.FreeDiskSpaceMB === 'number' ? big(status, 'FreeDiskSpace') : null,
      queue: items,
    };
  }

  async history(limit: number): Promise<HistoryItem[]> {
    const rows = await this.rpc<Record<string, any>[]>('history', [false]);
    return rows.slice(0, limit).map((h) => ({
      id: `${this.config.id}:${h.NZBID}`,
      nativeId: String(h.NZBID),
      serverId: this.config.id,
      name: h.Name ?? h.NZBName,
      state: nzbgetHistoryState(h.Status ?? ''),
      rawStatus: h.Status ?? '',
      category: h.Category ?? '',
      sizeBytes: big(h, 'FileSize'),
      completedAt: h.HistoryTime ? h.HistoryTime * 1000 : null,
      downloadTimeSec: h.DownloadTimeSec ?? null,
      failMessage: String(h.Status ?? '').startsWith('FAILURE') ? h.Status : undefined,
      path: h.FinalDir || h.DestDir || undefined,
    }));
  }

  async categories(): Promise<string[]> {
    const cfg = await this.rpc<{ Name: string; Value: string }[]>('config');
    return cfg.filter((o) => /^Category\d+\.Name$/i.test(o.Name) && o.Value).map((o) => o.Value);
  }

  // pausedownload also ends a timed pause. Never follow it with scheduleresume 0: NZBGet reads 0
  // as "resume now" (tested with 26.3).
  async pauseAll() { await this.rpc('pausedownload'); }
  async resumeAll() { await this.rpc('resumedownload'); }
  async pause(ids: string[]) { await this.edit('GroupPause', '', ids); }
  // GroupResume also resumes the extra par2 files; pause those again, as NZBGet's web interface does.
  async resume(ids: string[]) { await this.edit('GroupResume', '', ids); await this.edit('GroupPauseExtraPars', '', ids).catch(() => {}); }
  async remove(ids: string[], deleteFiles: boolean) {
    await this.edit(deleteFiles ? 'GroupFinalDelete' : 'GroupDelete', '', ids);
  }
  async setPriority(id: string, p: Priority) { await this.edit('GroupSetPriority', String(PRIO_TO_NZBGET[p]), [id]); }
  async move(id: string, to: MoveTarget) {
    if (to === 'top') return this.edit('GroupMoveTop', '', [id]);
    if (to === 'bottom') return this.edit('GroupMoveBottom', '', [id]);
    return this.edit('GroupMoveOffset', to === 'up' ? '-1' : '1', [id]);
  }
  async setCategory(id: string, category: string) { await this.edit('GroupApplyCategory', category, [id]); }
  async setSpeedLimit(bps: number) {
    // rate() takes KB/s; 0 = unlimited
    await this.rpc('rate', [bps > 0 ? Math.max(1, Math.round(bps / 1024)) : 0]);
  }
  async historyRemove(ids: string[]) { await this.edit('HistoryDelete', '', ids); }
  async historyRetry(id: string) { await this.edit('HistoryRedownload', '', [id]); }

  private async append(filename: string, content: string, opts: AddOptions) {
    const prio = PRIO_TO_NZBGET[opts.priority ?? 'normal'];
    const head = [filename, content, opts.category ?? '', prio, false, !!opts.paused, '', 0, 'SCORE'];
    // Recent NZBGet builds take AutoCategory before PPParameters (11 params); older ones take 10.
    // Try the remembered arity first, fall back once to the other.
    const attempt = (arity: 10 | 11) => this.rpc<number>('append', arity === 11 ? [...head, false, []] : [...head, []]);
    let id: number;
    try {
      id = await attempt(this.appendArity);
    } catch (e) {
      this.appendArity = this.appendArity === 11 ? 10 : 11;
      id = await attempt(this.appendArity);
    }
    if (!(id > 0)) throw new BackendError('NZBGet did not accept the NZB');
  }

  async addUrl(url: string, opts: AddOptions) {
    await this.append(opts.name ? `${opts.name}.nzb` : '', url, opts);
  }
  async addFile(filename: string, data: Uint8Array, opts: AddOptions) {
    await this.append(filename, Buffer.from(data).toString('base64'), opts);
  }
}
