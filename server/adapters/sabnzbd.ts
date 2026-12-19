// SABnzbd adapter: https://sabnzbd.org/wiki/configuration/4.5/api
import type { AddOptions, HistoryItem, HistoryState, MoveTarget, Priority, QueueItem, QueueState, ServerConfig } from '../../shared/types.ts';
import { type Adapter, BackendError, type LiveState, request, trimUrl } from './adapter.ts';

const MB = 1024 * 1024;

const PRIO_TO_SAB: Record<Priority, string> = { force: '2', high: '1', normal: '0', low: '-1' };

export function sabPriority(p: string | number): Priority {
  const s = String(p).toLowerCase();
  if (s === '2' || s.startsWith('force')) return 'force';
  if (s === '1' || s.startsWith('high')) return 'high';
  if (s === '-1' || s.startsWith('low')) return 'low';
  return 'normal';
}

export function sabQueueState(status: string): QueueState {
  switch (status.toLowerCase()) {
    case 'downloading': return 'downloading';
    case 'queued': case 'idle': return 'queued';
    case 'paused': return 'paused';
    case 'fetching': case 'grabbing': case 'propagating': return 'fetching';
    case 'checking': case 'quickcheck': case 'verifying': case 'repairing':
    case 'extracting': case 'moving': case 'running': return 'postprocessing';
    default: return 'other';
  }
}

export function sabHistoryState(status: string): HistoryState {
  const s = status.toLowerCase();
  if (s === 'completed') return 'completed';
  if (s === 'failed') return 'failed';
  if (['queued', 'quickcheck', 'verifying', 'repairing', 'fetching', 'extracting', 'moving', 'running'].includes(s)) return 'postprocessing';
  return 'other';
}

/** "1:02:03" or "2:01:02:03" (days) -> seconds */
export function parseTimeLeft(t: string | undefined): number | null {
  if (!t) return null;
  const parts = t.split(':').map(Number);
  if (!parts.length || parts.length > 4 || parts.some(Number.isNaN)) return null;
  const weights = [1, 60, 3600, 86400];
  return parts.reverse().reduce((acc, n, i) => acc + n * weights[i]!, 0);
}

interface SabSlot {
  nzo_id: string; filename: string; status: string; index: number; cat: string; priority: string;
  mb: string; mbleft: string; percentage: string; timeleft: string;
}
/**
 * As SabnzbdClient.speedLimit (measured with SABnzbd 5.2): with a line speed (bandwidth_max) a limit is a
 * percentage below 100 and 100% is the line speed itself; without one a limit stays at 100% with the
 * limit in speedlimit_abs. `lineSpeed` is bandwidth_max in bytes/s, 0 when not set.
 */
export function sabSpeedLimit(percent: string | undefined, absolute: string, lineSpeed = 0): number {
  const p = parseFloat(percent ?? '');
  const abs = parseFloat(absolute) || 0;
  if (Number.isNaN(p)) return abs;
  if (p <= 0 || abs <= 0) return 0;
  if (p < 100) return abs;
  return lineSpeed > 0 && Math.abs(abs - lineSpeed) < 1024 ? 0 : abs;
}

/** "10M", "500K", "1G" or bytes, as SABnzbd writes bandwidth_max; 0 when empty. */
export function sabBytes(s: string): number {
  const t = s.trim().toUpperCase();
  if (!t) return 0;
  const mult: Record<string, number> = { K: 1024, M: 1024 ** 2, G: 1024 ** 3 };
  const m = mult[t.slice(-1)];
  return (parseFloat(m ? t.slice(0, -1) : t) || 0) * (m ?? 1);
}

interface SabQueue {
  status: string; paused: boolean; kbpersec: string; mbleft: string; speedlimit?: string; speedlimit_abs: string;
  diskspace1: string; version: string; slots: SabSlot[];
}
interface SabHistorySlot {
  nzo_id: string; name: string; status: string; category: string; bytes: number; completed: number;
  download_time: number; fail_message: string; storage: string; action_line?: string;
}

