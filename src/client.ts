import { ApiError, ConnectionError, ValidationError } from './errors.js';
import { isValidIdentity, isValidRoom, keyIdFromSecret } from './token.js';
import type {
  DeliveryStatus,
  Event,
  EventType,
  Identity,
  ModerationIncident,
  ModerationSettings,
  ModerationSettingsPatch,
  MuteParticipantRequest,
  Page,
  Participant,
  Region,
  RegionId,
  Room,
  RoomName,
  SendMessageRequest,
  TokenRequest,
  TokenResponse,
  UsageReport,
  WebhookDelivery,
  WebhookEndpoint,
  WebhookEndpointInput,
  WebhookEndpointPatch,
  WebhookEndpointWithSecret,
} from './types.js';
import { VERSION } from './version.js';

export const DEFAULT_BASE_URL = 'https://api.purpleume.com';
export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_RETRIES = 2;
/** The most `maxRetries` may be (as in the Go and Python SDKs). */
const MAX_RETRIES_LIMIT = 10;
/** The longest `timeoutMs`: setTimeout fires at once for a longer delay. */
const MAX_TIMEOUT_MS = 2_147_483_647;

function checkTimeoutMs(v: number): number {
  if (typeof v !== 'number' || !(v > 0) || v > MAX_TIMEOUT_MS) {
    throw new ValidationError('timeoutMs', `must be a positive number of milliseconds up to ${MAX_TIMEOUT_MS}`);
  }
  return v;
}

function checkMaxRetries(v: number): number {
  if (!Number.isInteger(v) || v < 0 || v > MAX_RETRIES_LIMIT) {
    throw new ValidationError('maxRetries', `must be an integer between 0 and ${MAX_RETRIES_LIMIT}`);
  }
  return v;
}

const RETRY_BASE_DELAY_MS = 500;
const RETRY_MAX_DELAY_MS = 8_000;
// A Retry-After longer than this is not waited for; the error is thrown instead.
const MAX_RETRY_AFTER_MS = 60_000;
// A response body larger than this is not read (the Go and Python SDKs stop at the same size).
const MAX_RESPONSE_BYTES = 16 << 20;

export interface ClientOptions {
  /** API key secret (`pum_sk_...`). Server-side only. */
  apiSecret: string;
  /** Default `https://api.purpleume.com`. Plain `http://` is accepted for loopback hosts only. */
  baseUrl?: string | undefined;
  /** Time limit of one attempt in milliseconds. Default 30000. */
  timeoutMs?: number | undefined;
  /** How often a failed request is retried. Default 2; 0 disables retries. */
  maxRetries?: number | undefined;
  /** A `fetch` implementation. Default: the global one (Node 18+). */
  fetch?: typeof fetch | undefined;
  /** Appended to the `User-Agent` header, for example `my-app/1.2`. */
  userAgent?: string | undefined;
  /**
   * Allow an `http://` base URL for a host that is not loopback. The API key
   * secret then travels unencrypted: for test setups only.
   */
  allowInsecureHttp?: boolean | undefined;
}

/** Per-call options, accepted as the last argument of every method. */
export interface RequestOptions {
  /** Aborts the call, including the waits between retries. */
  signal?: AbortSignal | undefined;
  /** Overrides the client's `timeoutMs` for this call. */
  timeoutMs?: number | undefined;
  /** Overrides the client's `maxRetries` for this call. */
  maxRetries?: number | undefined;
}

export interface PageParams {
  /** `nextCursor` of the previous page. */
  cursor?: string | undefined;
  /** Page size, 1 to 200. Default 50. */
  limit?: number | undefined;
}

export interface RegionParams {
  /** Region of the room. Defaults to the project's default region. */
  region?: RegionId | undefined;
}

export interface ListRoomsParams extends PageParams, RegionParams {}

export interface ListParticipantsParams extends RegionParams {
  /** `nextCursor` of the previous page. */
  cursor?: string | undefined;
  /** Page size, 1 to 500. Default 100. */
  limit?: number | undefined;
}

export interface RemoveParticipantParams extends RegionParams {
  /** Keep the identity out of this room until its current tokens expire. */
  ban?: boolean | undefined;
}

