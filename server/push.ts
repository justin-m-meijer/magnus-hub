// Delivery of ActivityKit push updates.
//
// Two sinks:
//  - DirectApns: talks HTTP/2 to APNs with a token-based (.p8) key. For the app
//    developer's own hub / development.
//  - RelaySink: forwards to a push relay operated by the app vendor, which holds
//    the .p8 key. This is what a customer's self-hosted hub uses, because the
//    signing key can never ship to customers.
import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { connect, type ClientHttp2Session } from 'node:http2';

export interface LiveActivityPayload {
  aps: {
    timestamp: number;
    event: 'update' | 'end' | 'start';
    'content-state': Record<string, unknown>;
    'stale-date'?: number;
    'dismissal-date'?: number;
    'attributes-type'?: string;
    attributes?: Record<string, unknown>;
    alert?: { title: string; body: string; sound?: string };
  };
}

export interface PushResult { ok: boolean; status: number; reason?: string; /** token is dead, forget it */ gone?: boolean }

/** An ordinary notification: download finished or failed, disk full, saved search hit. */
export interface AlertPayload {
  aps: { alert: { title: string; subtitle?: string; body: string; 'title-loc-key'?: string }; sound?: string; 'thread-id'?: string; 'interruption-level'?: string; 'filter-criteria'?: string };
  [key: string]: unknown;
}

export interface PushSink {
  readonly name: string;
  send(pushToken: string, payload: LiveActivityPayload, priority: 5 | 10): Promise<PushResult>;
  alert(deviceToken: string, payload: AlertPayload, collapseId?: string): Promise<PushResult>;
}

export class DirectApns implements PushSink {
  readonly name = 'apns';
  private key: KeyObject;
  private jwt = '';
  private jwtAt = 0;
  private session: ClientHttp2Session | null = null;
  private host: string;

  constructor(private opts: { keyPath: string; keyId: string; teamId: string; bundleId: string; sandbox: boolean }) {
    this.key = createPrivateKey(readFileSync(opts.keyPath));
    this.host = opts.sandbox ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com';
  }

