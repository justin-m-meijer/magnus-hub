import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { streamSSE } from 'hono/streaming';
import { timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { Action, AddOptions, Priority, ServerConfig } from '../shared/types.ts';
import { BackendError } from './adapters/adapter.ts';
import { createAdapter, Hub } from './hub.ts';
import { load, mergeServer, newServer, save, toPublic } from './config.ts';
import { LiveActivityManager, type RegistrationRequest } from './live-activities.ts';
import { Notifier } from './notifications.ts';
import { AutoCart } from './autocart.ts';
import { sinkFromEnv, SwitchableSink } from './push.ts';

const PORT = Number(process.env.MAGNUS_PORT ?? 7676);
const HOST = process.env.MAGNUS_HOST ?? '127.0.0.1';
const VERSION = '0.2.0';

const cfg = await load();

if (process.env.MAGNUS_DEMO === '1' && cfg.servers.length === 0) {
  cfg.servers.push(
    newServer({ kind: 'sabnzbd', name: 'SAB (mock)', url: 'http://127.0.0.1:18080', apiKey: 'mock-sab-key' }, 0),
    newServer({ kind: 'nzbget', name: 'NZBGet (mock)', url: 'http://127.0.0.1:16789', username: 'nzbget', password: 'tegbzn6789' }, 1),
  );
  await save();
}

const hub = new Hub();
hub.setServers(cfg.servers);
const sink = new SwitchableSink(sinkFromEnv(cfg.relay));
const envSink = !!(process.env.MAGNUS_RELAY_URL || process.env.APNS_KEY_PATH);
const activities = new LiveActivityManager(hub, cfg, sink);
const notifier = new Notifier(hub, cfg, sink);
notifier.scheduleSearches(30_000);
const autocart = new AutoCart(cfg, sink, () => hub.snapshot());
autocart.schedule(45_000);

const app = new Hono();

// ---------- auth: one bearer token (also accepted as ?token= for EventSource) ----------
function tokenOk(given: string | undefined): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(cfg.token);
  return a.length === b.length && timingSafeEqual(a, b);
}

app.get('/api/health', (c) => c.json({ ok: true, version: VERSION, push: sink.name }));

app.use('/api/*', async (c, next) => {
  const h = c.req.header('authorization');
  const given = h?.startsWith('Bearer ') ? h.slice(7) : c.req.query('token');
  if (!tokenOk(given)) return c.json({ error: 'unauthorized' }, 401);
  await next();
});

app.onError((err, c) => c.json({ error: err.message }, err instanceof BackendError ? 502 : 400));

// ---------- live state ----------
app.get('/api/snapshot', (c) => c.json(hub.snapshot()));

app.get('/api/events', (c) =>
  streamSSE(c, async (stream) => {
    const unwatch = hub.watch();
    const send = (s: unknown) => stream.writeSSE({ event: 'snapshot', data: JSON.stringify(s) }).catch(() => {});
    const onFinished = (h: unknown) => stream.writeSSE({ event: 'finished', data: JSON.stringify(h) }).catch(() => {});
    hub.on('snapshot', send);
    hub.on('finished', onFinished);
    await send(hub.snapshot());
    let open = true;
    stream.onAbort(() => { open = false; });
    while (open) {
      await stream.sleep(25_000);
      if (open) await stream.writeSSE({ event: 'ping', data: '' }).catch(() => { open = false; });
    }
    hub.off('snapshot', send);
    hub.off('finished', onFinished);
    unwatch();
  }),
);

// ---------- servers ----------
app.get('/api/servers', (c) => c.json(cfg.servers.map(toPublic)));

app.post('/api/servers', async (c) => {
  const body = (await c.req.json()) as Partial<ServerConfig>;
  let s: ServerConfig;
  try { s = newServer(body, cfg.servers.length); } catch (e) { return c.json({ error: (e as Error).message }, 400); }
  cfg.servers.push(s);
  await save();
  hub.setServers(cfg.servers);
  return c.json(toPublic(s), 201);
});

app.patch('/api/servers/:id', async (c) => {
  const i = cfg.servers.findIndex((s) => s.id === c.req.param('id'));
  if (i < 0) return c.json({ error: 'not found' }, 404);
  cfg.servers[i] = mergeServer(cfg.servers[i]!, await c.req.json());
  await save();
  hub.setServers(cfg.servers);
  return c.json(toPublic(cfg.servers[i]!));
});

app.delete('/api/servers/:id', async (c) => {
  cfg.servers = cfg.servers.filter((s) => s.id !== c.req.param('id'));
  await save();
  hub.setServers(cfg.servers);
  return c.body(null, 204);
});

/** Test a connection before saving. If id is given, stored secrets fill blanks. */
app.post('/api/servers/test', async (c) => {
  const body = (await c.req.json()) as Partial<ServerConfig> & { id?: string };
  const stored = body.id ? cfg.servers.find((s) => s.id === body.id) : undefined;
  let candidate: ServerConfig;
  try { candidate = stored ? mergeServer(stored, body) : newServer(body, 0); } catch (e) { return c.json({ ok: false, error: (e as Error).message }, 400); }
  try {
    const version = await createAdapter(candidate).version();
    return c.json({ ok: true, version });
  } catch (e) {
    return c.json({ ok: false, error: (e as Error).message });
  }
});