export class SabnzbdAdapter implements Adapter {
  private base: string;
  private lastQueue: QueueItem[] = [];
  constructor(readonly config: ServerConfig) {
    this.base = trimUrl(config.url);
  }

  private url(params: Record<string, string>): string {
    const q = new URLSearchParams({ output: 'json', apikey: this.config.apiKey ?? '', ...params });
    return `${this.base}/api?${q}`;
  }

  private async call<T = any>(params: Record<string, string>, init?: RequestInit): Promise<T> {
    const res = await request(this.url(params), init);
    const text = await res.text();
    let json: any;
    try { json = JSON.parse(text); } catch {
      throw new BackendError('Not a SABnzbd API response (check the URL)');
    }
    if (json && typeof json === 'object' && 'error' in json && json.error) {
      throw new BackendError(String(json.error));
    }
    if (json && json.status === false) throw new BackendError(json.error ?? 'SABnzbd refused the command');
    return json as T;
  }

  async version(): Promise<string> {
    const r = await this.call<{ version: string }>({ mode: 'version' });
    // version needs no key, so also probe an authenticated call to validate the key
    await this.call({ mode: 'queue', limit: '1' });
    return r.version;
  }

  private async lineSpeed(): Promise<number> {
    try {
      const r = await this.call<{ config?: { misc?: { bandwidth_max?: string } } }>({ mode: 'get_config', section: 'misc', keyword: 'bandwidth_max' });
      return sabBytes(r.config?.misc?.bandwidth_max ?? '');
    } catch { return 0; }
  }

  async live(): Promise<LiveState> {
    const { queue } = await this.call<{ queue: SabQueue }>({ mode: 'queue', start: '0', limit: '500' });
    const speedBps = (parseFloat(queue.kbpersec) || 0) * 1024;
    // bandwidth_max only when the queue reports 100% with an absolute value: a limit, or the line speed.
    const full = parseFloat(queue.speedlimit ?? '') >= 100 && (parseFloat(queue.speedlimit_abs) || 0) > 0;
    const lineSpeed = full ? await this.lineSpeed() : 0;
    const items: QueueItem[] = queue.slots.map((s) => {
      const size = (parseFloat(s.mb) || 0) * MB;
      const left = (parseFloat(s.mbleft) || 0) * MB;
      const state = sabQueueState(s.status);
      return {
        id: `${this.config.id}:${s.nzo_id}`,
        nativeId: s.nzo_id,
        serverId: this.config.id,
        name: s.filename,
        state,
        rawStatus: s.status,
        category: s.cat && s.cat !== '*' ? s.cat : '',
        priority: sabPriority(s.priority),
        sizeBytes: size,
        remainingBytes: left,
        progress: size > 0 ? 1 - left / size : (parseFloat(s.percentage) || 0) / 100,
        etaSec: state === 'downloading' || state === 'queued' ? parseTimeLeft(s.timeleft) : null,
        position: s.index,
        health: null,
      };
    });
    this.lastQueue = items;
    return {
      version: queue.version,
      paused: !!queue.paused,
      speedBps,
      speedLimitBps: sabSpeedLimit(queue.speedlimit, queue.speedlimit_abs, lineSpeed),
      remainingBytes: (parseFloat(queue.mbleft) || 0) * MB,
      freeDiskBytes: queue.diskspace1 ? parseFloat(queue.diskspace1) * 1024 * MB : null,
      queue: items,
    };
  }