export interface UsageParams {
  /** Inclusive start date (UTC), `2026-11-01`. */
  from: string;
  /** Inclusive end date (UTC). At most 92 days after `from`. */
  to: string;
  granularity?: 'day' | 'month' | undefined;
  /** Omit to sum all regions. */
  region?: RegionId | undefined;
}

export interface ListDeliveriesParams extends PageParams {
  status?: DeliveryStatus | undefined;
}

export interface ListEventsParams extends PageParams {
  type?: EventType | undefined;
  /** Only events created at or after this time (a Date or an RFC 3339 string). */
  since?: Date | string | undefined;
}

export interface ListIncidentsParams extends PageParams, RegionParams {
  room?: RoomName | undefined;
  since?: Date | string | undefined;
}

type Query = Record<string, string | number | boolean | undefined>;

interface Call {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  /** Starts with `/v1/`; segments already escaped. */
  path: string;
  query?: Query | undefined;
  body?: unknown;
  /**
   * Marks a POST that may be repeated after a 5xx or a network error because
   * repeating it changes nothing (minting a token, setting a mute state).
   * Other POSTs are retried only on 429, where the server did not process
   * the request.
   */
  safePost?: boolean;
  /** Public requests carry no Authorization header. */
  public?: boolean;
  /**
   * A DELETE whose end state is "it is not there": a 404 after a try that may
   * have gone through (a 5xx, a network failure) means that try did it.
   */
  goneIsDone?: boolean;
  options?: RequestOptions | undefined;
}

type Send = <T>(call: Call) => Promise<T>;

function roomPath(room: RoomName): string {
  if (!isValidRoom(room)) throw new ValidationError('room', 'must be 1-128 characters of A-Z a-z 0-9 _ . : -');
  return `/v1/rooms/${encodeURIComponent(room)}`;
}

function participantPath(room: RoomName, identity: Identity): string {
  const base = roomPath(room);
  if (!isValidIdentity(identity)) throw new ValidationError('identity', 'must be 1-128 characters of A-Z a-z 0-9 _ . : @ -');
  return `${base}/participants/${encodeURIComponent(identity)}`;
}

function idSegment(field: string, id: string): string {
  if (typeof id !== 'string' || id === '' || id.length > 128) throw new ValidationError(field, 'is required');
  return encodeURIComponent(id);
}

function since(value: Date | string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new ValidationError('since', 'is not a valid date');
    return value.toISOString();
  }
  return value;
}

/** Follows `nextCursor` until the last page. */
async function* paginate<T>(cursor: string | undefined, fetchPage: (cursor: string | undefined) => Promise<Page<T>>): AsyncGenerator<T, void, undefined> {
  // Every cursor already followed: one that comes back (A, B, A) would go round for ever.
  const seen = new Set<string>();
  if (cursor) seen.add(cursor);
  for (;;) {
    const page = await fetchPage(cursor);
    yield* page.data;
    const next = page.nextCursor;
    if (next === null || next === undefined || next === '' || seen.has(next)) return;
    seen.add(next);
    cursor = next;
  }
}

/** `POST /v1/tokens`: tokens minted by the server. `AccessToken` does the same locally. */
export class TokensApi {
  readonly #send: Send;
  /** @internal */
  constructor(send: Send) {
    this.#send = send;
  }

  /**
   * Mints a connection token on the server. Unlike local signing, the server
   * fills in the project's default region and checks the account and the region.
   */
  create(request: TokenRequest, options?: RequestOptions): Promise<TokenResponse> {
    // Safe to repeat: minting has no side effect on the server.
    return this.#send({ method: 'POST', path: '/v1/tokens', body: request, safePost: true, options });
  }
}

export class RegionsApi {
  readonly #send: Send;
  /** @internal */
  constructor(send: Send) {
    this.#send = send;
  }

  /** Lists every region. The endpoint is public: the API key is not sent. */
  async list(options?: RequestOptions): Promise<Region[]> {
    const res = await this.#send<{ data: Region[] }>({ method: 'GET', path: '/v1/regions', public: true, options });
    return res.data;
  }
}

export class RoomsApi {
  readonly #send: Send;
  /** @internal */
  constructor(send: Send) {
    this.#send = send;
  }