app.post('/api/servers/:id/action', async (c) => {
  const action = (await c.req.json()) as Action;
  await hub.run(c.req.param('id'), action);
  return c.json({ ok: true });
});

app.post('/api/servers/:id/upload', bodyLimit({ maxSize: 50 * 1024 * 1024 }), async (c) => {
  const form = await c.req.formData();
  const file = form.get('file');
  if (!(file instanceof File)) return c.json({ error: 'file field missing' }, 400);
  const opts: AddOptions = {
    category: (form.get('category') as string) || undefined,
    priority: ((form.get('priority') as string) || undefined) as Priority | undefined,
    paused: form.get('paused') === 'true',
  };
  await hub.addFile(c.req.param('id'), file.name, new Uint8Array(await file.arrayBuffer()), opts);
  return c.json({ ok: true });
});

// ---------- Live Activities ----------
// Body: {activityId, pushToken, serverUrl, kind, nativeId} from the app (it doesn't know the
// hub's server ids), or {activityId, pushToken, itemId} with a hub item id or "*".
app.post('/api/live-activities', async (c) => {
  const b = await c.req.json<RegistrationRequest>();
  try {
    const reg = await activities.register(b);
    return c.json({ ok: true, itemId: reg.itemId, sink: sink.name }, 201);
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
});

app.delete('/api/live-activities/:activityId', async (c) => {
  await activities.unregister(c.req.param('activityId'));
  return c.body(null, 204);
});

// ---------- notifications (Pro) ----------
// Body: {token, events: {finished, failed, diskFull, queueEmpty}, searches: [{id, name, query, categories, indexers}]}
app.put('/api/devices/:deviceId', async (c) => {
  try {
    const reg = notifier.register({ ...(await c.req.json()), deviceId: c.req.param('deviceId') });
    return c.json({ ok: true, events: reg.events, searches: reg.searches.length, sink: sink.name });
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
});

app.delete('/api/devices/:deviceId', (c) => {
  notifier.unregister(c.req.param('deviceId'));
  return c.body(null, 204);
});

// ---------- automatic cart (Magnus Pro, 1.3) ----------
// Body: {token?, searches: [{id, name, query, categories, indexers: [{id, name, url, apiKey}], filter}], cart: [{key, title}], seen?: [key]}
app.put('/api/autocart/:deviceId', async (c) => {
  try {
    const d = autocart.sync(c.req.param('deviceId'), await c.req.json());
    return c.json({ ok: true, searches: d.searches.length, pending: d.pending.length, push: !!d.token && sink.name !== 'memory' });
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
});

app.get('/api/autocart/:deviceId/pending', (c) => c.json({ pending: autocart.pending(c.req.param('deviceId')) }));

app.post('/api/autocart/:deviceId/ack', async (c) => {
  const b: any = await c.req.json().catch(() => ({}));
  autocart.ack(c.req.param('deviceId'), Array.isArray(b?.keys) ? b.keys : []);
  return c.body(null, 204);
});

app.delete('/api/autocart/:deviceId', (c) => {
  autocart.unregister(c.req.param('deviceId'));
  return c.body(null, 204);
});

// ---------- push relay (set by the app after a purchase) ----------
app.get('/api/relay', (c) => c.json({ sink: sink.name, url: cfg.relay?.url ?? null, fromEnvironment: envSink }));

app.put('/api/relay', async (c) => {
  const b = await c.req.json<{ url?: string; key?: string }>();
  if (!b.url || !/^https?:\/\//i.test(b.url) || !b.key) return c.json({ error: 'url (http/https) and key are required' }, 400);
  cfg.relay = { url: b.url.replace(/\/+$/, ''), key: b.key };
  await save();
  if (!envSink) sink.current = sinkFromEnv(cfg.relay);
  return c.json({ ok: true, sink: sink.name });
});

app.delete('/api/relay', async (c) => {
  delete cfg.relay;
  await save();
  if (!envSink) sink.current = sinkFromEnv();
  return c.body(null, 204);
});

// ---------- web UI (built SPA) ----------
const webRoot = process.env.MAGNUS_WEB ?? './dist/web';
if (existsSync(webRoot)) {
  app.use('/*', serveStatic({ root: webRoot }));
  app.get('*', serveStatic({ root: webRoot, path: 'index.html' }));
}

hub.start();
serve({ fetch: app.fetch, port: PORT, hostname: HOST }, (info) => {
  console.log(`NZB Magnus hub ${VERSION} on http://${info.address}:${info.port}`);
  console.log(`  servers: ${cfg.servers.length}, push sink: ${sink.name}`);
  console.log(`  API token: ${cfg.token}`);
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => { hub.stop(); notifier.stop(); autocart.stop(); process.exit(0); });
