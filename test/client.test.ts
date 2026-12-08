import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { API_ERROR_CODES, ApiError, ConnectionError, PurpleumeClient, PurpleumeError, VERSION, ValidationError, isKnownApiErrorCode } from '../src/index.js';
import type { ClientOptions, Region, RequestOptions } from '../src/index.js';
import { API_SECRET, KEY_ID, errorBody, here, startStub, tick } from './helpers.js';
import type { Reply, Stub } from './helpers.js';

const stubs: Stub[] = [];

async function setup(replies: Reply[], options: Partial<ClientOptions> = {}): Promise<{ stub: Stub; client: PurpleumeClient }> {
  const stub = await startStub(...replies);
  stubs.push(stub);
  return { stub, client: new PurpleumeClient({ apiSecret: API_SECRET, baseUrl: stub.url, ...options }) };
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(stubs.splice(0).map((s) => s.close()));
});

/** Catches the rejection of a promise (or fails if it resolves). */
async function rejection(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error('expected a rejection');
}

/**
 * Fake setTimeout only, so real network I/O keeps working, and pin the
 * jitter to the full step so waits are exact. Returns helpers to observe and
 * advance the timers the client sets.
 */
function fakeTimers() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.spyOn(Math, 'random').mockReturnValue(1);
  const spy = vi.spyOn(globalThis, 'setTimeout');
  /**
   * Delays of the waits between retries so far. The client names its timer
   * callbacks, which tells them from its per-attempt timeouts and from the
   * timers of Node's HTTP stack.
   */
  const waits = (): number[] => spy.mock.calls.filter((c) => (c[0] as { name?: string }).name === 'retryWait').map((c) => Number(c[1]));
  return {
    waits,
    /** Resolves once the client is sleeping before its n-th retry. */
    async sleeping(n: number): Promise<void> {
      while (waits().length < n) await tick();
    },
    /** Runs a call to completion, skipping every wait. */
    async drive<T>(p: Promise<T>): Promise<T> {
      let done = false;
      const settled = p.then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      void settled.then(() => {
        done = true;
      });
      let skipped = 0;
      while (!done) {
        // Advance only when the client is sleeping, and only by that wait, so
        // the per-attempt timeout never comes into play.
        const pending = waits();
        if (pending.length > skipped) {
          skipped = pending.length;
          await vi.advanceTimersByTimeAsync(pending[skipped - 1] ?? 0);
        }
        await tick();
      }
      const result = await settled;
      if (result.ok) return result.value;
      throw result.error;
    },
  };
}

// Far longer than anything the tests advance, and recognisable among the timers.
const ATTEMPT_TIMEOUT = 3_600_000;
const slow = { timeoutMs: ATTEMPT_TIMEOUT };

const ROOM = { name: 'standup', region: 'sjc', sid: 'rm_1', createdAt: '2026-11-15T01:02:03Z', participantCount: 2, moderated: true };
const ENDPOINT = {
  id: 'wh_1',
  url: 'https://example.com/h',
  events: [],
  description: '',
  enabled: true,
  disabledReason: null,
  createdAt: '2026-11-15T00:00:00Z',
  lastSuccessAt: null,
  lastFailureAt: null,
};
const DELIVERY = {
  id: 'whd_1',
  eventId: 'evt_1',
  eventType: 'webhook.test',
  status: 'pending',
  attempts: 0,
  responseStatus: null,
  durationMs: null,
  error: null,
  createdAt: '2026-11-15T00:00:00Z',
  nextAttemptAt: null,
};
const EMPTY_PAGE = { data: [], nextCursor: null };

