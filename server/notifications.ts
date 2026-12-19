// Ordinary notifications for the phones that asked for them: a download finished or failed,
// a download server's disk is nearly full, the whole queue is done, a saved search found
// something new. Sent through the same sink as Live Activities (the relay, for Pro).
import type { HistoryItem, Snapshot } from '../shared/types.ts';
import { type DeviceRegistration, type NotifyEvents, save, type StoredConfig, type WatchedSearch } from './config.ts';
import type { Hub } from './hub.ts';
import type { AlertPayload, PushSink } from './push.ts';

/** Below this, a server's download disk counts as full. */
export const DISK_LOW_BYTES = Number(process.env.MAGNUS_DISK_LOW_GB ?? 5) * 1024 ** 3;
export const SEARCH_EVERY_MS = Number(process.env.MAGNUS_SEARCH_MINUTES ?? 15) * 60_000;
const SEEN_LIMIT = 500;

export class Notifier {
  private lowDisk = new Set<string>();
  private queueBusy = false;
  private searchTimer: NodeJS.Timeout | null = null;

  constructor(private hub: Hub, private cfg: StoredConfig, private sink: PushSink, private now = () => Date.now()) {
    hub.on('finished', (h: HistoryItem) => void this.finished(h));
    hub.on('snapshot', (s: Snapshot) => void this.snapshot(s));
  }

