// Unified, backend-agnostic model shared by the gateway and the web UI.
// Every size is in bytes, every speed in bytes/second, every time in seconds
// (or epoch ms where named *At). Backend quirks stop at the adapter boundary.

export type BackendKind = 'sabnzbd' | 'nzbget';

export type Priority = 'force' | 'high' | 'normal' | 'low';

export type QueueState =
  | 'downloading'
  | 'queued'
  | 'paused'
  | 'fetching'
  | 'postprocessing'
  | 'other';

export type HistoryState = 'completed' | 'failed' | 'postprocessing' | 'other';

export interface ServerConfig {
  id: string;
  name: string;
  kind: BackendKind;
  /** Base URL, e.g. http://192.168.1.10:8080 (SABnzbd) or http://nas:6789 (NZBGet). */
  url: string;
  /** SABnzbd API key. */
  apiKey?: string;
  /** NZBGet ControlUsername / RestrictedUsername. */
  username?: string;
  password?: string;
  enabled: boolean;
  color?: string;
}

/** What the browser sees: credentials never leave the gateway. */
export type PublicServerConfig = Omit<ServerConfig, 'apiKey' | 'password'> & {
  hasApiKey: boolean;
  hasPassword: boolean;
};

export interface QueueItem {
  /** Globally unique: `${serverId}:${nativeId}` */
  id: string;
  nativeId: string;
  serverId: string;
  name: string;
  state: QueueState;
  rawStatus: string;
  category: string;
  priority: Priority;
  sizeBytes: number;
  remainingBytes: number;
  /** 0..1 */
  progress: number;
  etaSec: number | null;
  position: number;
  /** NZBGet health in 0..1, null when unknown. */
  health: number | null;
  /** Free-text post-processing step, if any. */
  detail?: string;
}

export interface HistoryItem {
  id: string;
  nativeId: string;
  serverId: string;
  name: string;
  state: HistoryState;
  rawStatus: string;
  category: string;
  sizeBytes: number;
  completedAt: number | null;
  downloadTimeSec: number | null;
  failMessage?: string;
  path?: string;
}

export interface ServerStatus {
  serverId: string;
  online: boolean;
  error?: string;
  version?: string;
  paused: boolean;
  speedBps: number;
  /** 0 means unlimited. */
  speedLimitBps: number;
  remainingBytes: number;
  etaSec: number | null;
  freeDiskBytes: number | null;
  queueCount: number;
  /** Rolling speed samples (bytes/s), oldest first. */
  speedHistory: number[];
  lastUpdate: number;
}

export interface Snapshot {
  ts: number;
  servers: ServerStatus[];
  queue: QueueItem[];
  history: HistoryItem[];
  categories: Record<string, string[]>;
}

export type MoveTarget = 'top' | 'up' | 'down' | 'bottom';

export interface AddOptions {
  category?: string;
  priority?: Priority;
  paused?: boolean;
  name?: string;
}

/** Commands the UI can send to POST /api/servers/:id/action */
export type Action =
  | { type: 'pauseAll' }
  | { type: 'resumeAll' }
  | { type: 'pause'; ids: string[] }
  | { type: 'resume'; ids: string[] }
  | { type: 'remove'; ids: string[]; deleteFiles?: boolean }
  | { type: 'priority'; id: string; priority: Priority }
  | { type: 'move'; id: string; to: MoveTarget }
  | { type: 'category'; id: string; category: string }
  | { type: 'speedLimit'; bps: number }
  | { type: 'historyRemove'; ids: string[] }
  | { type: 'historyRetry'; id: string }
  | { type: 'addUrl'; url: string; options?: AddOptions };
