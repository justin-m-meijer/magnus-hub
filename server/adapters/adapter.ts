import type {
  AddOptions,
  HistoryItem,
  MoveTarget,
  Priority,
  QueueItem,
  ServerConfig,
} from '../../shared/types.ts';

export interface LiveState {
  version?: string;
  paused: boolean;
  speedBps: number;
  speedLimitBps: number;
  remainingBytes: number;
  freeDiskBytes: number | null;
  queue: QueueItem[];
}

/**
 * One adapter per backend. Ids passed in are *native* ids (no server prefix).
 * Each method throws BackendError on failure; the hub turns that into status.
 */
export interface Adapter {
  readonly config: ServerConfig;
  live(): Promise<LiveState>;
  history(limit: number): Promise<HistoryItem[]>;
  categories(): Promise<string[]>;
  version(): Promise<string>;

  pauseAll(): Promise<void>;
  resumeAll(): Promise<void>;
  pause(ids: string[]): Promise<void>;
  resume(ids: string[]): Promise<void>;
  remove(ids: string[], deleteFiles: boolean): Promise<void>;
  setPriority(id: string, p: Priority): Promise<void>;
  move(id: string, to: MoveTarget): Promise<void>;
  setCategory(id: string, category: string): Promise<void>;
  setSpeedLimit(bps: number): Promise<void>;
  historyRemove(ids: string[]): Promise<void>;
  historyRetry(id: string): Promise<void>;
  addUrl(url: string, opts: AddOptions): Promise<void>;
  addFile(filename: string, data: Uint8Array, opts: AddOptions): Promise<void>;
}

export class BackendError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = 'BackendError';
  }
}

export const TIMEOUT_MS = 8000;

export async function request(url: string, init: RequestInit = {}): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    const err = e as Error & { cause?: { code?: string } };
    const code = err.cause?.code;
    if (err.name === 'TimeoutError') throw new BackendError('Timed out');
    throw new BackendError(code ? `Unreachable (${code})` : `Unreachable: ${err.message}`);
  }
  if (res.status === 401 || res.status === 403) throw new BackendError('Authentication failed', res.status);
  if (!res.ok) throw new BackendError(`HTTP ${res.status}`, res.status);
  return res;
}

export function trimUrl(u: string): string {
  return u.trim().replace(/\/+$/, '');
}
