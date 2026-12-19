import { EventEmitter } from 'node:events';
import type { Action, HistoryItem, QueueItem, ServerConfig, ServerStatus, Snapshot } from '../shared/types.ts';
import type { Adapter } from './adapters/adapter.ts';
import { NzbgetAdapter } from './adapters/nzbget.ts';
import { SabnzbdAdapter } from './adapters/sabnzbd.ts';

const SPEED_SAMPLES = 90;
const HISTORY_LIMIT = 60;

export function createAdapter(cfg: ServerConfig): Adapter {
  return cfg.kind === 'sabnzbd' ? new SabnzbdAdapter(cfg) : new NzbgetAdapter(cfg);
}

interface Slot {
  adapter: Adapter;
  status: ServerStatus;
  queue: QueueItem[];
  history: HistoryItem[];
  categories: string[];
  lastHistoryAt: number;
  lastCategoriesAt: number;
  inFlight: boolean;
}

/**
 * Polls every enabled server, keeps a unified snapshot and emits:
 *  - 'snapshot' (Snapshot) after each poll round
 *  - 'finished' (HistoryItem) when a job lands in history as completed/failed
 * Polling is fast while someone is watching (SSE clients or live activities)
 * and slow otherwise, so an idle hub costs nearly nothing.
 */
export class Hub extends EventEmitter {
  private slots = new Map<string, Slot>();
  private timer: NodeJS.Timeout | null = null;
  private watchers = 0;
  private knownHistory = new Set<string>();
  private primed = new Set<string>();
  activeIntervalMs = Number(process.env.MAGNUS_POLL_MS ?? 1500);
  idleIntervalMs = Number(process.env.MAGNUS_IDLE_POLL_MS ?? 15000);
  /** Extra reasons to poll fast, e.g. live activities registered. */
  keepFast: () => boolean = () => false;

  setServers(servers: ServerConfig[]) {
    const wanted = new Set(servers.filter((s) => s.enabled).map((s) => s.id));
    for (const id of this.slots.keys()) if (!wanted.has(id)) this.slots.delete(id);
    for (const cfg of servers) {
      if (!cfg.enabled) continue;
      const prev = this.slots.get(cfg.id);
      if (prev && JSON.stringify(prev.adapter.config) === JSON.stringify(cfg)) continue;
      this.slots.set(cfg.id, {
        adapter: createAdapter(cfg),
        status: emptyStatus(cfg.id),
        queue: [], history: [], categories: [],
        lastHistoryAt: 0, lastCategoriesAt: 0, inFlight: false,
      });
      this.primed.delete(cfg.id);
    }
    this.kick();
  }

  adapter(serverId: string): Adapter | undefined {
    return this.slots.get(serverId)?.adapter;
  }

  watch(): () => void {
    this.watchers++;
    this.kick();
    return () => { this.watchers = Math.max(0, this.watchers - 1); };
  }

  start() { this.kick(); }
  stop() { if (this.timer) clearTimeout(this.timer); this.timer = null; }