  /** ES256 provider token; APNs accepts one for up to 60 min, refresh at 50. */
  private token(): string {
    const now = Math.floor(Date.now() / 1000);
    if (this.jwt && now - this.jwtAt < 50 * 60) return this.jwt;
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const input = `${b64({ alg: 'ES256', kid: this.opts.keyId })}.${b64({ iss: this.opts.teamId, iat: now })}`;
    const sig = sign('sha256', Buffer.from(input), { key: this.key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
    this.jwt = `${input}.${sig}`;
    this.jwtAt = now;
    return this.jwt;
  }

  private conn(): ClientHttp2Session {
    if (this.session && !this.session.closed && !this.session.destroyed) return this.session;
    this.session = connect(this.host);
    this.session.on('error', () => { this.session = null; });
    this.session.on('goaway', () => { this.session = null; });
    return this.session;
  }

  send(pushToken: string, payload: LiveActivityPayload, priority: 5 | 10): Promise<PushResult> {
    return this.post('liveactivity', pushToken, payload, priority);
  }

  alert(deviceToken: string, payload: AlertPayload, collapseId?: string): Promise<PushResult> {
    return this.post('alert', deviceToken, payload, 10, collapseId);
  }

  private post(kind: 'liveactivity' | 'alert', pushToken: string, payload: object, priority: 5 | 10, collapseId?: string): Promise<PushResult> {
    return new Promise((resolve) => {
      const body = JSON.stringify(payload);
      const req = this.conn().request({
        ':method': 'POST',
        ':path': `/3/device/${pushToken}`,
        authorization: `bearer ${this.token()}`,
        'apns-topic': kind === 'alert' ? this.opts.bundleId : `${this.opts.bundleId}.push-type.liveactivity`,
        'apns-push-type': kind,
        'apns-priority': String(priority),
        'content-type': 'application/json',
        ...(collapseId ? { 'apns-collapse-id': collapseId.slice(0, 64) } : {}),
      });
      let status = 0;
      let data = '';
      req.on('response', (h) => { status = Number(h[':status']); });
      req.setEncoding('utf8');
      req.on('data', (c) => { data += c; });
      req.on('end', () => {
        let reason: string | undefined;
        try { reason = data ? JSON.parse(data).reason : undefined; } catch { /* empty */ }
        resolve({ ok: status === 200, status, reason, gone: status === 410 || reason === 'BadDeviceToken' });
      });
      req.on('error', (e) => resolve({ ok: false, status: 0, reason: e.message }));
      req.end(body);
    });
  }
}

/**
 * Request and response match the relay Worker (relay/src/index.ts):
 * POST {url}/v1/live-activity, Bearer relayKey, body {pushToken, priority, payload}
 * -> {ok, status, reason?, gone?}
 */
export class RelaySink implements PushSink {
  readonly name = 'relay';
  constructor(readonly url: string, private key: string) {}
  send(pushToken: string, payload: LiveActivityPayload, priority: 5 | 10): Promise<PushResult> {
    return this.post('/v1/live-activity', { pushToken, priority, payload });
  }

  alert(deviceToken: string, payload: AlertPayload, collapseId?: string): Promise<PushResult> {
    return this.post('/v1/alert', { pushToken: deviceToken, priority: 10, payload, collapseId });
  }

  private async post(path: string, body: object): Promise<PushResult> {
    try {
      const res = await fetch(`${this.url.replace(/\/+$/, '')}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.key}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      const j = (await res.json().catch(() => ({}))) as Partial<PushResult>;
      return { ok: res.ok, status: res.status, reason: j.reason, gone: j.gone ?? res.status === 410 };
    } catch (e) {
      return { ok: false, status: 0, reason: (e as Error).message };
    }
  }
}

/** Logs instead of sending. Used when nothing is configured, and in tests. */
export class MemorySink implements PushSink {
  readonly name = 'memory';
  sent: { pushToken: string; payload: LiveActivityPayload; priority: number }[] = [];
  async send(pushToken: string, payload: LiveActivityPayload, priority: 5 | 10): Promise<PushResult> {
    this.sent.push({ pushToken, payload, priority });
    return { ok: true, status: 200 };
  }
  alerts: { deviceToken: string; payload: AlertPayload; collapseId?: string }[] = [];
  async alert(deviceToken: string, payload: AlertPayload, collapseId?: string): Promise<PushResult> {
    this.alerts.push({ deviceToken, payload, collapseId });
    return { ok: true, status: 200 };
  }
}

/** Lets the sink change at runtime, when the app hands the hub a relay key. */
export class SwitchableSink implements PushSink {
  constructor(public current: PushSink) {}
  get name() { return this.current.name; }
  send(pushToken: string, payload: LiveActivityPayload, priority: 5 | 10) { return this.current.send(pushToken, payload, priority); }
  alert(deviceToken: string, payload: AlertPayload, collapseId?: string) { return this.current.alert(deviceToken, payload, collapseId); }
}

/** Environment first, then a relay stored in the hub's config, else memory. */
export function sinkFromEnv(stored?: { url: string; key: string }): PushSink {
  const e = process.env;
  if (e.MAGNUS_RELAY_URL && e.MAGNUS_RELAY_KEY) return new RelaySink(e.MAGNUS_RELAY_URL, e.MAGNUS_RELAY_KEY);
  if (e.APNS_KEY_PATH && e.APNS_KEY_ID && e.APNS_TEAM_ID && e.APNS_BUNDLE_ID) {
    return new DirectApns({
      keyPath: e.APNS_KEY_PATH, keyId: e.APNS_KEY_ID, teamId: e.APNS_TEAM_ID, bundleId: e.APNS_BUNDLE_ID,
      sandbox: e.APNS_SANDBOX !== '0',
    });
  }
  if (stored?.url && stored.key) return new RelaySink(stored.url, stored.key);
  return new MemorySink();
}