  /** One page of active rooms. */
  list(params: ListRoomsParams = {}, options?: RequestOptions): Promise<Page<Room>> {
    return this.#send({ method: 'GET', path: '/v1/rooms', query: { region: params.region, cursor: params.cursor, limit: params.limit }, options });
  }

  /** Every active room, fetching pages as needed: `for await (const room of client.rooms.listAll())`. */
  listAll(params: ListRoomsParams = {}, options?: RequestOptions): AsyncGenerator<Room, void, undefined> {
    return paginate(params.cursor, (cursor) => this.list({ ...params, cursor }, options));
  }

  /** An active room. Throws an `ApiError` with code `not_found` when the room is not active. */
  get(room: RoomName, params: RegionParams = {}, options?: RequestOptions): Promise<Room> {
    return this.#send({ method: 'GET', path: roomPath(room), query: { region: params.region }, options });
  }

  /** Disconnects every participant. The room can be re-created by joining again. */
  close(room: RoomName, params: RegionParams = {}, options?: RequestOptions): Promise<void> {
    return this.#send({ method: 'DELETE', path: roomPath(room), query: { region: params.region }, goneIsDone: true, options });
  }

  /**
   * Sends a small message to the participants who have messages open. They
   * receive it without a sender. It is not stored: nobody gets it later.
   *
   * Throws an `ApiError` with code `not_found` when the room is not open or
   * none of the identities in `to` is in it. After `unavailable` or a network
   * error the message may have been delivered, so it is not sent again
   * automatically.
   */
  sendMessage(room: RoomName, request: SendMessageRequest, params: RegionParams = {}, options?: RequestOptions): Promise<void> {
    return this.#send({ method: 'POST', path: `${roomPath(room)}/messages`, query: { region: params.region }, body: request, options });
  }
}

export class ParticipantsApi {
  readonly #send: Send;
  /** @internal */
  constructor(send: Send) {
    this.#send = send;
  }

  /** One page of the participants of a room, earliest join first. */
  list(room: RoomName, params: ListParticipantsParams = {}, options?: RequestOptions): Promise<Page<Participant>> {
    return this.#send({
      method: 'GET',
      path: `${roomPath(room)}/participants`,
      query: { region: params.region, cursor: params.cursor, limit: params.limit },
      options,
    });
  }

  /** Every participant of a room, fetching pages as needed: `for await (const p of client.participants.listAll('standup'))`. */
  listAll(room: RoomName, params: ListParticipantsParams = {}, options?: RequestOptions): AsyncGenerator<Participant, void, undefined> {
    // Validate now, not on the first iteration, like the other methods.
    roomPath(room);
    return paginate(params.cursor, (cursor) => this.list(room, { ...params, cursor }, options));
  }

  /** Disconnects (kicks) a participant. With `ban: true` the identity cannot rejoin until its current tokens expire. */
  remove(room: RoomName, identity: Identity, params: RemoveParticipantParams = {}, options?: RequestOptions): Promise<void> {
    return this.#send({
      method: 'DELETE',
      path: participantPath(room, identity),
      query: { region: params.region, ban: params.ban ? true : undefined },
      // A 404 after an uncertain try means it did the kick, but not that a ban
      // was written: with ban the 404 is reported as it is.
      goneIsDone: !params.ban,
      options,
    });
  }

  /** Stops (`muted: true`) or resumes forwarding a participant's tracks. */
  mute(room: RoomName, identity: Identity, request: MuteParticipantRequest, params: RegionParams = {}, options?: RequestOptions): Promise<void> {
    // Safe to repeat: it sets a state.
    return this.#send({
      method: 'POST',
      path: `${participantPath(room, identity)}/mute`,
      query: { region: params.region },
      body: request,
      safePost: true,
      options,
    });
  }
}

export class UsageApi {
  readonly #send: Send;
  /** @internal */
  constructor(send: Send) {
    this.#send = send;
  }

  /** Usage of the project between two dates. */
  get(params: UsageParams, options?: RequestOptions): Promise<UsageReport> {
    if (!params || typeof params.from !== 'string' || typeof params.to !== 'string' || !params.from || !params.to) {
      throw new ValidationError('from', 'from and to are required (YYYY-MM-DD)');
    }
    return this.#send({
      method: 'GET',
      path: '/v1/usage',
      query: { from: params.from, to: params.to, granularity: params.granularity, region: params.region },
      options,
    });
  }
}