describe('requests', () => {
  it('sends the API secret as a bearer token, a User-Agent, and no body on GET', async () => {
    const { stub, client } = await setup([{ status: 200, body: ROOM }]);
    const room = await client.rooms.get('standup', { region: 'sjc' });
    expect(room).toEqual(ROOM);
    expect(stub.requests).toHaveLength(1);
    const r = stub.requests[0]!;
    expect(`${r.method} ${r.path}?${r.query}`).toBe('GET /v1/rooms/standup?region=sjc');
    expect(r.headers.authorization).toBe(`Bearer ${API_SECRET}`);
    expect(r.headers['user-agent']).toBe(`purpleume-node/${VERSION}`);
    expect(r.headers.accept).toBe('application/json');
    expect(r.headers['content-type']).toBeUndefined();
    expect(r.body).toBe('');
  });

  it('keeps VERSION equal to package.json', () => {
    const pkg = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')) as { version: string; dependencies?: object };
    expect(VERSION).toBe(pkg.version);
    // Zero runtime dependencies is part of the contract.
    expect(pkg.dependencies).toBeUndefined();
  });

  const since = new Date('2026-11-15T12:00:00Z');
  type Run = (c: PurpleumeClient) => Promise<unknown>;
  const operations: Array<{ name: string; reply: Reply; run: Run; want: string; body?: unknown; result?: unknown }> = [
    {
      name: 'createToken',
      reply: { status: 201, body: { token: 'a.b.c', expiresAt: '2026-11-15T01:00:00Z', region: 'sjc', rtcUrl: 'wss://sjc.rtc.purpleume.com/rtc' } },
      run: (c) =>
        c.tokens.create({ room: 'standup', identity: 'user-42', region: 'sjc', name: 'Aiko', metadata: 'm', ttl: 600, grants: { publish: false, sources: [] }, moderation: true }),
      want: 'POST /v1/tokens',
      body: { room: 'standup', identity: 'user-42', region: 'sjc', name: 'Aiko', metadata: 'm', ttl: 600, grants: { publish: false, sources: [] }, moderation: true },
      result: { token: 'a.b.c', expiresAt: '2026-11-15T01:00:00Z', region: 'sjc', rtcUrl: 'wss://sjc.rtc.purpleume.com/rtc' },
    },
    {
      name: 'createToken with maxResolution and moderationMode',
      reply: { status: 201, body: {} },
      run: (c) => c.tokens.create({ room: 'exam', identity: 'u', maxResolution: '1080p', moderationMode: 'fixed' }),
      want: 'POST /v1/tokens',
      body: { room: 'exam', identity: 'u', maxResolution: '1080p', moderationMode: 'fixed' },
    },
    {
      name: 'createToken leaves out undefined members',
      reply: { status: 201, body: {} },
      run: (c) => c.tokens.create({ room: 'r', identity: 'u', region: undefined, ttl: undefined }),
      want: 'POST /v1/tokens',
      body: { room: 'r', identity: 'u' },
    },
    {
      name: 'listRooms',
      reply: { status: 200, body: { data: [ROOM], nextCursor: 'n1' } },
      run: (c) => c.rooms.list({ region: 'ams1', cursor: 'c 1', limit: 10 }),
      want: 'GET /v1/rooms?region=ams1&cursor=c+1&limit=10',
      result: { data: [ROOM], nextCursor: 'n1' },
    },
    { name: 'listRooms without parameters', reply: { status: 200, body: EMPTY_PAGE }, run: (c) => c.rooms.list(), want: 'GET /v1/rooms', result: EMPTY_PAGE },
    { name: 'getRoom', reply: { status: 200, body: ROOM }, run: (c) => c.rooms.get('town.hall:2026-11_a'), want: 'GET /v1/rooms/town.hall%3A2026-11_a', result: ROOM },
    { name: 'closeRoom', reply: { status: 204 }, run: (c) => c.rooms.close('standup', { region: 'sjc' }), want: 'DELETE /v1/rooms/standup?region=sjc', result: undefined },
    {
      name: 'listParticipants',
      reply: { status: 200, body: { data: [{ sid: 'pa_1', identity: 'user-42', joinedAt: '2026-11-15T00:00:00Z', connection: 'relay', tracks: [] }], nextCursor: 'pc2' } },
      run: (c) => c.participants.list('standup', { region: 'sjc', cursor: 'pc1', limit: 500 }),
      want: 'GET /v1/rooms/standup/participants?region=sjc&cursor=pc1&limit=500',
      result: { data: [{ sid: 'pa_1', identity: 'user-42', joinedAt: '2026-11-15T00:00:00Z', connection: 'relay', tracks: [] }], nextCursor: 'pc2' },
    },
    {
      name: 'listParticipants without parameters',
      reply: { status: 200, body: EMPTY_PAGE },
      run: (c) => c.participants.list('standup'),
      want: 'GET /v1/rooms/standup/participants',
      result: EMPTY_PAGE,
    },
    {
      name: 'removeParticipant',
      reply: { status: 204 },
      run: (c) => c.participants.remove('standup', 'viewer:7@example.com'),
      want: 'DELETE /v1/rooms/standup/participants/viewer%3A7%40example.com',
      result: undefined,
    },
    {
      name: 'removeParticipant with ban',
      reply: { status: 204 },
      run: (c) => c.participants.remove('standup', 'user-42', { region: 'sjc', ban: true }),
      want: 'DELETE /v1/rooms/standup/participants/user-42?region=sjc&ban=true',
    },
    {
      name: 'removeParticipant with ban: false sends no ban parameter',
      reply: { status: 204 },
      run: (c) => c.participants.remove('standup', 'user-42', { ban: false }),
      want: 'DELETE /v1/rooms/standup/participants/user-42',
    },
    {
      name: 'sendMessage',
      reply: { status: 204 },
      run: (c) => c.rooms.sendMessage('standup', { payload: '日本 "x"', topic: 'agent.state', to: ['user-42'] }, { region: 'sjc' }),
      want: 'POST /v1/rooms/standup/messages?region=sjc',
      body: { payload: '日本 "x"', topic: 'agent.state', to: ['user-42'] },
      result: undefined,
    },
    {
      name: 'muteParticipant',
      reply: { status: 204 },
      run: (c) => c.participants.mute('standup', 'user-42', { muted: true, sources: ['microphone'] }, { region: 'sjc' }),
      want: 'POST /v1/rooms/standup/participants/user-42/mute?region=sjc',
      body: { muted: true, sources: ['microphone'] },
      result: undefined,
    },
    {
      name: 'getUsage',
      reply: {
        status: 200,
        body: {
          from: '2026-11-01',
          to: '2026-11-15',
          granularity: 'month',
          data: [],
          totals: { participantMinutes: 0, moderationMinutes: 0 },
          freeTier: { periodStart: '2026-10-31T09:30:00Z', periodEnd: '2026-11-30T09:30:00Z', participantMinutesUsed: 0, moderationMinutesUsed: 0 },
        },
      },
      run: (c) => c.usage.get({ from: '2026-11-01', to: '2026-11-15', granularity: 'month', region: 'sjc' }),
      want: 'GET /v1/usage?from=2026-11-01&to=2026-11-15&granularity=month&region=sjc',
    },
    { name: 'listWebhooks', reply: { status: 200, body: { data: [ENDPOINT] } }, run: (c) => c.webhooks.list(), want: 'GET /v1/webhooks', result: [ENDPOINT] },
    {
      name: 'createWebhook',
      reply: { status: 201, body: { ...ENDPOINT, secret: 'whsec_x' } },
      run: (c) => c.webhooks.create({ url: 'https://example.com/h', events: ['room.started', 'moderation.flagged'], description: 'prod', enabled: false }),
      want: 'POST /v1/webhooks',
      body: { url: 'https://example.com/h', events: ['room.started', 'moderation.flagged'], description: 'prod', enabled: false },
      result: { ...ENDPOINT, secret: 'whsec_x' },
    },
    { name: 'getWebhook', reply: { status: 200, body: ENDPOINT }, run: (c) => c.webhooks.get('wh_1'), want: 'GET /v1/webhooks/wh_1', result: ENDPOINT },
    {
      name: 'updateWebhook',
      reply: { status: 200, body: ENDPOINT },
      run: (c) => c.webhooks.update('wh_1', { events: [], enabled: true }),
      want: 'PATCH /v1/webhooks/wh_1',
      body: { events: [], enabled: true },
    },
    { name: 'deleteWebhook', reply: { status: 204 }, run: (c) => c.webhooks.delete('wh_1'), want: 'DELETE /v1/webhooks/wh_1', result: undefined },
    {
      name: 'rotateWebhookSecret',
      reply: { status: 200, body: { ...ENDPOINT, secret: 'whsec_new' } },
      run: (c) => c.webhooks.rotateSecret('wh_1'),
      want: 'POST /v1/webhooks/wh_1/rotate-secret',
      result: { ...ENDPOINT, secret: 'whsec_new' },
    },
    { name: 'testWebhook', reply: { status: 202, body: DELIVERY }, run: (c) => c.webhooks.test('wh_1'), want: 'POST /v1/webhooks/wh_1/test', result: DELIVERY },
    {
      name: 'listWebhookDeliveries',
      reply: { status: 200, body: { data: [DELIVERY], nextCursor: null } },
      run: (c) => c.webhooks.listDeliveries('wh_1', { status: 'failed', limit: 5 }),
      want: 'GET /v1/webhooks/wh_1/deliveries?status=failed&limit=5',
      result: { data: [DELIVERY], nextCursor: null },
    },
    {
      name: 'resendWebhookDelivery',
      reply: { status: 202, body: DELIVERY },
      run: (c) => c.webhooks.resendDelivery('wh_1', 'whd_1'),
      want: 'POST /v1/webhooks/wh_1/deliveries/whd_1/resend',
      result: DELIVERY,
    },
    {
      name: 'listEvents',
      reply: { status: 200, body: EMPTY_PAGE },
      run: (c) => c.events.list({ type: 'participant.joined', since, cursor: 'abc', limit: 200 }),
      want: 'GET /v1/events?type=participant.joined&since=2026-11-15T12%3A00%3A00.000Z&cursor=abc&limit=200',
    },
    {
      name: 'listEvents with since as text',
      reply: { status: 200, body: EMPTY_PAGE },
      run: (c) => c.events.list({ since: '2026-11-15T12:00:00+09:00' }),
      want: 'GET /v1/events?since=2026-11-15T12%3A00%3A00%2B09%3A00',
    },
    {
      name: 'getModerationSettings',
      reply: { status: 200, body: { enabled: true, actions: { sexual: 'block' }, thresholds: {}, sources: ['camera'], failMode: 'open', allowTokenOverride: true, allowRemoteProcessing: false } },
      run: (c) => c.moderation.getSettings(),
      want: 'GET /v1/moderation/settings',
    },
    {
      name: 'updateModerationSettings',
      reply: { status: 200, body: {} },
      run: (c) => c.moderation.updateSettings({ enabled: true, actions: { violence: 'disconnect' }, thresholds: { violence: 0.75 }, sources: ['camera'], failMode: 'closed' }),
      want: 'PATCH /v1/moderation/settings',
      body: { enabled: true, actions: { violence: 'disconnect' }, thresholds: { violence: 0.75 }, sources: ['camera'], failMode: 'closed' },
    },
    {
      name: 'listModerationIncidents',
      reply: { status: 200, body: EMPTY_PAGE },
      run: (c) => c.moderation.listIncidents({ region: 'ams', room: 'standup', since, limit: 1 }),
      want: 'GET /v1/moderation/incidents?region=ams&room=standup&since=2026-11-15T12%3A00%3A00.000Z&limit=1',
    },
  ];
  for (const op of operations) {
    it(`operation: ${op.name}`, async () => {
      const { stub, client } = await setup([op.reply]);
      const result = await op.run(client);
      expect(stub.requests).toHaveLength(1);
      const r = stub.requests[0]!;
      expect(`${r.method} ${r.path}${r.query ? `?${r.query}` : ''}`).toBe(op.want);
      expect(r.headers.authorization).toBe(`Bearer ${API_SECRET}`);
      if (op.body === undefined) {
        expect(r.body).toBe('');
        expect(r.headers['content-type']).toBeUndefined();
      } else {
        expect(JSON.parse(r.body)).toEqual(op.body);
        expect(r.headers['content-type']).toBe('application/json');
      }
      if ('result' in op) expect(result).toEqual(op.result);
    });
  }

  it('covers every operationId of api/openapi.yaml', () => {
    // When the contract is reachable, every operation must have a test above.
    let yaml: string;
    try {
      yaml = readFileSync(join(here, '..', '..', '..', 'api', 'openapi.yaml'), 'utf8');
    } catch {
      return;
    }
    const ids = [...yaml.matchAll(/^\s+operationId: (\w+)\r?$/gm)].map((m) => m[1]).filter((id) => id !== 'receiveEvent' && id !== 'listRegions');
    expect(ids.length).toBeGreaterThanOrEqual(21);
    const tested = new Set(operations.map((op) => op.name.split(' ')[0]));
    expect(ids.filter((id) => !tested.has(id!))).toEqual([]);
  });

  it('does not send the secret to the public regions endpoint', async () => {
    const regions = [{ id: 'sjc', name: 'San Jose, US', status: 'available', rtcUrl: 'wss://sjc.rtc.purpleume.com/rtc', pingUrl: 'https://sjc.rtc.purpleume.com/ping', moderation: { mode: 'local' } }];
    const { stub, client } = await setup([{ status: 200, body: { data: regions } }]);
    expect(await client.regions.list()).toEqual(regions);
    expect(stub.requests[0]!.path).toBe('/v1/regions');
    expect(stub.requests[0]!.headers.authorization).toBeUndefined();
  });

  it('passes the cores and edges of the global entry through', async () => {
    const regions = (JSON.parse('{"data":[{"id":"global","name":"Global","status":"available","rtcUrl":"wss://global.rtc.purpleume.com/rtc","pingUrl":"https://sjc.rtc.purpleume.com/ping","moderation":{"mode":"local"},"cores":[{"id":"sjc","name":"Fremont","status":"available","rtcUrl":"wss://sjc.rtc.purpleume.com/rtc","pingUrl":"https://sjc.rtc.purpleume.com/ping"},{"id":"ams","name":"Amsterdam","status":"degraded","rtcUrl":"wss://ams.rtc.purpleume.com/rtc","pingUrl":"https://ams.rtc.purpleume.com/ping"}],"edges":[{"id":"nrt","name":"Tokyo, JP","rtcUrl":"wss://nrt.rtc.purpleume.com/rtc","pingUrl":"https://nrt.rtc.purpleume.com/ping"}]}]}') as { data: Region[] }).data;
    const { client } = await setup([{ status: 200, body: { data: regions } }]);
    const [g] = await client.regions.list();
    expect(g!.cores?.map((c) => [c.id, c.status])).toEqual([
      ['sjc', 'available'],
      ['ams', 'degraded'],
    ]);
    expect(g!.edges?.map((e) => e.id)).toEqual(['nrt']);
  });

  it('validates path parameters before sending anything', async () => {
    const { stub, client } = await setup([{ status: 204 }]);
    const calls: Array<() => Promise<unknown>> = [
      () => client.rooms.close('a/b'),
      () => client.rooms.close('..%2f'),
      () => client.rooms.get(''),
      () => client.participants.remove('standup', 'user 42'),
      () => client.participants.mute('standup', 'u?ban=true', { muted: true }),
      () => client.webhooks.delete(''),
      () => client.webhooks.resendDelivery('wh_1', ''),
      () => client.usage.get({ from: '2026-11-01', to: '' }),
      () => client.moderation.listIncidents({ room: 'a b' }),
      () => client.events.list({ since: new Date(Number.NaN) }),
    ];
    for (const call of calls) {
      // Thrown synchronously or as a rejection; either way nothing is sent.
      const error = await rejection((async () => call())());
      expect(error).toBeInstanceOf(ValidationError);
    }
    expect(stub.requests).toHaveLength(0);
    // An id with reserved characters is escaped, not interpreted.
    await client.webhooks.delete('wh/../x?y');
    expect(stub.requests[0]!.path).toBe('/v1/webhooks/wh%2F..%2Fx%3Fy');
    expect(stub.requests[0]!.query).toBe('');
  });

  it('supports a base URL with a path prefix and a User-Agent suffix', async () => {
    const stub = await startStub({ status: 200, body: { data: [] } });
    stubs.push(stub);
    const client = new PurpleumeClient({ apiSecret: API_SECRET, baseUrl: `${stub.url}/proxy/`, userAgent: 'my-app/1.2' });
    await client.webhooks.list();
    expect(stub.requests[0]!.path).toBe('/proxy/v1/webhooks');
    expect(stub.requests[0]!.headers['user-agent']).toBe(`purpleume-node/${VERSION} my-app/1.2`);
    expect(client.keyId).toBe(KEY_ID);
  });

  it('validates client options', () => {
    const bad: Array<Partial<ClientOptions>> = [
      { baseUrl: 'http://api.example.com' },
      { baseUrl: 'ftp://api.example.com' },
      { baseUrl: '/v1' },
      { baseUrl: 'https://api.example.com?x=1' },
      { baseUrl: 'https://user:pw@api.example.com' },
      { timeoutMs: 0 },
      { timeoutMs: Infinity },
      { timeoutMs: Number.NaN },
      { maxRetries: -1 },
      { maxRetries: 1.5 },
      { maxRetries: 11 },
      { maxRetries: Infinity },
      { userAgent: 'x\r\nInjected: 1' },
    ];
    for (const options of bad) {
      expect(() => new PurpleumeClient({ apiSecret: API_SECRET, ...options }), JSON.stringify(options)).toThrow(ValidationError);
    }
    const good: Array<Partial<ClientOptions>> = [
      {},
      { baseUrl: 'https://api.example.com/' },
      { baseUrl: 'http://127.0.0.1:8080' },
      { baseUrl: 'http://localhost:8080' },
      { baseUrl: 'http://[::1]:8080' },
      { baseUrl: 'http://api.internal:8080', allowInsecureHttp: true },
    ];
    for (const options of good) {
      expect(() => new PurpleumeClient({ apiSecret: API_SECRET, ...options }), JSON.stringify(options)).not.toThrow();
    }
    expect(new PurpleumeClient({ apiSecret: API_SECRET }).baseUrl).toBe('https://api.purpleume.com');
  });
});

