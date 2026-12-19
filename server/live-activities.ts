// Turns hub snapshots into ActivityKit push updates, within Apple's budget.
//
// Content state shape must stay in sync with DownloadActivityAttributes.ContentState
// in the iOS widget extension (Codable, camelCase keys).
import type { BackendKind, QueueItem, ServerConfig, Snapshot } from '../shared/types.ts';
import { type ActivityRegistration, save, type StoredConfig } from './config.ts';
import type { Hub } from './hub.ts';
import type { LiveActivityPayload, PushSink } from './push.ts';

export interface ActivityContentState {
  title: string;
  subtitle: string;
  progress: number;
  speedBps: number;
  etaSec: number | null;
  state: string;
  remainingBytes: number;
  itemCount: number;
}

/** Min seconds between low-priority updates per activity. */
const MIN_INTERVAL_S = Number(process.env.MAGNUS_LA_INTERVAL_S ?? 10);
/** Max lifetime of a Live Activity on iOS is 8 h active; end ours a bit earlier. */
const MAX_AGE_MS = 7.5 * 3600 * 1000;

export function contentFor(reg: ActivityRegistration, snap: Snapshot): ActivityContentState | null {
  if (reg.itemId === '*') {
    // Everything paused one by one still counts, so pausing it all does not end the activity.
    // Paused itself or held by a paused server.
    const held = new Set(snap.servers.filter((s) => s.paused).map((s) => s.serverId));
    const running = snap.queue.filter((q) => q.state !== 'paused' && !held.has(q.serverId));
    const active = running.length ? running : snap.queue;
    if (!active.length) return null;
    const size = active.reduce((a, q) => a + q.sizeBytes, 0);
    const left = active.reduce((a, q) => a + q.remainingBytes, 0);
    const speed = running.length ? snap.servers.reduce((a, s) => a + s.speedBps, 0) : 0;
    const lead = active.find((q) => q.state === 'downloading') ?? active[0]!;
    return {
      title: active.length === 1 ? lead.name : `${active.length} downloads`,
      subtitle: lead.name,
      progress: size > 0 ? round(1 - left / size) : 0,
      speedBps: Math.round(speed),
      etaSec: speed > 0 ? Math.round(left / speed) : null,
      state: running.length ? lead.state : 'paused',
      remainingBytes: left,
      itemCount: active.length,
    };
  }
  const item = snap.queue.find((q) => q.id === reg.itemId);
  if (!item) {
    // SABnzbd moves jobs to history while it verifies/unpacks: keep the activity alive.
    const h = snap.history.find((x) => x.id === reg.itemId && x.state === 'postprocessing');
    if (!h) return null;
    return { title: h.name, subtitle: h.rawStatus, progress: 1, speedBps: 0, etaSec: null, state: 'postprocessing', remainingBytes: 0, itemCount: 1 };
  }
  const server = snap.servers.find((s) => s.serverId === item.serverId);
  return {
    title: item.name,
    subtitle: item.detail ?? item.category,
    progress: round(item.progress),
    speedBps: item.state === 'downloading' ? Math.round(server?.speedBps ?? 0) : 0,
    etaSec: item.etaSec,
    // A paused server holds its items too, whatever their own state says.
    state: server?.paused && item.state !== 'postprocessing' ? 'paused' : item.state,
    remainingBytes: item.remainingBytes,
    itemCount: 1,
  };
}

const round = (n: number) => Math.round(n * 1000) / 1000;

/** What the app sends: it knows its servers by URL, not by the hub's ids. */
export interface RegistrationRequest {
  activityId: string;
  pushToken: string;
  /** Hub item id ("serverId:nativeId") or "*". Optional when serverUrl/kind/nativeId are given. */
  itemId?: string;
  serverUrl?: string;
  kind?: BackendKind;
  /** Job id as the download server knows it, or "*" for the whole queue. */
  nativeId?: string;
}