export class WebhooksApi {
  readonly #send: Send;
  /** @internal */
  constructor(send: Send) {
    this.#send = send;
  }

  /** Every webhook endpoint of the project. */
  async list(options?: RequestOptions): Promise<WebhookEndpoint[]> {
    const res = await this.#send<{ data: WebhookEndpoint[] }>({ method: 'GET', path: '/v1/webhooks', options });
    return res.data;
  }

  /**
   * Adds an endpoint. The signing secret is in this response only. Not
   * retried after a server or network error (a retry could create a second
   * endpoint); on such an error, `list()` before trying again.
   */
  create(input: WebhookEndpointInput, options?: RequestOptions): Promise<WebhookEndpointWithSecret> {
    return this.#send({ method: 'POST', path: '/v1/webhooks', body: input, options });
  }

  get(webhookId: string, options?: RequestOptions): Promise<WebhookEndpoint> {
    return this.#send({ method: 'GET', path: `/v1/webhooks/${idSegment('webhookId', webhookId)}`, options });
  }

  /** Changes the fields that are set. */
  update(webhookId: string, patch: WebhookEndpointPatch, options?: RequestOptions): Promise<WebhookEndpoint> {
    return this.#send({ method: 'PATCH', path: `/v1/webhooks/${idSegment('webhookId', webhookId)}`, body: patch, options });
  }

  delete(webhookId: string, options?: RequestOptions): Promise<void> {
    return this.#send({ method: 'DELETE', path: `/v1/webhooks/${idSegment('webhookId', webhookId)}`, goneIsDone: true, options });
  }

  /**
   * Returns a new signing secret. For 24 hours deliveries are signed with
   * both the old and the new secret. Never retried after a server or network
   * error: a second rotation would discard the secret of the first.
   */
  rotateSecret(webhookId: string, options?: RequestOptions): Promise<WebhookEndpointWithSecret> {
    return this.#send({ method: 'POST', path: `/v1/webhooks/${idSegment('webhookId', webhookId)}/rotate-secret`, options });
  }

  /** Queues a `webhook.test` event for this endpoint. */
  test(webhookId: string, options?: RequestOptions): Promise<WebhookDelivery> {
    return this.#send({ method: 'POST', path: `/v1/webhooks/${idSegment('webhookId', webhookId)}/test`, options });
  }

  /** One page of delivery attempts (kept 30 days). */
  listDeliveries(webhookId: string, params: ListDeliveriesParams = {}, options?: RequestOptions): Promise<Page<WebhookDelivery>> {
    return this.#send({
      method: 'GET',
      path: `/v1/webhooks/${idSegment('webhookId', webhookId)}/deliveries`,
      query: { status: params.status, cursor: params.cursor, limit: params.limit },
      options,
    });
  }

  /** Every delivery of an endpoint, fetching pages as needed. */
  listAllDeliveries(webhookId: string, params: ListDeliveriesParams = {}, options?: RequestOptions): AsyncGenerator<WebhookDelivery, void, undefined> {
    return paginate(params.cursor, (cursor) => this.listDeliveries(webhookId, { ...params, cursor }, options));
  }

  /** Queues a delivery again. The event keeps its `id`, so receivers can de-duplicate. */
  resendDelivery(webhookId: string, deliveryId: string, options?: RequestOptions): Promise<WebhookDelivery> {
    return this.#send({
      method: 'POST',
      path: `/v1/webhooks/${idSegment('webhookId', webhookId)}/deliveries/${idSegment('deliveryId', deliveryId)}/resend`,
      options,
    });
  }
}

export class EventsApi {
  readonly #send: Send;
  /** @internal */
  constructor(send: Send) {
    this.#send = send;
  }