describe('pagination', () => {
  const room = (name: string) => ({ ...ROOM, name, sid: `rm_${name}` });

  it('listAll follows nextCursor across pages, including an empty one', async () => {
    const { stub, client } = await setup([
      { status: 200, body: { data: [room('a'), room('b')], nextCursor: 'p2' } },
      { status: 200, body: { data: [], nextCursor: 'p3' } },
      { status: 200, body: { data: [room('c')], nextCursor: null } },
    ]);
    const names: string[] = [];
    for await (const r of client.rooms.listAll({ region: 'sjc', limit: 2 })) names.push(r.name);
    expect(names).toEqual(['a', 'b', 'c']);
    expect(stub.requests.map((r) => r.query)).toEqual(['region=sjc&limit=2', 'region=sjc&cursor=p2&limit=2', 'region=sjc&cursor=p3&limit=2']);
  });

  it('participants.listAll pages through every participant of the room', async () => {
    const p = (identity: string) => ({ sid: `pa_${identity}`, identity, joinedAt: '2026-11-15T00:00:00Z', connection: 'udp', tracks: [] });
    const { stub, client } = await setup([
      { status: 200, body: { data: [p('a'), p('b')], nextCursor: 'q2' } },
      { status: 200, body: { data: [p('c')], nextCursor: null } },
    ]);
    const ids: string[] = [];
    for await (const x of client.participants.listAll('standup', { region: 'sjc', limit: 2 })) ids.push(x.identity);
    expect(ids).toEqual(['a', 'b', 'c']);
    expect(stub.requests.map((r) => `${r.path}?${r.query}`)).toEqual([
      '/v1/rooms/standup/participants?region=sjc&limit=2',
      '/v1/rooms/standup/participants?region=sjc&cursor=q2&limit=2',
    ]);
    expect(() => client.participants.listAll('bad room')).toThrow(ValidationError);
  });

  it('stops fetching when the loop is left early', async () => {
    const { stub, client } = await setup([{ status: 200, body: { data: [room('a'), room('b')], nextCursor: 'p2' } }]);
    for await (const r of client.rooms.listAll()) {
      expect(r.name).toBe('a');
      break;
    }
    expect(stub.requests).toHaveLength(1);
  });

  it('throws an error met mid-way, after the items before it', async () => {
    const { client } = await setup([
      { status: 200, body: { data: [{ id: 'evt_1', type: 'webhook.test', data: {} }], nextCursor: 'p2' } },
      { status: 403, body: errorBody('account_suspended', 'This account is suspended.') },
    ]);
    const ids: string[] = [];
    const error = await rejection(
      (async () => {
        for await (const ev of client.events.listAll()) ids.push(ev.id);
      })(),
    );
    expect(ids).toEqual(['evt_1']);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe('account_suspended');
  });

  it('ends on a cursor that does not advance instead of looping forever', async () => {
    const { stub, client } = await setup([{ status: 200, body: { data: [room('a')], nextCursor: 'same' } }]);
    let n = 0;
    for await (const _ of client.rooms.listAll()) n++;
    expect(n).toBe(2);
    expect(stub.requests).toHaveLength(2);
  });

  it('ends when a cursor comes back (A, B, A) instead of going round for ever', async () => {
    const { stub, client } = await setup([
      { status: 200, body: { data: [room('a')], nextCursor: 'A' } },
      { status: 200, body: { data: [room('b')], nextCursor: 'B' } },
      { status: 200, body: { data: [room('c')], nextCursor: 'A' } },
    ]);
    let n = 0;
    for await (const _ of client.rooms.listAll()) n++;
    expect(n).toBe(3);
    expect(stub.requests).toHaveLength(3);
  });

  it('pages deliveries and incidents the same way', async () => {
    const a = await setup([
      { status: 200, body: { data: [DELIVERY], nextCursor: 'd2' } },
      { status: 200, body: { data: [DELIVERY], nextCursor: null } },
    ]);
    let n = 0;
    for await (const _ of a.client.webhooks.listAllDeliveries('wh_1', { status: 'failed' })) n++;
    expect(n).toBe(2);
    expect(a.stub.requests.map((r) => r.query)).toEqual(['status=failed', 'status=failed&cursor=d2']);

    const b = await setup([
      { status: 200, body: { data: [{ id: 'inc_1' }], nextCursor: 'i2' } },
      { status: 200, body: { data: [{ id: 'inc_2' }], nextCursor: null } },
    ]);
    const ids: string[] = [];
    for await (const inc of b.client.moderation.listAllIncidents({ room: 'standup' })) ids.push(inc.id);
    expect(ids).toEqual(['inc_1', 'inc_2']);
    expect(b.stub.requests.map((r) => r.query)).toEqual(['room=standup', 'room=standup&cursor=i2']);
  });
});