/** Same server, however it was typed: case, default port and trailing slashes don't count. */
export function normalizeUrl(raw: string): string {
  let s = raw.trim();
  if (!/^[a-z]+:\/\//i.test(s)) s = `http://${s}`;
  try {
    const u = new URL(s);
    const path = u.pathname.replace(/\/+$/, '');
    return `${u.protocol}//${u.host}${path}`.toLowerCase();
  } catch {
    return s.replace(/\/+$/, '').toLowerCase();
  }
}

/** Turns the app's view of an item into the hub's item id. */
export function resolveItemId(req: RegistrationRequest, servers: ServerConfig[]): string {
  if (req.itemId === '*' || req.nativeId === '*') return '*';
  if (req.serverUrl && req.kind && req.nativeId) {
    const want = normalizeUrl(req.serverUrl);
    const server = servers.find((s) => s.enabled && s.kind === req.kind && normalizeUrl(s.url) === want);
    if (!server) throw new Error(`The hub has no ${req.kind} server at ${req.serverUrl}`);
    return `${server.id}:${req.nativeId}`;
  }
  if (req.itemId) return req.itemId;
  throw new Error('itemId, or serverUrl + kind + nativeId, is required');
}

export class LiveActivityManager {
  private last = new Map<string, { at: number; state: string; progressBucket: number }>();

  constructor(private hub: Hub, private cfg: StoredConfig, private sink: PushSink) {
    hub.keepFast = () => this.cfg.activities.length > 0;
    hub.on('snapshot', (s: Snapshot) => { void this.onSnapshot(s); });
  }

  get count() { return this.cfg.activities.length; }

  async register(req: RegistrationRequest): Promise<ActivityRegistration> {
    if (!req.activityId) throw new Error('activityId is required');
    if (!/^[0-9a-f]{16,}$/i.test(req.pushToken ?? '')) throw new Error('pushToken must be hex');
    const reg = { activityId: req.activityId, pushToken: req.pushToken, itemId: resolveItemId(req, this.cfg.servers) };
    this.cfg.activities = this.cfg.activities.filter((a) => a.activityId !== reg.activityId);
    const stored = { ...reg, createdAt: Date.now() };
    this.cfg.activities.push(stored);
    await save();
    this.hub.kick();
    return stored;
  }

  async unregister(activityId: string) {
    this.cfg.activities = this.cfg.activities.filter((a) => a.activityId !== activityId);
    this.last.delete(activityId);
    await save();
  }

  private async onSnapshot(snap: Snapshot) {
    if (!this.cfg.activities.length) return;
    const now = Date.now();
    const dead: string[] = [];
    await Promise.all(this.cfg.activities.map(async (reg) => {
      const state = contentFor(reg, snap);
      const ts = Math.floor(now / 1000);
      const tooOld = now - reg.createdAt > MAX_AGE_MS;
      if (!state || tooOld) {
        // Finished (left the queue) or aged out: end it with a final state.
        const fin = finishedState(reg, snap);
        const r = await this.sink.send(reg.pushToken, {
          aps: {
            timestamp: ts, event: 'end', 'content-state': fin as unknown as Record<string, unknown>,
            'dismissal-date': ts + 15 * 60,
            alert: fin ? { title: fin.state === 'failed' ? 'Download failed' : 'Download complete', body: fin.title } : undefined,
          },
        } as LiveActivityPayload, 10);
        if (r.ok || r.gone) dead.push(reg.activityId);
        return;
      }
      const prev = this.last.get(reg.activityId);
      const bucket = Math.floor(state.progress * 20); // 5% steps
      const stateChanged = !prev || prev.state !== state.state;
      const due = !prev || (now - prev.at) / 1000 >= MIN_INTERVAL_S;
      if (!stateChanged && !(due && bucket !== prev!.progressBucket) && !(due && (now - prev!.at) > 60_000)) return;
      const payload: LiveActivityPayload = {
        aps: { timestamp: ts, event: 'update', 'content-state': state as unknown as Record<string, unknown>, 'stale-date': ts + 120 },
      };
      const r = await this.sink.send(reg.pushToken, payload, stateChanged ? 10 : 5);
      if (r.gone) dead.push(reg.activityId);
      else if (r.ok) this.last.set(reg.activityId, { at: now, state: state.state, progressBucket: bucket });
    }));
    if (dead.length) {
      this.cfg.activities = this.cfg.activities.filter((a) => !dead.includes(a.activityId));
      for (const d of dead) this.last.delete(d);
      await save();
    }
  }
}

function finishedState(reg: ActivityRegistration, snap: Snapshot): ActivityContentState | null {
  if (reg.itemId === '*') {
    return { title: 'All downloads done', subtitle: '', progress: 1, speedBps: 0, etaSec: 0, state: 'completed', remainingBytes: 0, itemCount: 0 };
  }
  const h = snap.history.find((x) => x.id === reg.itemId);
  return {
    title: h?.name ?? 'Download finished', subtitle: h?.category ?? '', progress: 1, speedBps: 0, etaSec: 0,
    state: h?.state ?? 'completed', remainingBytes: 0, itemCount: 1,
  };
}

export type { QueueItem };
