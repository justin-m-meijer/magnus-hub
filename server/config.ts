import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { PublicServerConfig, ServerConfig } from '../shared/types.ts';

export interface ActivityRegistration {
  /** Live Activity id from ActivityKit (Activity.id) */
  activityId: string;
  /** Hex APNs push token for this activity (Activity.pushTokenUpdates) */
  pushToken: string;
  /** Unified queue item id this activity tracks, or "*" for the whole queue */
  itemId: string;
  createdAt: number;
}

export interface StoredConfig {
  token: string;
  servers: ServerConfig[];
  activities: ActivityRegistration[];
  /** Push relay the app registered after a purchase (MAGNUS_RELAY_* in the environment win). */
  relay?: { url: string; key: string };
  /** push-to-start tokens (iOS 17.2+), keyed by device id */
  startTokens: Record<string, string>;
  /** Phones that want notifications, keyed by device id (Pro: they go through the relay). */
  devices: DeviceRegistration[];
  /** The automatic cart per phone (autocart.ts). */
  autocart?: Record<string, import('./autocart.ts').AutoCartDevice>;
}

export interface NotifyEvents { finished: boolean; failed: boolean; diskFull: boolean; queueEmpty: boolean }

export interface WatchedSearch {
  id: string;
  name: string;
  query: string;
  categories: number[];
  /** Newznab indexers to ask: the app sends them along, the hub keeps no other copy. */
  indexers: { name: string; url: string; apiKey: string }[];
  /** Release guids already seen, so only new ones notify. */
  seen: string[];
  lastCheck: number;
}

export interface DeviceRegistration {
  deviceId: string;
  /** Hex APNs device token. */
  token: string;
  events: NotifyEvents;
  searches: WatchedSearch[];
  updatedAt: number;
}

const file = resolve(process.env.MAGNUS_DATA ?? './data', 'config.json');

let cache: StoredConfig | null = null;
let writing: Promise<void> = Promise.resolve();

export async function load(): Promise<StoredConfig> {
  if (cache) return cache;
  try {
    cache = JSON.parse(await readFile(file, 'utf8')) as StoredConfig;
    cache.activities ??= [];
    cache.startTokens ??= {};
    cache.servers ??= [];
    cache.devices ??= [];
    cache.autocart ??= {};
  } catch {
    cache = { token: process.env.MAGNUS_TOKEN || randomBytes(24).toString('base64url'), servers: [], activities: [], startTokens: {}, devices: [] };
    await save();
  }
  if (process.env.MAGNUS_TOKEN) cache.token = process.env.MAGNUS_TOKEN;
  return cache;
}

/** Atomic write (tmp + rename), serialized, mode 0600: the file holds API keys. */
export function save(): Promise<void> {
  writing = writing.then(async () => {
    if (!cache) return;
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(cache, null, 2), { mode: 0o600 });
    await rename(tmp, file);
  });
  return writing;
}

export function toPublic(s: ServerConfig): PublicServerConfig {
  const { apiKey, password, ...rest } = s;
  return { ...rest, hasApiKey: !!apiKey, hasPassword: !!password };
}

const PALETTE = ['#7c5cff', '#18c29c', '#ff8a3d', '#3da5ff', '#ff4f8b', '#c6d33b'];

export function newServer(input: Partial<ServerConfig>, index: number): ServerConfig {
  if (input.kind !== 'sabnzbd' && input.kind !== 'nzbget') throw new Error('kind must be sabnzbd or nzbget');
  if (!input.url || !/^https?:\/\//i.test(input.url)) throw new Error('url must start with http:// or https://');
  return {
    id: randomUUID().slice(0, 8),
    name: input.name?.trim() || (input.kind === 'sabnzbd' ? 'SABnzbd' : 'NZBGet'),
    kind: input.kind,
    url: input.url.trim(),
    apiKey: input.apiKey?.trim() || undefined,
    username: input.username?.trim() || undefined,
    password: input.password || undefined,
    enabled: input.enabled ?? true,
    color: input.color ?? PALETTE[index % PALETTE.length],
  };
}

/** Merge an update; empty-string secrets mean "keep the stored one". */
export function mergeServer(cur: ServerConfig, patch: Partial<ServerConfig>): ServerConfig {
  const next: ServerConfig = { ...cur };
  for (const k of ['name', 'url', 'username', 'color'] as const) if (patch[k] !== undefined) next[k] = patch[k]!.trim() || undefined as any;
  if (patch.enabled !== undefined) next.enabled = !!patch.enabled;
  if (patch.apiKey) next.apiKey = patch.apiKey.trim();
  if (patch.password) next.password = patch.password;
  if (!next.name) next.name = cur.name;
  if (!next.url) next.url = cur.url;
  return next;
}