describe('error mapping', () => {
  it('turns the error envelope into an ApiError', async () => {
    const { stub, client } = await setup([
      { status: 403, body: { error: { code: 'payment_method_required', message: 'Add a payment method first.', requestId: 'req_01ABC' } }, headers: { 'x-request-id': 'req_header' } },
    ]);
    const error = await rejection(client.tokens.create({ room: 'r', identity: 'u' }));
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toBeInstanceOf(PurpleumeError);
    const e = error as ApiError;
    expect({ code: e.code, status: e.status, message: e.message, requestId: e.requestId, retryAfter: e.retryAfter, name: e.name }).toEqual({
      code: 'payment_method_required',
      status: 403,
      message: 'Add a payment method first.',
      requestId: 'req_01ABC',
      retryAfter: undefined,
      name: 'ApiError',
    });
    expect(stub.requests).toHaveLength(1);
  });

  it('maps webhook_disabled (409) and passes an unknown code through', async () => {
    const a = await setup([{ status: 409, body: errorBody('webhook_disabled', 'The endpoint is disabled.') }]);
    const e1 = (await rejection(a.client.webhooks.test('wh_1'))) as ApiError;
    expect({ code: e1.code, status: e1.status }).toEqual({ code: 'webhook_disabled', status: 409 });
    expect(API_ERROR_CODES).toContain(e1.code);

    const b = await setup([{ status: 403, body: errorBody('a_code_from_the_future', 'New.') }]);
    const e2 = (await rejection(b.client.rooms.get('standup'))) as ApiError;
    expect({ code: e2.code, status: e2.status }).toEqual({ code: 'a_code_from_the_future', status: 403 });
    expect(isKnownApiErrorCode(e2.code)).toBe(false);
    expect(isKnownApiErrorCode('webhook_disabled')).toBe(true);
  });

  it('never retries a 4xx', async () => {
    for (const status of [400, 401, 404, 409, 422]) {
      const { stub, client } = await setup([{ status, body: errorBody('not_found', 'Not found.') }]);
      expect(await rejection(client.rooms.get('standup'))).toBeInstanceOf(ApiError);
      expect(stub.requests, String(status)).toHaveLength(1);
    }
  });

  it('copes with responses that are not the envelope', async () => {
    const proxy = await setup([{ status: 404, body: '<html>not here</html>', headers: { 'x-request-id': 'req_proxy' } }]);
    const notFound = (await rejection(proxy.client.rooms.get('standup'))) as ApiError;
    expect({ code: notFound.code, status: notFound.status, requestId: notFound.requestId, message: notFound.message }).toEqual({
      code: 'not_found',
      status: 404,
      requestId: 'req_proxy',
      message: 'HTTP 404',
    });
    const teapot = await setup([{ status: 418 }]);
    expect(((await rejection(teapot.client.rooms.get('standup'))) as ApiError).code).toBe('unknown');
    // A redirect is not followed (the secret must not travel to another host).
    const redirect = await setup([{ status: 302, headers: { location: 'https://example.com/' } }]);
    const moved = (await rejection(redirect.client.rooms.get('standup'))) as ApiError;
    expect(moved).toBeInstanceOf(ApiError);
    expect(moved.status).toBe(302);
    expect(redirect.stub.requests).toHaveLength(1);
    // A 2xx that is not JSON is an error, not `undefined`: an ApiError, as in Go and Python.
    const html = await setup([{ status: 200, body: '<html>', headers: { 'x-request-id': 'req_html' } }]);
    const invalid = (await rejection(html.client.rooms.get('standup'))) as ApiError;
    expect(invalid).toBeInstanceOf(ApiError);
    expect(invalid.code).toBe('invalid_response');
    expect(invalid.status).toBe(200);
    expect(invalid.requestId).toBe('req_html');
    expect(invalid.cause).toBeInstanceOf(SyntaxError);
    expect(html.stub.requests).toHaveLength(1);
  });

  it('does not read a response larger than 16 MiB, and does not retry it', async () => {
    const big = 'x'.repeat((16 << 20) + 1);
    const declared = await setup([{ status: 200, body: big }]);
    const tooLarge = (await rejection(declared.client.rooms.list())) as ApiError;
    expect(tooLarge).toBeInstanceOf(ApiError);
    expect(tooLarge.code).toBe('invalid_response');
    expect(tooLarge.status).toBe(200);
    expect(declared.stub.requests).toHaveLength(1);

    // Without Content-Length (chunked), reading stops at the limit.
    let pulled = 0;
    const chunk = new Uint8Array(1 << 20).fill(0x20);
    const endless: typeof fetch = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            pulled += chunk.byteLength;
            controller.enqueue(chunk);
          },
        }),
        { status: 500 },
      );
    const client = new PurpleumeClient({ apiSecret: API_SECRET, baseUrl: 'http://127.0.0.1:9', fetch: endless, maxRetries: 0 });
    const chunked = (await rejection(client.rooms.list())) as ApiError;
    expect(chunked).toBeInstanceOf(ApiError);
    expect(chunked.code).toBe('invalid_response');
    expect(chunked.status).toBe(500);
    expect(pulled).toBeLessThanOrEqual((16 << 20) + 2 * chunk.byteLength);
  });
});