  /** One page of recent events (kept 30 days), oldest first. Use it to recover events a webhook endpoint missed. */
  list(params: ListEventsParams = {}, options?: RequestOptions): Promise<Page<Event>> {
    return this.#send({
      method: 'GET',
      path: '/v1/events',
      query: { type: params.type, since: since(params.since), cursor: params.cursor, limit: params.limit },
      options,
    });
  }

  /** Every event that matches, fetching pages as needed. */
  listAll(params: ListEventsParams = {}, options?: RequestOptions): AsyncGenerator<Event, void, undefined> {
    return paginate(params.cursor, (cursor) => this.list({ ...params, cursor }, options));
  }
}

export class ModerationApi {
  readonly #send: Send;
  /** @internal */
  constructor(send: Send) {
    this.#send = send;
  }

  getSettings(options?: RequestOptions): Promise<ModerationSettings> {
    return this.#send({ method: 'GET', path: '/v1/moderation/settings', options });
  }

  /** Changes the fields that are set and returns the result. */
  updateSettings(patch: ModerationSettingsPatch, options?: RequestOptions): Promise<ModerationSettings> {
    return this.#send({ method: 'PATCH', path: '/v1/moderation/settings', body: patch, options });
  }

  /** One page of moderation incidents, newest first. Metadata only: purpleUMe does not store video frames. */
  listIncidents(params: ListIncidentsParams = {}, options?: RequestOptions): Promise<Page<ModerationIncident>> {
    if (params.room !== undefined && !isValidRoom(params.room)) {
      throw new ValidationError('room', 'must be 1-128 characters of A-Z a-z 0-9 _ . : -');
    }
    return this.#send({
      method: 'GET',
      path: '/v1/moderation/incidents',
      query: { region: params.region, room: params.room, since: since(params.since), cursor: params.cursor, limit: params.limit },
      options,
    });
  }

  /** Every incident that matches, fetching pages as needed. */
  listAllIncidents(params: ListIncidentsParams = {}, options?: RequestOptions): AsyncGenerator<ModerationIncident, void, undefined> {
    return paginate(params.cursor, (cursor) => this.listIncidents({ ...params, cursor }, options));
  }
}

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '[::1]' || /^127(?:\.[0-9]{1,3}){3}$/.test(hostname);
}

function codeForStatus(status: number): string {
  if (status === 400) return 'invalid_request';
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'internal';
  return 'unknown';
}

/** Reads a Retry-After header (seconds or an HTTP date) as seconds. */
function parseRetryAfter(value: string | null): number | undefined {
  if (value === null) return undefined;
  const v = value.trim();
  if (/^[0-9]{1,9}$/.test(v)) return Number(v);
  const date = Date.parse(v);
  if (v !== '' && !Number.isNaN(date)) return Math.max(0, Math.ceil((date - Date.now()) / 1000));
  return undefined;
}

/**
 * Builds the error of a non-2xx response. The `code` of the envelope is kept
 * as sent even when it is not in `API_ERROR_CODES` (the API may add codes);
 * without an envelope the code is derived from the status.
 */