  register(b: Omit<Partial<DeviceRegistration>, 'events' | 'searches'> & { events?: Partial<NotifyEvents>; searches?: Partial<WatchedSearch>[] }): DeviceRegistration {
    if (!b.deviceId || !/^[\w-]{4,80}$/.test(b.deviceId)) throw new Error('deviceId is required');
    const token = (b.token ?? '').toLowerCase();
    if (!/^[0-9a-f]{32,400}$/.test(token)) throw new Error('token must be a hex APNs device token');
    const prev = this.cfg.devices.find((d) => d.deviceId === b.deviceId);
    const searches = (b.searches ?? []).map((s): WatchedSearch => {
      const old = prev?.searches.find((p) => p.id === String(s.id) && p.query === s.query);
      return {
        id: String(s.id), name: String(s.name ?? s.query), query: String(s.query ?? ''),
        categories: (s.categories ?? []).map(Number).filter(Number.isFinite),
        indexers: (s.indexers ?? []).filter((i) => /^https?:\/\//i.test(i.url)).map((i) => ({ name: i.name, url: i.url, apiKey: i.apiKey })),
        // A new or changed search starts from what is there now: only later releases notify.
        seen: old?.seen ?? [], lastCheck: old?.lastCheck ?? 0,
      };
    });
    const reg: DeviceRegistration = {
      deviceId: b.deviceId, token,
      events: { finished: true, failed: true, diskFull: true, queueEmpty: false, ...(b.events ?? {}) },
      searches, updatedAt: this.now(),
    };
    this.cfg.devices = [...this.cfg.devices.filter((d) => d.deviceId !== b.deviceId), reg];
    void save();
    this.scheduleSearches(5_000);
    return reg;
  }

  unregister(deviceId: string) {
    this.cfg.devices = this.cfg.devices.filter((d) => d.deviceId !== deviceId);
    void save();
  }

  private async notify(event: keyof NotifyEvents | 'search', payload: AlertPayload, collapseId?: string, only?: DeviceRegistration) {
    const targets = only ? [only] : this.cfg.devices.filter((d) => event !== 'search' && d.events[event]);
    // A Focus filter in the app lets through only the kinds chosen for that Focus.
    payload.aps['filter-criteria'] = event;
    for (const d of targets) {
      const r = await this.sink.alert(d.token, payload, collapseId);
      if (r.gone) this.unregister(d.deviceId);
    }
  }

  private serverName(id: string) { return this.cfg.servers.find((s) => s.id === id)?.name ?? 'Download server'; }

  async finished(h: HistoryItem) {
    if (h.state === 'completed') {
      await this.notify('finished', alert('Download finished', h.name, this.serverName(h.serverId), 'finished'), `done:${h.id}`);
    } else if (h.state === 'failed') {
      await this.notify('failed', alert('Download failed', h.name, h.failMessage || this.serverName(h.serverId), 'failed', 'time-sensitive'), `fail:${h.id}`);
    }
  }

  async snapshot(s: Snapshot) {
    for (const st of s.servers) {
      if (!st.online || st.freeDiskBytes == null) continue;
      const low = st.freeDiskBytes < DISK_LOW_BYTES;
      if (low && !this.lowDisk.has(st.serverId)) {
        this.lowDisk.add(st.serverId);
        const free = `${(st.freeDiskBytes / 1024 ** 3).toFixed(1)} GB free`;
        await this.notify('diskFull', alert('Disk almost full', this.serverName(st.serverId), free, 'disk', 'time-sensitive'), `disk:${st.serverId}`);
      } else if (!low && st.freeDiskBytes > DISK_LOW_BYTES * 1.5) {
        this.lowDisk.delete(st.serverId);
      }
    }
    const busy = s.queue.length > 0;
    if (this.queueBusy && !busy && s.servers.some((x) => x.online)) {
      await this.notify('queueEmpty', alert('All downloads done', 'The queue is empty', undefined, 'queue'), 'queue-empty');
    }
    this.queueBusy = busy;
  }

  // ---------- saved searches ----------

  scheduleSearches(delay = SEARCH_EVERY_MS) {
    if (this.searchTimer) clearTimeout(this.searchTimer);
    this.searchTimer = setTimeout(async () => {
      await this.runSearches().catch(() => {});
      this.scheduleSearches();
    }, delay);
    this.searchTimer.unref?.();
  }

  stop() { if (this.searchTimer) clearTimeout(this.searchTimer); }

  async runSearches(fetcher: typeof fetch = fetch) {
    let changed = false;
    for (const d of this.cfg.devices) {
      for (const s of d.searches) {
        if (!s.indexers.length || this.now() - s.lastCheck < SEARCH_EVERY_MS - 30_000) continue;
        const found = (await Promise.all(s.indexers.map((i) => search(i, s, fetcher).catch(() => [])))).flat();
        const first = s.lastCheck === 0;
        const fresh = found.filter((r) => !s.seen.includes(r.guid));
        s.seen = [...fresh.map((r) => r.guid), ...s.seen].slice(0, SEEN_LIMIT);
        s.lastCheck = this.now();
        changed = true;
        if (first || !fresh.length) continue;
        const body = fresh.length === 1 ? fresh[0]!.title : `${fresh[0]!.title} and ${fresh.length - 1} more`;
        const p = alert(`New for “${s.name}”`, body, undefined, `search:${s.id}`);
        p.search = s.id;
        await this.notify('search', p, `search:${s.id}`, d);
      }
    }
    if (changed) await save();
  }
}

function alert(title: string, body: string, subtitle: string | undefined, thread: string, level?: string): AlertPayload {
  return {
    aps: {
      alert: { title, body, ...(subtitle ? { subtitle } : {}) },
      sound: 'default',
      'thread-id': thread,
      ...(level ? { 'interruption-level': level } : {}),
    },
  };
}

/** Newest releases for a saved search: title and guid from a Newznab RSS answer. */
export async function search(i: { url: string; apiKey: string }, s: WatchedSearch, fetcher: typeof fetch = fetch) {
  const u = new URL(i.url.replace(/\/+$/, '') + (/\/api$/i.test(i.url) ? '' : '/api'));
  u.searchParams.set('t', 'search');
  u.searchParams.set('apikey', i.apiKey);
  if (s.query) u.searchParams.set('q', s.query);
  if (s.categories.length) u.searchParams.set('cat', s.categories.join(','));
  u.searchParams.set('limit', '50');
  const res = await fetcher(u, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`indexer answered ${res.status}`);
  const xml = await res.text();
  const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => m[1]!);
  return items.map((it) => ({
    title: unescape(/<title>([\s\S]*?)<\/title>/.exec(it)?.[1] ?? ''),
    guid: unescape(/<guid[^>]*>([\s\S]*?)<\/guid>/.exec(it)?.[1] ?? /<link>([\s\S]*?)<\/link>/.exec(it)?.[1] ?? ''),
  })).filter((r) => r.guid);
}

function unescape(s: string) {
  return s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').trim();
}
