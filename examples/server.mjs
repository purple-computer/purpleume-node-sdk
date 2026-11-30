// A token server and a webhook receiver on plain node:http (no framework).
//
//   npm run build            (once, inside sdk/node, when running from the repository)
//   PURPLEUME_API_SECRET=pum_sk_... PURPLEUME_WEBHOOK_SECRET=whsec_... node examples/server.mjs
//
//   GET  /token?room=standup&identity=user-42   -> {"token": "...", "region": "global"}   (for the browser SDK)
//   GET  /whip-token?room=standup&identity=obs  -> {"token": "...", "url": "https://global.rtc.purpleume.com/whip"}
//   POST /webhooks/purpleume                    <- purpleUMe delivers events here
//
// In a real application, authenticate the caller of /token and /whip-token
// and decide the room and identity yourself: whoever gets a token can join.
import { createServer } from 'node:http';

import { AccessToken, BodyTooLargeError, ValidationError, WebhookSignatureError, readRawBody, verifyWebhookRequest } from '@purpleume/server';

const apiSecret = process.env.PURPLEUME_API_SECRET;
const webhookSecret = process.env.PURPLEUME_WEBHOOK_SECRET;
const region = process.env.PURPLEUME_REGION ?? 'global';
const port = Number(process.env.PORT ?? 3000);
if (!apiSecret || !webhookSecret) {
  console.error('Set PURPLEUME_API_SECRET and PURPLEUME_WEBHOOK_SECRET.');
  process.exit(1);
}

// Signing is local: no request to purpleUMe is made when a token is minted.
const accessToken = new AccessToken({ apiSecret });

// Deliveries can repeat; remember the ids already handled. Use your database
// in production (a unique index on the event id is enough).
const seen = new Set();

const json = (res, status, value) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
};

function handleEvent(event) {
  switch (event.type) {
    case 'participant.joined':
      console.log(`${event.data.participant.identity} joined ${event.data.room.name}`);
      break;
    case 'participant.left':
      console.log(`${event.data.participant.identity} left ${event.data.room.name} (${event.data.reason})`);
      break;
    case 'room.finished':
      console.log(`room ${event.data.room.name} finished: ${event.data.usage?.participantMinutes ?? 0} participant minutes`);
      break;
    case 'moderation.flagged':
      console.log(`flagged ${event.data.category} (${event.data.score}) in ${event.data.room.name}: ${event.data.action}`);
      break;
    case 'webhook.test':
      console.log(`test event: ${event.data.message ?? ''}`);
      break;
    default:
      // Other types, including ones added after this SDK was released.
      console.log(`event ${event.type}`);
  }
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://localhost');

    if (req.method === 'GET' && url.pathname === '/token') {
      const token = accessToken.mint({
        room: url.searchParams.get('room') ?? '',
        identity: url.searchParams.get('identity') ?? '',
        region,
        ttl: 600, // long enough to join; a participant who joined is not disconnected at expiry
      });
      return json(res, 200, { token, region });
    }

    if (req.method === 'GET' && url.pathname === '/whip-token') {
      // The token is the stream key of a WHIP encoder (OBS, GStreamer, FFmpeg).
      // It is checked on every (re)connect, so it must outlive the stream:
      // event length plus a margin, 24 hours at most.
      const token = accessToken.mint({
        room: url.searchParams.get('room') ?? '',
        identity: url.searchParams.get('identity') ?? '',
        region,
        ttl: 4 * 3600,
        name: 'Studio encoder',
        grants: { publish: true, subscribe: false, sources: ['camera', 'microphone'] },
      });
      return json(res, 200, { token, url: `https://${region}.rtc.purpleume.com/whip` });
    }

    if (req.method === 'POST' && url.pathname === '/webhooks/purpleume') {
      // The signature covers the bytes as sent: read them raw, parse nothing first.
      const rawBody = await readRawBody(req);
      const event = verifyWebhookRequest(rawBody, req.headers, webhookSecret);
      if (!seen.has(event.id)) {
        seen.add(event.id);
        handleEvent(event);
      }
      // Answer 2xx within 10 seconds; do slow work after responding.
      res.writeHead(204).end();
      return;
    }

    json(res, 404, { error: 'not found' });
  } catch (err) {
    if (err instanceof WebhookSignatureError) return json(res, 400, { error: 'invalid signature' });
    if (err instanceof BodyTooLargeError) return json(res, 413, { error: 'body too large' });
    if (err instanceof ValidationError) return json(res, 400, { error: err.message });
    console.error(err);
    json(res, 500, { error: 'internal error' });
  }
});

server.listen(port, () => console.log(`listening on http://localhost:${port}`));
