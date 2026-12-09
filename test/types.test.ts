// Type-level tests. They are checked by `npm run typecheck` (tsc) as well as
// by vitest; the runtime assertions only keep the file a valid test suite.
import { describe, expectTypeOf, it } from 'vitest';

import { EVENT_TYPES, signWebhook, verifyWebhook } from '../src/index.js';
import type {
  ApiError,
  Event,
  EventOf,
  EventType,
  FreeTierThresholdData,
  ModerationAvailabilityData,
  ModerationFlaggedData,
  ModerationIncident,
  ModerationPausedData,
  ModerationResumedData,
  ModerationSettings,
  Page,
  Participant,
  ParticipantEventData,
  PurpleumeClient,
  Region,
  Room,
  RoomEventData,
  TokenResponse,
  TrackEventData,
  UsageReport,
  WebhookDelivery,
  WebhookEndpoint,
  WebhookEndpointWithSecret,
  WebhookEvent,
  WebhookTestData,
} from '../src/index.js';

const SECRET = 'whsec_test';
const sample = (type: string, data: unknown): Event => {
  const body = JSON.stringify({ id: 'evt_1', type, created: 1, region: null, project: 'prj_1', apiVersion: '2026-11-15', data });
  return verifyWebhook(body, signWebhook(body, SECRET, 1763164800), SECRET, { now: 1763164800 });
};

/** Returns a short description; every branch must type-check with the narrowed data. */
function describeEvent(event: Event): string {
  switch (event.type) {
    case 'room.started':
    case 'room.finished':
      expectTypeOf(event.data).toEqualTypeOf<RoomEventData>();
      return event.data.room.name;
    case 'participant.joined':
    case 'participant.left':
      expectTypeOf(event.data).toEqualTypeOf<ParticipantEventData>();
      return event.data.participant.identity;
    case 'track.published':
    case 'track.unpublished':
      expectTypeOf(event.data).toEqualTypeOf<TrackEventData>();
      return event.data.track.source;
    case 'moderation.flagged':
      expectTypeOf(event.data).toEqualTypeOf<ModerationFlaggedData>();
      return `${event.data.category}:${event.data.score}`;
    case 'moderation.unavailable':
    case 'moderation.recovered':
      expectTypeOf(event.data).toEqualTypeOf<ModerationAvailabilityData>();
      return event.data.failMode;
    case 'moderation.paused':
      expectTypeOf(event.data).toEqualTypeOf<ModerationPausedData>();
      expectTypeOf(event.data.resumesAt).toEqualTypeOf<string | null>();
      return `${event.data.account}:${event.data.reason}:${event.data.room?.sid ?? ''}`;
    case 'moderation.resumed':
      expectTypeOf(event.data).toEqualTypeOf<ModerationResumedData>();
      return event.data.reason;
    case 'usage.free_tier_threshold':
      expectTypeOf(event.data).toEqualTypeOf<FreeTierThresholdData>();
      return `${event.data.meter}:${event.data.percent}:${event.data.periodEnd}`;
    case 'webhook.test':
      expectTypeOf(event.data).toEqualTypeOf<WebhookTestData>();
      return event.data.message ?? '';
    default: {
      // Every known type is handled above, so nothing is left here at the
      // type level. (At run time a newer server may still send a type this
      // version does not know, which is why the branch exists.)
      expectTypeOf(event).toBeNever();
      return 'unknown';
    }
  }
}