  /** Poll now and reschedule. */
  kick() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.tick(), 0);
  }

  private async tick() {
    await Promise.all([...this.slots.values()].map((s) => this.pollSlot(s)));
    this.emit('snapshot', this.snapshot());
    const fast = this.watchers > 0 || this.keepFast();
    this.timer = setTimeout(() => this.tick(), fast ? this.activeIntervalMs : this.idleIntervalMs);
  }

  private async pollSlot(slot: Slot, forceHistory = false) {
    if (slot.inFlight) return;
    slot.inFlight = true;
    const id = slot.adapter.config.id;
    const now = Date.now();
    try {
      const live = await slot.adapter.live();
      slot.queue = live.queue;
      const st = slot.status;
      st.online = true;
      st.error = undefined;
      st.version = live.version ?? st.version;
      st.paused = live.paused;
      st.speedBps = live.speedBps;
      st.speedLimitBps = live.speedLimitBps;
      st.remainingBytes = live.remainingBytes;
      st.freeDiskBytes = live.freeDiskBytes;
      st.queueCount = live.queue.length;
      st.etaSec = live.speedBps > 0 && !live.paused ? Math.round(live.remainingBytes / live.speedBps) : null;
      st.speedHistory.push(live.speedBps);
      if (st.speedHistory.length > SPEED_SAMPLES) st.speedHistory.splice(0, st.speedHistory.length - SPEED_SAMPLES);
      st.lastUpdate = now;

      if (forceHistory || now - slot.lastHistoryAt > 5000) {
        slot.history = await slot.adapter.history(HISTORY_LIMIT);
        slot.lastHistoryAt = now;
        this.detectFinished(id, slot.history);
      }
      if (now - slot.lastCategoriesAt > 300_000) {
        slot.categories = await slot.adapter.categories().catch(() => slot.categories);
        slot.lastCategoriesAt = now;
      }
    } catch (e) {
      slot.status.online = false;
      slot.status.error = (e as Error).message;
      slot.status.speedBps = 0;
      slot.status.speedHistory.push(0);
      if (slot.status.speedHistory.length > SPEED_SAMPLES) slot.status.speedHistory.shift();
    } finally {
      slot.inFlight = false;
    }
  }

  private detectFinished(serverId: string, history: HistoryItem[]) {
    const first = !this.primed.has(serverId);
    for (const h of history) {
      if (h.state !== 'completed' && h.state !== 'failed') continue;
      if (this.knownHistory.has(h.id)) continue;
      this.knownHistory.add(h.id);
      if (!first) this.emit('finished', h);
    }
    this.primed.add(serverId);
  }

  snapshot(): Snapshot {
    const servers: ServerStatus[] = [];
    const queue: QueueItem[] = [];
    const history: HistoryItem[] = [];
    const categories: Record<string, string[]> = {};
    for (const [id, s] of this.slots) {
      servers.push({ ...s.status, speedHistory: [...s.status.speedHistory] });
      queue.push(...s.queue);
      history.push(...s.history);
      categories[id] = s.categories;
    }
    history.sort((a, b) => (b.completedAt ?? Infinity) - (a.completedAt ?? Infinity));
    return { ts: Date.now(), servers, queue, history, categories };
  }

  async run(serverId: string, action: Action): Promise<void> {
    const slot = this.slots.get(serverId);
    if (!slot) throw new Error(`Unknown or disabled server ${serverId}`);
    const a = slot.adapter;
    const native = (ids: string[]) => ids.map((i) => (i.startsWith(`${serverId}:`) ? i.slice(serverId.length + 1) : i));
    const one = (i: string) => native([i])[0]!;
    switch (action.type) {
      case 'pauseAll': await a.pauseAll(); break;
      case 'resumeAll': await a.resumeAll(); break;
      case 'pause': await a.pause(native(action.ids)); break;
      case 'resume': await a.resume(native(action.ids)); break;
      case 'remove': await a.remove(native(action.ids), !!action.deleteFiles); break;
      case 'priority': await a.setPriority(one(action.id), action.priority); break;
      case 'move': await a.move(one(action.id), action.to); break;
      case 'category': await a.setCategory(one(action.id), action.category); break;
      case 'speedLimit': await a.setSpeedLimit(Math.max(0, Number(action.bps) || 0)); break;
      case 'historyRemove': await a.historyRemove(native(action.ids)); break;
      case 'historyRetry': await a.historyRetry(one(action.id)); break;
      case 'addUrl': await a.addUrl(action.url, action.options ?? {}); break;
      default: throw new Error(`Unknown action ${(action as { type: string }).type}`);
    }
    await this.refresh(serverId);
  }

  async addFile(serverId: string, filename: string, data: Uint8Array, opts: Parameters<Adapter['addFile']>[2]) {
    const slot = this.slots.get(serverId);
    if (!slot) throw new Error(`Unknown or disabled server ${serverId}`);
    await slot.adapter.addFile(filename, data, opts);
    await this.refresh(serverId);
  }

  /** Re-poll one server right after a command so clients see the effect immediately. */
  private async refresh(serverId: string) {
    const slot = this.slots.get(serverId);
    if (!slot) return;
    await this.pollSlot(slot, true);
    this.emit('snapshot', this.snapshot());
  }
}

function emptyStatus(serverId: string): ServerStatus {
  return {
    serverId, online: false, paused: false, speedBps: 0, speedLimitBps: 0, remainingBytes: 0,
    etaSec: null, freeDiskBytes: null, queueCount: 0, speedHistory: [], lastUpdate: 0,
  };
}