describe('retries', () => {
  const limited: Reply = { status: 429, headers: { 'retry-after': '7' }, body: errorBody('rate_limited', 'Too many requests.', { retryAfter: 7 }) };

  it('waits exactly Retry-After on 429, for any method', async () => {
    const t = fakeTimers();
    // createWebhook is a POST that is otherwise unsafe to repeat; a 429 means
    // it was not processed.
    const { stub, client } = await setup([limited, limited, { status: 201, body: { ...ENDPOINT, secret: 'whsec_x' } }], slow);
    const pending = client.webhooks.create({ url: 'https://example.com/h' });
    let settled = false;
    void pending.then(() => {
      settled = true;
    });

    await t.sleeping(1);
    expect(stub.requests).toHaveLength(1);
    expect(t.waits()).toEqual([7000]);
    await vi.advanceTimersByTimeAsync(6999);
    await tick();
    expect(stub.requests).toHaveLength(1); // one millisecond early: still waiting
    await vi.advanceTimersByTimeAsync(1);
    await stub.seen(2);

    await t.sleeping(2);
    expect(t.waits()).toEqual([7000, 7000]);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(7000);
    expect((await pending).secret).toBe('whsec_x');
    expect(stub.requests).toHaveLength(3);
  });

  it('gives up after maxRetries and reports code, status, requestId and retryAfter', async () => {
    const t = fakeTimers();
    const { stub, client } = await setup([limited], slow);
    const error = (await rejection(t.drive(client.rooms.list()))) as ApiError;
    expect(error).toBeInstanceOf(ApiError);
    expect({ code: error.code, status: error.status, retryAfter: error.retryAfter, requestId: error.requestId }).toEqual({ code: 'rate_limited', status: 429, retryAfter: 7, requestId: 'req_01' });
    expect(stub.requests).toHaveLength(3);
    expect(t.waits()).toEqual([7000, 7000]);
  });

  it('falls back to the body retryAfter, then to backoff', async () => {
    const t = fakeTimers();
    const { client } = await setup(
      [{ status: 429, body: errorBody('rate_limited', 'x', { retryAfter: 3 }) }, { status: 429, body: errorBody('rate_limited', 'x') }, { status: 200, body: EMPTY_PAGE }],
      slow,
    );
    expect(await t.drive(client.rooms.list())).toEqual(EMPTY_PAGE);
    expect(t.waits()).toEqual([3000, 1000]);
  });

  it('does not sleep through a Retry-After longer than a minute', async () => {
    const t = fakeTimers();
    const { stub, client } = await setup([{ status: 429, headers: { 'retry-after': '3600' }, body: errorBody('rate_limited', 'x') }], slow);
    const error = (await rejection(client.rooms.list())) as ApiError;
    expect(error.retryAfter).toBe(3600);
    expect(stub.requests).toHaveLength(1);
    expect(t.waits()).toEqual([]);
  });

  it('accepts Retry-After as an HTTP date', async () => {
    const t = fakeTimers();
    const when = new Date(Date.now() + 5000).toUTCString();
    const { client } = await setup([{ status: 429, headers: { 'retry-after': when }, body: errorBody('rate_limited', 'x') }, { status: 200, body: EMPTY_PAGE }], slow);
    await t.drive(client.rooms.list());
    expect(t.waits()).toHaveLength(1);
    expect(t.waits()[0]).toBeGreaterThanOrEqual(4000);
    expect(t.waits()[0]).toBeLessThanOrEqual(6000);
  });

  it('honours maxRetries: 0, on the client and per call', async () => {
    fakeTimers();
    const a = await setup([limited], { ...slow, maxRetries: 0 });
    await rejection(a.client.rooms.list());
    expect(a.stub.requests).toHaveLength(1);
    const b = await setup([limited], slow);
    await rejection(b.client.rooms.list({}, { maxRetries: 0 }));
    expect(b.stub.requests).toHaveLength(1);
  });

  it('validates maxRetries and timeoutMs given per call, before sending', async () => {
    const { stub, client } = await setup([limited], slow);
    const bad: RequestOptions[] = [
      { maxRetries: Infinity },
      { maxRetries: 11 },
      { maxRetries: -1 },
      { maxRetries: 0.5 },
      { timeoutMs: Infinity },
      { timeoutMs: 0 },
      { timeoutMs: Number.NaN },
    ];
    for (const options of bad) {
      await expect(client.rooms.list({}, options), JSON.stringify(options)).rejects.toThrow(ValidationError);
    }
    expect(stub.requests).toHaveLength(0);
  });

  const down: Reply = { status: 503, body: errorBody('internal', 'Internal error.') };
  const policy: Array<[string, (c: PurpleumeClient) => Promise<unknown>, number]> = [
    ['GET', (c) => c.rooms.list(), 3],
    ['DELETE', (c) => c.rooms.close('standup'), 3],
    ['PATCH', (c) => c.moderation.updateSettings({ enabled: true }), 3],
    ['POST /v1/tokens (safe)', (c) => c.tokens.create({ room: 'r', identity: 'u' }), 3],
    ['POST mute (safe)', (c) => c.participants.mute('r', 'u', { muted: true }), 3],
    ['POST message', (c) => c.rooms.sendMessage('r', { payload: 'x' }), 1],
    ['POST create webhook', (c) => c.webhooks.create({ url: 'https://example.com/h' }), 1],
    ['POST rotate secret', (c) => c.webhooks.rotateSecret('wh_1'), 1],
    ['POST test', (c) => c.webhooks.test('wh_1'), 1],
    ['POST resend', (c) => c.webhooks.resendDelivery('wh_1', 'whd_1'), 1],
  ];
  for (const [name, run, requests] of policy) {
    it(`5xx: ${name} is sent ${requests === 1 ? 'once' : 'three times'}`, async () => {
      const t = fakeTimers();
      const { stub, client } = await setup([down], slow);
      const error = (await rejection(t.drive(run(client)))) as ApiError;
      expect(error).toBeInstanceOf(ApiError);
      expect(error.status).toBe(503);
      expect(stub.requests).toHaveLength(requests);
      // Exponential: 0.5 s then 1 s (jitter pinned to the full step).
      expect(t.waits()).toEqual(requests === 3 ? [500, 1000] : []);
    });
  }

  // the first try may have been applied before the 5xx; the 404 of the next one is that success.
  const notFound: Reply = { status: 404, body: errorBody('not_found', 'Not found.') };
  const goneIsDone: Array<[string, (c: PurpleumeClient) => Promise<unknown>]> = [
    ['close a room', (c) => c.rooms.close('standup')],
    ['remove a participant', (c) => c.participants.remove('standup', 'u')],
    ['delete a webhook endpoint', (c) => c.webhooks.delete('wh_1')],
  ];
  for (const [name, run] of goneIsDone) {
    it(`a 404 after a 5xx: ${name} succeeds; a 404 at once is still an error`, async () => {
      const t = fakeTimers();
      const { stub, client } = await setup([down, notFound], slow);
      expect(await t.drive(run(client))).toBeUndefined();
      expect(stub.requests).toHaveLength(2);
      const first = await setup([notFound], slow);
      expect(((await rejection(t.drive(run(first.client)))) as ApiError).code).toBe('not_found');
    });
  }

  it('a 404 after a 429, or after a 5xx of a kick with a ban, is still an error', async () => {
    const t = fakeTimers();
    const limited = await setup([{ status: 429, body: errorBody('rate_limited', 'x') }, notFound], slow);
    expect(((await rejection(t.drive(limited.client.rooms.close('standup')))) as ApiError).code).toBe('not_found');
    const ban = await setup([down, notFound], slow);
    expect(((await rejection(t.drive(ban.client.participants.remove('standup', 'u', { ban: true })))) as ApiError).code).toBe('not_found');
  });

  it('a 404 after a network error: closing a room succeeds', async () => {
    const t = fakeTimers();
    const { stub } = await setup([notFound], slow);
    let attempts = 0;
    const flaky: typeof fetch = (input, init) => {
      attempts++;
      return attempts === 1 ? Promise.reject(new TypeError('fetch failed')) : fetch(input, init);
    };
    const client = new PurpleumeClient({ apiSecret: API_SECRET, baseUrl: stub.url, fetch: flaky, ...slow });
    expect(await t.drive(client.rooms.close('standup'))).toBeUndefined();
    expect(attempts).toBe(2);
  });

  it('recovers after 500 and 502', async () => {
    const t = fakeTimers();
    const { stub, client } = await setup([{ status: 500, body: errorBody('internal', 'x') }, { status: 502, body: 'bad gateway' }, { status: 200, body: EMPTY_PAGE }], slow);
    expect(await t.drive(client.rooms.list())).toEqual(EMPTY_PAGE);
    expect(stub.requests).toHaveLength(3);
  });

  it('waits at least Retry-After on a 503 that carries one', async () => {
    const t = fakeTimers();
    const { client } = await setup([{ status: 503, headers: { 'retry-after': '5' }, body: errorBody('region_at_capacity', 'x') }, { status: 200, body: EMPTY_PAGE }], slow);
    await t.drive(client.rooms.list());
    expect(t.waits()).toEqual([5000]);
  });

  it('caps the backoff at 8 s and applies jitter between 50 and 100 %', async () => {
    const t = fakeTimers();
    const { client } = await setup([down], { ...slow, maxRetries: 6 });
    await rejection(t.drive(client.rooms.list()));
    expect(t.waits()).toEqual([500, 1000, 2000, 4000, 8000, 8000]);

    vi.spyOn(Math, 'random').mockReturnValue(0);
    const before = t.waits().length;
    const again = await setup([down], { ...slow, maxRetries: 2 });
    await rejection(t.drive(again.client.rooms.list()));
    expect(t.waits().slice(before)).toEqual([250, 500]);
  });

  it('retries a network error for idempotent requests only, and keeps the secret out of the message', async () => {
    const t = fakeTimers();
    // A port nothing listens on: start a stub, note its URL, close it.
    const dead = await startStub();
    await dead.close();
    let attempts = 0;
    const counting: typeof fetch = (input, init) => {
      attempts++;
      return fetch(input, init);
    };
    const client = new PurpleumeClient({ apiSecret: API_SECRET, baseUrl: dead.url, fetch: counting, ...slow });

    const error = (await rejection(t.drive(client.rooms.list()))) as ConnectionError;
    expect(error).toBeInstanceOf(ConnectionError);
    expect(error.code).toBe('network_error');
    expect(error.message).toContain('GET /v1/rooms');
    expect(error.message).not.toContain('pum_sk_');
    expect(error.cause).toBeDefined();
    expect(attempts).toBe(3);
    expect(t.waits()).toEqual([500, 1000]);

    // An unsafe POST is not repeated: the server may have processed it.
    attempts = 0;
    expect(await rejection(t.drive(client.webhooks.rotateSecret('wh_1')))).toBeInstanceOf(ConnectionError);
    expect(attempts).toBe(1);

    // A safe POST is.
    attempts = 0;
    expect(await rejection(t.drive(client.tokens.create({ room: 'r', identity: 'u' })))).toBeInstanceOf(ConnectionError);
    expect(attempts).toBe(3);
  });
});

