// Compiled (not run) by scripts/build.mjs: the package as an ESM consumer
// sees it, resolved by name through "exports".
import { AccessToken, ApiError, PurpleumeClient, verifyWebhook } from '@purpleume/server';
import type { Event, Room } from '@purpleume/server';

const token: string = new AccessToken({ apiSecret: 'pum_sk_...' }).mint({ room: 'standup', identity: 'user-42' });
const client = new PurpleumeClient({ apiSecret: 'pum_sk_...' });
const rooms: AsyncGenerator<Room, void, undefined> = client.rooms.listAll();
const event: Event = verifyWebhook(Buffer.alloc(0), 't=1,v1=00', 'whsec_...');
if (event.type === 'moderation.flagged') {
  const score: number = event.data.score;
  void score;
}
const status: number = new ApiError({ code: 'not_found', message: '', status: 404 }).status;
void [token, rooms, status];

// @ts-expect-error -- proves the types resolved: an untyped module would accept this
void new AccessToken({ apiSecret: 42 });