  async history(limit: number): Promise<HistoryItem[]> {
    const { history } = await this.call<{ history: { slots: SabHistorySlot[] } }>({ mode: 'history', start: '0', limit: String(limit) });
    return history.slots.map((h) => ({
      id: `${this.config.id}:${h.nzo_id}`,
      nativeId: h.nzo_id,
      serverId: this.config.id,
      name: h.name,
      state: sabHistoryState(h.status),
      rawStatus: h.action_line ? `${h.status}: ${h.action_line}` : h.status,
      category: h.category && h.category !== '*' ? h.category : '',
      sizeBytes: Number(h.bytes) || 0,
      completedAt: h.completed ? h.completed * 1000 : null,
      downloadTimeSec: h.download_time ?? null,
      failMessage: h.fail_message || undefined,
      path: h.storage || undefined,
    }));
  }

  async categories(): Promise<string[]> {
    const r = await this.call<{ categories: string[] }>({ mode: 'get_cats' });
    return r.categories.filter((c) => c !== '*');
  }

  async pauseAll() { await this.call({ mode: 'pause' }); }
  async resumeAll() { await this.call({ mode: 'resume' }); }
  async pause(ids: string[]) { await this.call({ mode: 'queue', name: 'pause', value: ids.join(',') }); }
  async resume(ids: string[]) { await this.call({ mode: 'queue', name: 'resume', value: ids.join(',') }); }
  async remove(ids: string[], deleteFiles: boolean) {
    await this.call({ mode: 'queue', name: 'delete', value: ids.join(','), ...(deleteFiles ? { del_files: '1' } : {}) });
  }
  async setPriority(id: string, p: Priority) {
    await this.call({ mode: 'queue', name: 'priority', value: id, value2: PRIO_TO_SAB[p] });
  }
  async move(id: string, to: MoveTarget) {
    if (!this.lastQueue.length) await this.live();
    const cur = this.lastQueue.find((q) => q.nativeId === id);
    if (!cur) throw new BackendError('Item not in queue');
    const last = Math.max(0, this.lastQueue.length - 1);
    const pos = to === 'top' ? 0 : to === 'bottom' ? last : to === 'up' ? Math.max(0, cur.position - 1) : Math.min(last, cur.position + 1);
    await this.call({ mode: 'switch', value: id, value2: String(pos) });
  }
  // SABnzbd gives the job the category's priority, so a priority chosen before is put back (as SabnzbdClient).
  async setCategory(id: string, category: string) {
    const before = await this.call<{ queue: SabQueue }>({ mode: 'queue', nzo_ids: id })
      .then((r) => r.queue.slots.find((s) => s.nzo_id === id)).catch(() => undefined);
    await this.call({ mode: 'change_cat', value: id, value2: category || '*' });
    const p = before ? sabPriority(before.priority) : 'normal';
    if (p !== 'normal') await this.setPriority(id, p);
  }
  async setSpeedLimit(bps: number) {
    // K suffix = KB/s absolute; 0 removes the limit
    const value = bps > 0 ? `${Math.max(1, Math.round(bps / 1024))}K` : '0';
    await this.call({ mode: 'config', name: 'speedlimit', value });
  }
  async historyRemove(ids: string[]) {
    await this.call({ mode: 'history', name: 'delete', value: ids.join(',') });
  }
  async historyRetry(id: string) { await this.call({ mode: 'retry', value: id }); }

  private addParams(opts: AddOptions): Record<string, string> {
    const p: Record<string, string> = {};
    if (opts.category) p.cat = opts.category;
    if (opts.paused) p.priority = '-2';
    else if (opts.priority) p.priority = PRIO_TO_SAB[opts.priority];
    if (opts.name) p.nzbname = opts.name;
    return p;
  }

  async addUrl(url: string, opts: AddOptions) {
    await this.call({ mode: 'addurl', name: url, ...this.addParams(opts) });
  }

  async addFile(filename: string, data: Uint8Array, opts: AddOptions) {
    const form = new FormData();
    form.append('name', new Blob([data as Uint8Array<ArrayBuffer>], { type: 'application/x-nzb' }), filename);
    await this.call({ mode: 'addfile', ...this.addParams(opts) }, { method: 'POST', body: form });
  }
}