function toApiError(status: number, headers: Headers, text: string): ApiError {
  let requestId = headers.get('x-request-id') ?? undefined;
  let retryAfter: number | undefined;
  let code = codeForStatus(status);
  let message = `HTTP ${status}`;
  try {
    const env = (JSON.parse(text) as { error?: { code?: unknown; message?: unknown; retryAfter?: unknown; requestId?: unknown } } | null)?.error;
    if (env && typeof env.code === 'string' && env.code !== '') {
      code = env.code;
      if (typeof env.message === 'string') message = env.message;
      if (typeof env.requestId === 'string' && env.requestId !== '') requestId = env.requestId;
      if (typeof env.retryAfter === 'number' && env.retryAfter > 0) retryAfter = env.retryAfter;
    }
  } catch {
    // Not our envelope: a proxy or load balancer answered.
  }
  retryAfter = parseRetryAfter(headers.get('retry-after')) ?? retryAfter;
  return new ApiError({ code, message, status, requestId, retryAfter });
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ConnectionError('aborted', 'The request was aborted.'));
    };
    // Named so tests can tell this timer from the per-attempt timeout.
    const timer = setTimeout(function retryWait() {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Client of the purpleUMe REST API.
 *
 * ```ts
 * const client = new PurpleumeClient({ apiSecret: process.env.PURPLEUME_API_SECRET! });
 * for await (const room of client.rooms.listAll()) console.log(room.name);
 * ```
 */
export class PurpleumeClient {
  /** Id of the API key (`key_...`) the client authenticates with. */
  readonly keyId: string;
  readonly baseUrl: string;

  readonly tokens: TokensApi;
  readonly regions: RegionsApi;
  readonly rooms: RoomsApi;
  readonly participants: ParticipantsApi;
  readonly usage: UsageApi;
  readonly webhooks: WebhooksApi;
  readonly events: EventsApi;
  readonly moderation: ModerationApi;

  // Private fields do not show up in console.log or JSON.stringify.
  readonly #apiSecret: string;
  readonly #timeoutMs: number;
  readonly #maxRetries: number;
  readonly #fetch: typeof fetch;
  readonly #userAgent: string;

  constructor(options: ClientOptions) {
    if (options === null || typeof options !== 'object') throw new ValidationError('options', 'must be an object');
    this.keyId = keyIdFromSecret(options.apiSecret);
    this.#apiSecret = options.apiSecret;

    let url: URL;
    try {
      url = new URL(options.baseUrl ?? DEFAULT_BASE_URL);
    } catch {
      throw new ValidationError('baseUrl', 'must be an absolute URL');
    }
    if (url.search !== '' || url.hash !== '' || url.username !== '' || url.password !== '') {
      throw new ValidationError('baseUrl', 'must not contain a query, a fragment or credentials');
    }
    if (url.protocol === 'http:') {
      if (!options.allowInsecureHttp && !isLoopback(url.hostname)) {
        throw new ValidationError('baseUrl', 'must use https (http is accepted for loopback hosts only)');
      }
    } else if (url.protocol !== 'https:') {
      throw new ValidationError('baseUrl', 'must use https');
    }
    this.baseUrl = `${url.origin}${url.pathname.replace(/\/+$/, '')}`;

    this.#timeoutMs = checkTimeoutMs(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    this.#maxRetries = checkMaxRetries(options.maxRetries ?? DEFAULT_MAX_RETRIES);
    const f = options.fetch ?? globalThis.fetch;
    if (typeof f !== 'function') throw new ValidationError('fetch', 'no global fetch found; use Node 18 or later, or pass one');
    this.#fetch = f;
    const suffix = options.userAgent ?? '';
    if (/[\r\n]/.test(suffix)) throw new ValidationError('userAgent', 'must not contain line breaks');
    this.#userAgent = `purpleume-node/${VERSION}${suffix ? ` ${suffix}` : ''}`;

    const send: Send = (call) => this.#request(call);
    this.tokens = new TokensApi(send);
    this.regions = new RegionsApi(send);
    this.rooms = new RoomsApi(send);
    this.participants = new ParticipantsApi(send);
    this.usage = new UsageApi(send);
    this.webhooks = new WebhooksApi(send);
    this.events = new EventsApi(send);
    this.moderation = new ModerationApi(send);
  }

  async #request<T>(call: Call): Promise<T> {
    let url = this.baseUrl + call.path;
    if (call.query) {
      const qs = new URLSearchParams();
      for (const [key, value] of Object.entries(call.query)) {
        if (value !== undefined && value !== null && value !== '') qs.set(key, String(value));
      }
      const s = qs.toString();
      if (s) url += `?${s}`;
    }
    const payload = call.body === undefined ? undefined : JSON.stringify(call.body);
    const signal = call.options?.signal;
    // The same limits as the client's own: Infinity retries would never end on a 429.
    const timeoutMs = call.options?.timeoutMs === undefined ? this.#timeoutMs : checkTimeoutMs(call.options.timeoutMs);
    const maxRetries = call.options?.maxRetries === undefined ? this.#maxRetries : checkMaxRetries(call.options.maxRetries);
    const repeatable = call.method !== 'POST' || call.safePost === true;

    // An earlier try may have been applied: it ended in a 5xx or without a response.
    let uncertain = false;
    for (let attempt = 0; ; attempt++) {
      const last = attempt >= maxRetries;
      let res: { status: number; headers: Headers; text: string | undefined };
      try {
        res = await this.#attempt(call, url, payload, timeoutMs, signal);
      } catch (err) {
        if (err instanceof ConnectionError && err.code !== 'aborted' && !last && repeatable) {
          uncertain = true;
          await sleep(backoff(attempt), signal);
          continue;
        }
        throw err;
      }
      if (res.status === 404 && uncertain && call.goneIsDone) return undefined as T;
      if (res.text === undefined) {
        // Not retried: the same request would get the same answer.
        throw invalidResponse(res.status, res.headers, `The response of ${call.method} ${call.path} is larger than ${MAX_RESPONSE_BYTES} bytes.`);
      }
      if (res.status >= 200 && res.status < 300) {
        if (res.status === 204 || res.text === '') return undefined as T;
        try {
          return JSON.parse(res.text) as T;
        } catch (cause) {
          throw invalidResponse(res.status, res.headers, `The response of ${call.method} ${call.path} is not JSON.`, cause);
        }
      }
      const error = toApiError(res.status, res.headers, res.text);
      if (last) throw error;
      let wait: number;
      if (res.status === 429) {
        // Not processed, so any method may be repeated.
        wait = error.retryAfter !== undefined && error.retryAfter > 0 ? error.retryAfter * 1000 : backoff(attempt);
      } else if (res.status >= 500 && repeatable) {
        uncertain = true;
        wait = Math.max(backoff(attempt), (error.retryAfter ?? 0) * 1000);
      } else {
        throw error;
      }
      if (wait > MAX_RETRY_AFTER_MS) throw error;
      await sleep(wait, signal);
    }
  }

  /** Sends the request once and returns the whole response. */
  async #attempt(
    call: Call,
    url: string,
    payload: string | undefined,
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<{ status: number; headers: Headers; text: string | undefined }> {
    if (signal?.aborted) throw new ConnectionError('aborted', 'The request was aborted.');
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(function attemptTimeout() {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const headers: Record<string, string> = { accept: 'application/json', 'user-agent': this.#userAgent };
    if (payload !== undefined) headers['content-type'] = 'application/json';
    if (!call.public) headers['authorization'] = `Bearer ${this.#apiSecret}`;
    try {
      const init: RequestInit = { method: call.method, headers, signal: controller.signal, redirect: 'manual' };
      if (payload !== undefined) init.body = payload;
      const res = await this.#fetch(url, init);
      return { status: res.status, headers: res.headers, text: await readCapped(res, MAX_RESPONSE_BYTES) };
    } catch (cause) {
      if (timedOut) throw new ConnectionError('timeout', `${call.method} ${call.path} timed out after ${timeoutMs} ms.`, { cause });
      if (signal?.aborted) throw new ConnectionError('aborted', 'The request was aborted.', { cause });
      // The cause is kept for debugging; it never contains the secret (headers are not part of fetch errors).
      throw new ConnectionError('network_error', `${call.method} ${call.path} failed: ${describe(cause)}`, { cause });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }
}

/**
 * The body as text, or `undefined` when it is larger than `limit` bytes
 * (what is left of it is not read).
 */
async function readCapped(res: Response, limit: number): Promise<string | undefined> {
  const declared = Number(res.headers.get('content-length') ?? NaN);
  if (Number.isFinite(declared) && declared > limit) {
    await res.body?.cancel().catch(() => undefined);
    return undefined;
  }
  if (!res.body) return await res.text();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

/**
 * A response the SDK cannot read (not JSON, or too large): an `ApiError`
 * with code `invalid_response` and the response's status, as in the Go and
 * Python SDKs.
 */
function invalidResponse(status: number, headers: Headers, message: string, cause?: unknown): ApiError {
  return new ApiError({ code: 'invalid_response', message, status, requestId: headers.get('x-request-id') ?? undefined, cause });
}

function describe(err: unknown): string {
  if (!(err instanceof Error)) return 'network error';
  const cause = (err as { cause?: unknown }).cause;
  const code = cause !== null && typeof cause === 'object' ? (cause as { code?: unknown }).code : undefined;
  return typeof code === 'string' ? `${err.message} (${code})` : err.message;
}

/** The wait before retry number `attempt + 1`: capped exponential with jitter (50-100 % of the step). */
function backoff(attempt: number): number {
  const step = Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * 2 ** attempt);
  return Math.round(step * (0.5 + 0.5 * Math.random()));
}
