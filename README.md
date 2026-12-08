# @purpleume/server

Server SDK for [purpleUMe](https://purpleume.com), real-time video with built-in video moderation.

It does three things, none of which touch media:

- **mint connection tokens** locally, without a network call,
- **call the REST API** (rooms, participants, usage, webhooks, events, moderation),
- **verify webhook deliveries** and give you typed events.

Use it on your server only. The API key secret (`pum_sk_...`) must never reach a browser or a
mobile app; those use the client SDKs with a token minted here.

- Node.js 18 or later. Zero runtime dependencies (global `fetch`, `node:crypto`).
- ESM and CommonJS, with TypeScript types for both.

## Install

```sh
npm install @purpleume/server
```

Preview release (`0.1.0-beta.2`) during beta testing: the API can still change between preview versions.
The first published version already supports the region `global` (the default for locally signed tokens).

```ts
import { AccessToken, PurpleumeClient, verifyWebhook } from '@purpleume/server';
// or: const { AccessToken, PurpleumeClient, verifyWebhook } = require('@purpleume/server');
```

## Mint a token for a browser client

A connection token lets one participant join one room in one region. Signing is local: the SDK
derives the signing key from your API key secret and makes no request.

```ts
import { AccessToken } from '@purpleume/server';

const accessToken = new AccessToken({ apiSecret: process.env.PURPLEUME_API_SECRET! });

// In your own, authenticated endpoint:
const token = accessToken.mint({
  room: 'standup',          // 1-128 characters of A-Z a-z 0-9 _ . : -
  identity: 'user-42',      // your id for the participant; A-Z a-z 0-9 _ . : @ -
  ttl: 600,                 // seconds, 60 to 86400; default 3600
  name: 'Aiko',             // optional display name (at most 128 characters)
  metadata: '{"role":"host"}', // optional opaque string (at most 1024 characters)
});
// Send `token` to the browser; there: `await room.connect(token)`.
```

`createToken(apiSecret, options)` is a one-line form of the same.

Options:

| Option | Meaning |
| --- | --- |
| `room`, `identity` | Required |
| `region` | Normally left out: the default `'global'` lets purpleUMe place the room, and the client connects to `wss://global.rtc.purpleume.com/rtc`. A locally signed token never falls back to the project's default region. `client.regions.list()` lists the regions |
| `ttl` | Lifetime in seconds. Expiry does not disconnect a participant who already joined |
| `grants` | `{ publish?, subscribe?, sources?, message? }`. Everything omitted is allowed. `sources: []` allows no source at all. `message` allows sending messages to the room (receiving needs no grant) |
| `moderation` | `true` turns moderation on for this participant's video even where the project's setting is off; `false` turns it off only if the project allows token overrides |
| `maxResolution` | The room's maximum resolution: `'audio'`, `'720p'` (the default when omitted), `'1080p'` (Business plan) or `'2160p'` (4K, Enterprise plan). The first participant fixes the room's class; a value above the project's plan is refused when joining. `''` is the same as omitting it |
| `moderationMode` | The room's moderation mode: `'auto'` (one frame every 1-5 seconds) or `'fixed'` (one frame every second, paid plans). Omitted (or `''`) keeps the project's setting. Honoured only if the project allows token overrides; the first participant fixes the room's mode |
| `jti`, `now` | Token id and issue time. For tests; by default a fresh ULID and the current time |

A viewer who may watch but not publish:

```ts
accessToken.mint({ room: 'town-hall', identity: 'viewer-7', grants: { publish: false } });
```

Invalid input throws a `ValidationError` (with `field`) before anything is signed. The checks are
the server's own, so the SDK never produces a token the media server would refuse for its shape.

`decodeToken(token)` returns `{ header, claims }` for debugging. It does **not** verify the
signature or the expiry: never base a decision on it.

If you would rather have the server mint the token (it fills in the project's default region and
checks the account and the region), use `client.tokens.create({ room, identity })`.

## Mint a token for WHIP ingest

An encoder (OBS Studio, GStreamer, FFmpeg) publishes into a room over WHIP with the same kind of
token as its bearer token: the token is the stream key.

```ts
const region = 'global'; // the default
const token = accessToken.mint({
  room: 'keynote',
  identity: 'studio-encoder',
  region,
  // Checked on every (re)connect of the encoder, never while a session runs:
  // cover the event plus a margin. The maximum is 24 hours.
  ttl: 4 * 3600,
  name: 'Studio',
  grants: { publish: true, subscribe: false, sources: ['camera', 'microphone'] },
});

const whipUrl = `https://${region}.rtc.purpleume.com/whip`;
// OBS: Service "WHIP", Server = whipUrl, Bearer Token = token.
```

Mint one token per stream, treat it like a password, and to cut a stream off remove the
participant (`client.participants.remove(room, identity, { ban: true })`).

## List rooms and kick a participant

```ts
import { PurpleumeClient } from '@purpleume/server';

const client = new PurpleumeClient({ apiSecret: process.env.PURPLEUME_API_SECRET! });

// One page...
const page = await client.rooms.list({ limit: 50 });
console.log(page.data, page.nextCursor);

// ...or every room, fetching pages as needed.
for await (const room of client.rooms.listAll()) {
  console.log(room.name, room.participantCount);
}

// Participants page the same way (default 100 per page, at most 500).
const first = await client.participants.list('standup', { limit: 500 });
for await (const p of client.participants.listAll('standup')) {
  console.log(p.identity, p.connection);
}

// Kick. With `ban: true` the identity cannot rejoin until its current tokens expire.
await client.participants.remove('standup', 'user-42', { ban: true });

// Stop forwarding someone's microphone without removing them.
await client.participants.mute('standup', 'user-7', { muted: true, sources: ['microphone'] });
```

`region` defaults to the project's default region everywhere it is optional.

### All operations

| Call | HTTP |
| --- | --- |
| `client.tokens.create(request)` | `POST /v1/tokens` |
| `client.regions.list()` | `GET /v1/regions` (public: the secret is not sent). Each region lists its `edges`, which users normally connect through, and its `cores` (`global`: Fremont, Amsterdam), a cover the client SDKs connect to only when no edge can be used |
| `client.rooms.list(params?)`, `.listAll(params?)` | `GET /v1/rooms` |
| `client.rooms.get(room, { region }?)` | `GET /v1/rooms/{room}` |
| `client.rooms.close(room, { region }?)` | `DELETE /v1/rooms/{room}` |
| `client.rooms.sendMessage(room, { payload, topic?, to? }, { region }?)` | `POST /v1/rooms/{room}/messages` |
| `client.participants.list(room, { region, cursor, limit }?)`, `.listAll(room, params?)` | `GET /v1/rooms/{room}/participants` |
| `client.participants.remove(room, identity, { region, ban }?)` | `DELETE /v1/rooms/{room}/participants/{identity}` |
| `client.participants.mute(room, identity, { muted, sources }, { region }?)` | `POST .../participants/{identity}/mute` |
| `client.usage.get({ from, to, granularity, region })` | `GET /v1/usage` (`freeTier` is per billing period: `periodStart` / `periodEnd`) |
| `client.webhooks.list()`, `.create(input)`, `.get(id)`, `.update(id, patch)`, `.delete(id)` | `/v1/webhooks`, `/v1/webhooks/{id}` |
| `client.webhooks.rotateSecret(id)` | `POST /v1/webhooks/{id}/rotate-secret` |
| `client.webhooks.test(id)` | `POST /v1/webhooks/{id}/test` |
| `client.webhooks.listDeliveries(id, params?)`, `.listAllDeliveries(id, params?)` | `GET /v1/webhooks/{id}/deliveries` |
| `client.webhooks.resendDelivery(id, deliveryId)` | `POST .../deliveries/{deliveryId}/resend` |
| `client.events.list(params?)`, `.listAll(params?)` | `GET /v1/events` |
| `client.moderation.getSettings()`, `.updateSettings(patch)` | `/v1/moderation/settings` |
| `client.moderation.listIncidents(params?)`, `.listAllIncidents(params?)` | `GET /v1/moderation/incidents` |

`list` returns one page, `{ data, nextCursor }` (`nextCursor` is `null` on the last page).
`listAll` is an async iterator over every item. Every method takes a last argument
`{ signal?, timeoutMs?, maxRetries? }`.

Client options:

| Option | Default | |
| --- | --- | --- |
| `apiSecret` | required | `pum_sk_...` |
| `baseUrl` | `https://api.purpleume.com` | `http://` is accepted for loopback hosts only, unless `allowInsecureHttp: true` |
| `timeoutMs` | `30000` | Time limit of one attempt |
| `maxRetries` | `2` | `0` disables retries |
| `fetch` | global `fetch` | Inject your own (proxy, instrumentation) |
| `userAgent` | | Appended to `purpleume-node/<version>` |

## Receive and verify a webhook

purpleUMe POSTs each event as JSON with a `Purpleume-Signature: t=<unix>,v1=<hex>` header.
`verifyWebhook` checks the signature in constant time, rejects timestamps more than 5 minutes
old or in the future, accepts either secret while a rotation overlaps (two `v1` values), and
returns the typed event. It throws a `WebhookSignatureError` (`reason`: `format`, `mismatch`,
`expired` or `payload`) otherwise.

**The signature covers the raw bytes of the body.** Read the body before any JSON parser touches
it; `JSON.stringify(req.body)` does not reproduce it.

Plain `node:http`:

```ts
import { createServer } from 'node:http';
import { WebhookSignatureError, readRawBody, verifyWebhookRequest } from '@purpleume/server';

const secret = process.env.PURPLEUME_WEBHOOK_SECRET!; // whsec_..., shown once when the endpoint is created

createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/webhooks/purpleume') return res.writeHead(404).end();
  try {
    const event = verifyWebhookRequest(await readRawBody(req), req.headers, secret);

    switch (event.type) {                 // narrows event.data
      case 'participant.joined':
        console.log(event.data.participant.identity, 'joined', event.data.room.name);
        break;
      case 'moderation.flagged':
        console.log(event.data.category, event.data.score, event.data.action);
        break;
      case 'room.finished':
        console.log(event.data.usage?.participantMinutes);
        break;
      default:
        break;                             // keep a default: new event types can appear
    }
    res.writeHead(204).end();
  } catch (err) {
    res.writeHead(err instanceof WebhookSignatureError ? 400 : 500).end();
  }
}).listen(3000);
```

Getting the raw body in frameworks:

```ts
// Express: use express.raw for this route, mounted BEFORE express.json().
app.post('/webhooks/purpleume', express.raw({ type: 'application/json' }), (req, res) => {
  const event = verifyWebhookRequest(req.body /* a Buffer */, req.headers, secret);
  res.sendStatus(204);
});

// Fastify: keep the body as a Buffer for this content type.
fastify.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
fastify.post('/webhooks/purpleume', (req, reply) => {
  const event = verifyWebhookRequest(req.body as Buffer, req.headers, secret);
  reply.code(204).send();
});

// Next.js (App Router, app/webhooks/purpleume/route.ts): read the text, pass the Headers object.
export async function POST(request: Request) {
  const event = verifyWebhookRequest(await request.text(), request.headers, secret);
  return new Response(null, { status: 204 });
}
```

Rules of the road:

- Answer `2xx` within 10 seconds; anything else is retried (up to 8 attempts over about a day).
  Do slow work after responding.
- Deliveries are not ordered and may repeat. De-duplicate on `event.id`, which never changes
  across retries and resends.
- Missed something? `client.events.listAll({ since })` lists the last 30 days.
- `verifyWebhook(rawBody, signatureHeader, secret, { toleranceSeconds, now })` is the underlying
  function if you have the header value yourself. `signWebhook(body, secret, timestamp)` produces
  a valid header, for tests of your own receiver.
- An empty `secret` throws: a missing environment variable must not turn verification off.

Event types and their `data`:

| `type` | `data` |
| --- | --- |
| `room.started`, `room.finished` | `RoomEventData` (`usage` on `room.finished`) |
| `participant.joined`, `participant.left` | `ParticipantEventData` (`reason`, `durationSeconds` on `participant.left`) |
| `track.published`, `track.unpublished` | `TrackEventData` |
| `moderation.flagged` | `ModerationFlaggedData` |
| `moderation.unavailable`, `moderation.recovered` | `ModerationAvailabilityData` |
| `moderation.paused` | `ModerationPausedData` (`reason` `quota` / `review`, `room` and `resumesAt` may be null; no video is analysed; it keeps flowing with fail mode `open`) |
| `moderation.resumed` | `ModerationResumedData` |
| `usage.free_tier_threshold` | `FreeTierThresholdData` (`meter`, `percent`, `used`, `included`, and the billing period `periodStart` / `periodEnd`; `event.region` is `null`) |
| `webhook.test` | `WebhookTestData` |

## Error handling and retries

```ts
import { ApiError, ConnectionError, ValidationError } from '@purpleume/server';

try {
  await client.rooms.get('standup');
} catch (err) {
  if (err instanceof ApiError) {
    // err.code       stable, machine-readable: 'not_found', 'rate_limited', 'forbidden', ...
    // err.status     HTTP status
    // err.message    for humans; may change
    // err.requestId  quote it when contacting support
    // err.retryAfter seconds the server asked to wait (429, sometimes 503)
    if (err.code === 'not_found') return null; // the room is not active
  } else if (err instanceof ConnectionError) {
    // err.code: 'network_error' | 'timeout' | 'aborted'
  } else if (err instanceof ValidationError) {
    // err.field: the argument the SDK rejected before sending anything
  }
  throw err;
}
```

The documented REST codes are in `API_ERROR_CODES` (the `ApiErrorCode` type): `invalid_request`,
`unauthorized`, `forbidden`, `account_suspended`, `not_found`, `rate_limited`, `limit_exceeded`,
`region_unknown`, `region_at_capacity`, `moderation_unavailable_in_region`, `payment_method_required`,
`webhook_disabled` (409: test send or resend to a disabled endpoint) and `internal`. The API may add
codes: an unknown code is passed through unchanged in `err.code` (`isKnownApiErrorCode(err.code)` is
then `false`), so decide on it by `err.status`. A response the SDK cannot read (a 2xx that is not
JSON, or a body larger than 16 MiB) is an `ApiError` with code `invalid_response` and the response's
status, as in the Go and Python SDKs.

Every error extends `PurpleumeError` and has a `code`. The API secret is never logged and never
part of an error message; a client or an `AccessToken` printed with `console.log` does not show it.

What is retried automatically (at most `maxRetries` times, default 2):

| Situation | Retried for | Wait |
| --- | --- | --- |
| `429` | every method (the request was not processed) | `Retry-After`; if it exceeds 60 s the error is thrown instead |
| `5xx`, network error, timeout | `GET`, `DELETE`, `PATCH`, and the two `POST`s that are safe to repeat: `tokens.create` and `participants.mute` | 0.5 s, 1 s, 2 s ... capped at 8 s, with jitter; at least `Retry-After` if the response has one |
| other `4xx`, redirects | never | |

`webhooks.create`, `webhooks.rotateSecret`, `webhooks.test` and `webhooks.resendDelivery` are
**not** repeated after a `5xx` or a network error, because the first attempt may have taken
effect (a second endpoint, a second rotation that discards the first new secret, a duplicate
delivery). After such an error, look before trying again (`webhooks.list()`, `listDeliveries`).

`rooms.close`, `participants.remove` (without `ban`) and `webhooks.delete` resolve normally when a
retry gets `404` after a `5xx` or a network error: the first attempt did the work. A `404` at the
first attempt, or after a kick with `ban: true` (the ban may not have been written), is thrown as
`not_found`.

Cancel a call, including its waits, with an `AbortSignal`:

```ts
await client.rooms.list({}, { signal: AbortSignal.timeout(5_000), maxRetries: 0 });
```

## Example

[`examples/server.mjs`](examples/server.mjs) is a complete token server and webhook receiver on
plain `node:http`:

```sh
PURPLEUME_API_SECRET=pum_sk_... PURPLEUME_WEBHOOK_SECRET=whsec_... node examples/server.mjs
curl 'http://localhost:3000/token?room=standup&identity=user-42'
```

## Notes on the token format

Tokens are EdDSA (Ed25519) JWTs. The signing key is not the API key secret but an Ed25519 key
derived from it: `keyMaterial = HMAC-SHA256(secret, "rtc-token-v1")` (`deriveTokenKeyMaterial`), then
the 32-byte seed `HMAC-SHA256(keyMaterial, "rtc-token-ed25519-v1")` (`deriveSigningKey`, `deriveSigningSeed`).
The key material signs tokens: keep it as secret as the API secret. `deriveVerifyKey` is its deprecated
old name and will be removed in a later version.
purpleUMe's media servers hold only the public key (`accessToken.publicKey`, `derivePublicKey`),
which verifies tokens but cannot create them. The key id (`key_<ULID>`) in `kid` and `iss` is taken
from the secret (`pum_sk_<ULID>_<random>`). Signing uses `node:crypto` (Ed25519 is built into
Node.js 18 and later). Ed25519 signatures are deterministic, so for a given input the SDK produces
exactly the bytes the purpleUMe server and the Go and Python SDKs produce (same claim order, same JSON escaping; the
line and paragraph separators U+2028 / U+2029, which `JSON.stringify` writes raw, are escaped as
the server does). `name` and `metadata` must be well-formed Unicode: a string with a lone
surrogate is rejected rather than signed differently.

## Development

```sh
npm install
npm run typecheck
npm test          # vitest: token and signature vectors, REST client against a local stub, type tests
npm run build     # tsup (ESM + CJS) and tsc (declarations) into dist/
```

`test/testdata/` holds copies of the canonical test vectors of the purpleUMe server
(`internal/token/testdata/vectors.json`, `internal/webhook/testdata/signature_vectors.json`) and
of `sdk/go/testdata/extra_token_vectors.json`. A test fails when a copy differs from its source.

## License

Apache License 2.0 (`Apache-2.0`). Copyright 2026 Purple Computer, Inc. See [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE).
Copyright 2026 Purple Computer, Inc.