describe('timeouts and aborting', () => {
  it('times out each attempt and retries an idempotent request', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(Math, 'random').mockReturnValue(1);
    const spy = vi.spyOn(globalThis, 'setTimeout');
    const { stub, client } = await setup([{ status: 200, hang: true }], { timeoutMs: 1000, maxRetries: 1 });
    const pending = rejection(client.rooms.list());

    await stub.seen(1);
    await vi.advanceTimersByTimeAsync(999);
    await tick();
    expect(stub.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1); // attempt 1 times out
    while (!spy.mock.calls.some((c) => (c[0] as { name?: string }).name === 'retryWait' && c[1] === 500)) await tick(); // sleeping before the retry
    await vi.advanceTimersByTimeAsync(500);
    await stub.seen(2);
    await vi.advanceTimersByTimeAsync(1000); // attempt 2 times out

    const error = (await pending) as ConnectionError;
    expect(error).toBeInstanceOf(ConnectionError);
    expect(error.code).toBe('timeout');
    expect(error.message).toContain('1000 ms');
    expect(stub.requests).toHaveLength(2);
  });

  it('a per-call timeoutMs overrides the client', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { stub, client } = await setup([{ status: 200, hang: true }], { timeoutMs: ATTEMPT_TIMEOUT, maxRetries: 0 });
    const pending = rejection(client.rooms.list({}, { timeoutMs: 50 }));
    await stub.seen(1);
    await vi.advanceTimersByTimeAsync(50);
    expect(((await pending) as ConnectionError).code).toBe('timeout');
  });

  it('an AbortSignal ends the call at once, without retries', async () => {
    const { stub, client } = await setup([{ status: 200, hang: true }], { maxRetries: 5 });
    const controller = new AbortController();
    const pending = rejection(client.rooms.list({}, { signal: controller.signal }));
    await stub.seen(1);
    controller.abort();
    const error = (await pending) as ConnectionError;
    expect(error).toBeInstanceOf(ConnectionError);
    expect(error.code).toBe('aborted');
    expect(stub.requests).toHaveLength(1);

    // Already aborted: nothing is sent.
    const again = (await rejection(client.rooms.list({}, { signal: controller.signal }))) as ConnectionError;
    expect(again.code).toBe('aborted');
    expect(stub.requests).toHaveLength(1);
  });

  it('an AbortSignal also ends the wait between retries', async () => {
    const t = fakeTimers();
    const { stub, client } = await setup([{ status: 503, body: errorBody('internal', 'x') }], slow);
    const controller = new AbortController();
    const pending = rejection(client.rooms.list({}, { signal: controller.signal }));
    await t.sleeping(1);
    controller.abort();
    expect(((await pending) as ConnectionError).code).toBe('aborted');
    expect(stub.requests).toHaveLength(1);
  });
});