describe('types', () => {
  it('the event union narrows on `type`', () => {
    expectTypeOf<Event['type']>().toEqualTypeOf<EventType>();
    expectTypeOf<WebhookEvent>().toEqualTypeOf<Event>();
    expectTypeOf<(typeof EVENT_TYPES)[number]>().toEqualTypeOf<EventType>();
    expectTypeOf(verifyWebhook).returns.toEqualTypeOf<Event>();

    const event = sample('moderation.flagged', { incidentId: 'inc_1', room: {}, participant: {}, track: {}, category: 'violence', score: 0.9, action: 'blur' });
    if (event.type === 'moderation.flagged') {
      expectTypeOf(event).toEqualTypeOf<EventOf<'moderation.flagged'>>();
      expectTypeOf(event.data.action).toEqualTypeOf<'notify' | 'blur' | 'block' | 'disconnect'>();
      expectTypeOf(event.data.score).toBeNumber();
      // @ts-expect-error -- a flagged event has no `usage`
      void event.data.usage;
    } else {
      expectTypeOf(event.type).not.toEqualTypeOf<'moderation.flagged'>();
      // @ts-expect-error -- `incidentId` exists on moderation.flagged only
      void event.data.incidentId;
    }
    if (event.type === 'room.finished') {
      expectTypeOf(event.data.usage).toEqualTypeOf<RoomEventData['usage']>();
      expectTypeOf(event.region).toEqualTypeOf<string | null>();
    }
    // @ts-expect-error -- not an event type
    if (event.type === 'room.deleted') void 0;

    for (const [type, data, want] of [
      ['room.started', { room: { name: 'standup', sid: 'rm_1' } }, 'standup'],
      ['participant.left', { room: { name: 'r', sid: 's' }, participant: { sid: 'pa_1', identity: 'user-42' }, reason: 'kicked' }, 'user-42'],
      ['track.published', { room: {}, participant: {}, track: { sid: 'tr_1', kind: 'video', source: 'camera' } }, 'camera'],
      ['moderation.recovered', { failMode: 'open' }, 'open'],
      ['moderation.paused', { account: 'acct_1', reason: 'quota', room: { name: 'r', sid: 'rm_1' }, resumesAt: '2027-01-07T00:00:00Z', usedMinutes: 60, limitMinutes: 60 }, 'acct_1:quota:rm_1'],
      ['moderation.paused', { account: 'acct_1', reason: 'a_reason_from_the_future', room: null, resumesAt: null }, 'acct_1:a_reason_from_the_future:'],
      ['moderation.resumed', { account: 'acct_1', reason: 'review', room: null }, 'review'],
      ['usage.free_tier_threshold', { meter: 'participant_minutes', percent: 80, used: 8, included: 10, periodStart: '2026-10-31T09:30:00Z', periodEnd: '2026-11-30T09:30:00Z' }, 'participant_minutes:80:2026-11-30T09:30:00Z'],
      ['webhook.test', { message: 'hi' }, 'hi'],
      ['recording.finished', {}, 'unknown'],
    ] as const) {
      if (describeEvent(sample(type, data)) !== want) throw new Error(`${type}: unexpected description`);
    }
  });

  it('participant.left reasons are an open set', () => {
    const data: ParticipantEventData = { room: { name: 'r', sid: 's' }, participant: { sid: 'p', identity: 'i' }, reason: 'a_reason_from_the_future' };
    expectTypeOf(data.reason).toEqualTypeOf<ParticipantEventData['reason']>();
    const known: ParticipantEventData['reason'] = 'kicked';
    void known;
  });

  it('client methods return the shapes of the API', () => {
    type C = PurpleumeClient;
    expectTypeOf<ReturnType<C['tokens']['create']>>().toEqualTypeOf<Promise<TokenResponse>>();
    expectTypeOf<ReturnType<C['regions']['list']>>().toEqualTypeOf<Promise<Region[]>>();
    expectTypeOf<ReturnType<C['rooms']['list']>>().toEqualTypeOf<Promise<Page<Room>>>();
    expectTypeOf<ReturnType<C['rooms']['listAll']>>().toEqualTypeOf<AsyncGenerator<Room, void, undefined>>();
    expectTypeOf<ReturnType<C['rooms']['get']>>().toEqualTypeOf<Promise<Room>>();
    expectTypeOf<ReturnType<C['rooms']['close']>>().toEqualTypeOf<Promise<void>>();
    expectTypeOf<ReturnType<C['participants']['list']>>().toEqualTypeOf<Promise<Page<Participant>>>();
    expectTypeOf<ReturnType<C['participants']['listAll']>>().toEqualTypeOf<AsyncGenerator<Participant, void, undefined>>();
    expectTypeOf<ReturnType<C['participants']['remove']>>().toEqualTypeOf<Promise<void>>();
    expectTypeOf<ReturnType<C['usage']['get']>>().toEqualTypeOf<Promise<UsageReport>>();
    expectTypeOf<ReturnType<C['webhooks']['list']>>().toEqualTypeOf<Promise<WebhookEndpoint[]>>();
    expectTypeOf<ReturnType<C['webhooks']['create']>>().toEqualTypeOf<Promise<WebhookEndpointWithSecret>>();
    expectTypeOf<ReturnType<C['webhooks']['rotateSecret']>>().toEqualTypeOf<Promise<WebhookEndpointWithSecret>>();
    expectTypeOf<ReturnType<C['webhooks']['test']>>().toEqualTypeOf<Promise<WebhookDelivery>>();
    expectTypeOf<ReturnType<C['webhooks']['listDeliveries']>>().toEqualTypeOf<Promise<Page<WebhookDelivery>>>();
    expectTypeOf<ReturnType<C['events']['list']>>().toEqualTypeOf<Promise<Page<Event>>>();
    expectTypeOf<ReturnType<C['events']['listAll']>>().toEqualTypeOf<AsyncGenerator<Event, void, undefined>>();
    expectTypeOf<ReturnType<C['moderation']['getSettings']>>().toEqualTypeOf<Promise<ModerationSettings>>();
    expectTypeOf<ReturnType<C['moderation']['listIncidents']>>().toEqualTypeOf<Promise<Page<ModerationIncident>>>();

    expectTypeOf<ApiError['status']>().toBeNumber();
    expectTypeOf<ApiError['retryAfter']>().toEqualTypeOf<number | undefined>();
    expectTypeOf<ApiError['requestId']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<WebhookEndpointWithSecret['secret']>().toBeString();
    expectTypeOf<Page<Room>['nextCursor']>().toEqualTypeOf<string | null>();

    // Inputs are checked too.
    const check = (client: C): void => {
      // @ts-expect-error -- `identity` is required
      void client.tokens.create({ room: 'r' });
      // @ts-expect-error -- unknown source
      void client.participants.mute('r', 'u', { muted: true, sources: ['webcam'] });
      // @ts-expect-error -- unknown event type
      void client.webhooks.create({ url: 'https://example.com', events: ['room.deleted'] });
      // @ts-expect-error -- unknown moderation action
      void client.moderation.updateSettings({ actions: { sexual: 'ban' } });
      // @ts-expect-error -- `from` and `to` are required
      void client.usage.get({ granularity: 'day' });
    };
    void check;
  });

  it('reads the minutes of a usage report by meter', () => {
    const read = (u: UsageReport): number =>
      (u.totals.meters?.participant_minutes_audio ?? 0) + (u.data[0]?.meters?.['some_new_meter'] ?? 0);
    expectTypeOf(read).returns.toEqualTypeOf<number>();
    expectTypeOf<NonNullable<UsageReport['totals']['meters']>['moderation_fixed_minutes']>().toEqualTypeOf<number | undefined>();
  });
});
