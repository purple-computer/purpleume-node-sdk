// Request and response shapes of the purpleUMe REST API. Names follow
// api/openapi.yaml (components.schemas).

/** Region id, for example `global`. */
export type RegionId = string;
/** Room name: 1-128 characters of `A-Z a-z 0-9 _ . : -`. */
export type RoomName = string;
/** Your id for a participant: 1-128 characters of `A-Z a-z 0-9 _ . : @ -`. */
export type Identity = string;

export type TrackSource = 'camera' | 'microphone' | 'screen';
export type TrackKind = 'audio' | 'video';

/** What a participant may do. Every omitted member means "allowed". */
export interface Grants {
  publish?: boolean | undefined;
  subscribe?: boolean | undefined;
  /**
   * Sources the participant may publish. Omit for all. An empty array means
   * no source at all (it is kept in the token).
   */
  sources?: readonly TrackSource[] | undefined;
  /** The participant may send messages to the room. Receiving them needs no grant. */
  message?: boolean | undefined;
}

/** Body of `POST /v1/tokens`. */
export interface TokenRequest {
  room: RoomName;
  identity: Identity;
  /** Defaults to the project's default region. */
  region?: RegionId | undefined;
  /** Display name shown to other participants (at most 128 characters). */
  name?: string | undefined;
  /** Opaque string delivered to other participants and in webhooks (at most 1024 characters). */
  metadata?: string | undefined;
  /** Seconds until the token expires, 60 to 86400. Default 3600. */
  ttl?: number | undefined;
  grants?: Grants | undefined;
  /** `true` turns moderation on for this participant's video; `false` turns it off if the project allows token overrides. */
  moderation?: boolean | undefined;
  /** The room's maximum resolution (`720p` when absent). `1080p` needs the Business plan and `2160p` (4K) the Enterprise plan; a value above the project's plan is refused (403 `plan_resolution_limit`). */
  maxResolution?: 'audio' | '720p' | '1080p' | '2160p' | undefined;
  /**
   * The room's moderation mode (the project's `mode` when absent). Honoured
   * only with `allowTokenOverride`; the first participant fixes the room's mode.
   */
  moderationMode?: ModerationMode | undefined;
}

/** `auto`: one frame every 1-5 seconds. `fixed`: one frame every second. */
export type ModerationMode = 'auto' | 'fixed';

export interface TokenResponse {
  token: string;
  /** RFC 3339 date-time. */
  expiresAt: string;
  region: RegionId;
  /** Informational. The client SDK derives this from the token's region. */
  rtcUrl: string;
}

/** An edge media node of a region. Users normally connect through an edge. */
export interface RegionEdge {
  id: string;
  /** Display name; may be empty. */
  name: string;
  rtcUrl: string;
  /** Endpoint for round-trip-time measurement. */
  pingUrl: string;
  /**
   * Location of the edge (`"nrt"`). The participants of a room take the same
   * edge of a location. Absent from older servers.
   */
  pop?: string;
}

/**
 * A core of a region (`global`: Fremont, Amsterdam), where rooms live. Users
 * normally connect through an edge; the client SDKs connect to a core
 * directly only as a cover when no edge can be used.
 */
export interface RegionCore {
  id: string;
  name: string;
  status: 'available' | 'degraded' | 'unavailable' | 'planned';
  rtcUrl: string;
  /** Endpoint for round-trip-time measurement. */
  pingUrl: string;
}

export interface Region {
  id: RegionId;
  name: string;
  status: 'available' | 'degraded' | 'unavailable' | 'planned';
  rtcUrl: string;
  /** Endpoint for round-trip-time measurement. */
  pingUrl: string;
  /** The edge media nodes users normally connect through (empty when there are none). */
  edges?: RegionEdge[];
  /** The cores of the region, a cover for when no edge can be used. Absent from older servers. */
  cores?: RegionCore[];
  moderation: {
    /**
     * `local`: frames are analysed inside this region. `remote`: frames are
     * analysed in `processedIn` (opt-in). `none`: not offered in this region.
     */
    mode: 'local' | 'remote' | 'none';
    processedIn?: RegionId;
  };
}

export interface Room {
  name: RoomName;
  region: RegionId;
  /** Unique id of this room session. A room that empties and is joined again gets a new sid. */
  sid: string;
  createdAt: string;
  participantCount: number;
  moderated: boolean;
}

export interface Track {
  sid: string;
  kind: TrackKind;
  source: TrackSource;
  muted: boolean;
  moderation?: 'off' | 'clear' | 'flagged' | 'unavailable';
  /**
   * Simulcast layers of a video track, lowest resolution first. Absent for
   * audio, for video sent as a single layer (screen share, most WHIP
   * encoders) and when the layers are not known.
   */
  layers?: TrackLayer[];
}

/** One simulcast layer of a video track. */
export interface TrackLayer {
  /** `q`: quarter, `h`: half, `f`: full resolution. */
  rid: 'q' | 'h' | 'f';
  /** Pixels, when known. The publisher's encoder may scale a layer down at any time. */
  width?: number;
  /** Pixels, when known. */
  height?: number;
  /** Whether the publisher is sending this layer now. */
  active: boolean;
}

export interface Participant {
  sid: string;
  identity: Identity;
  name?: string;
  metadata?: string;
  joinedAt: string;
  /** How media reaches the server (`relay` = via TURN). */
  connection?: 'udp' | 'tcp' | 'relay';
  tracks: Track[];
}

/** Body of `POST /v1/rooms/{room}/participants/{identity}/mute`. */
export interface MuteParticipantRequest {
  muted: boolean;
  /** Limit to these sources. Omit for all. */
  sources?: readonly TrackSource[] | undefined;
}

/** Body of `POST /v1/rooms/{room}/messages`. */
export interface SendMessageRequest {
  /** The message, at most 4096 bytes of UTF-8. The server does not read it. */
  payload: string;
  /** Sorts messages on the receiving side: 1-64 characters of A-Z a-z 0-9 _ . : - */
  topic?: string | undefined;
  /** 1-16 identities that receive the message. Omit for everybody in the room. */
  to?: readonly Identity[] | undefined;
}

/**
 * Minutes by meter id in a {@link UsageReport}. The ids of today are listed;
 * a meter added later appears under its own id.
 */
export type UsageMeters = Partial<Record<
  | 'participant_minutes'
  | 'participant_minutes_1080p'
  | 'participant_minutes_2160p'
  | 'participant_minutes_audio'
  | 'moderation_minutes'
  | 'moderation_fixed_minutes',
  number
>> & Record<string, number>;

export interface UsageReport {
  from: string;
  to: string;
  granularity: 'day' | 'month';
  data: Array<{
    /** `2026-11-15` (day) or `2026-11` (month). */
    period: string;
    participantMinutes: number;
    moderationMinutes: number;
    /**
     * The minutes by meter, for the room classes and moderation modes
     * (`participant_minutes`, `participant_minutes_1080p`,
     * `participant_minutes_2160p`, `participant_minutes_audio`,
     * `moderation_minutes`, `moderation_fixed_minutes`). Meters without
     * minutes are absent. They add up to `participantMinutes` and
     * `moderationMinutes`.
     */
    meters?: UsageMeters;
  }>;
  totals: {
    participantMinutes: number;
    moderationMinutes: number;
    /**
     * The minutes by meter, for the room classes and moderation modes
     * (`participant_minutes`, `participant_minutes_1080p`,
     * `participant_minutes_2160p`, `participant_minutes_audio`,
     * `moderation_minutes`, `moderation_fixed_minutes`). Meters without
     * minutes are absent. They add up to `participantMinutes` and
     * `moderationMinutes`.
     */
    meters?: UsageMeters;
  };
  /**
   * The free tier of the account in its current billing period (the Stripe
   * subscription period; before a subscription exists, monthly steps from the
   * account's creation), all regions and all projects of the account.
   */
  freeTier?: {
    /** Start of the current billing period (ISO 8601, UTC, inclusive). */
    periodStart?: string;
    /** End of the current billing period (ISO 8601, UTC, exclusive). The free tier resets at this instant. */
    periodEnd?: string;
    participantMinutesIncluded?: number;
    /** Participant minutes of every room class (audio, 720p, 1080p, 2160p). */
    participantMinutesUsed?: number;
    moderationMinutesIncluded?: number;
    moderationMinutesUsed?: number;
    /** The period's usage at the published prices, in US dollars with cents (`"12.34"`). */
    usedUsd?: string;
    /** The free allowance of the period in US dollars: `baseAllowanceUsd` plus `alphaCreditUsd` (`"300.00"`). */
    allowanceUsd?: string;
    /** The base free allowance of the period in US dollars (`"100.00"`). */
    baseAllowanceUsd?: string;
    /** The beta credit of the period in US dollars (`"200.00"` for a period that starts during the beta, `"0.00"` after). */
    alphaCreditUsd?: string;
    /** What the account's valid credits (coupons and credits granted by purpleUMe) still hold now, in US dollars. */
    creditsAvailableUsd?: string;
    /** What credits paid for in this period, in US dollars. */
    creditsUsedUsd?: string;
    /**
     * Real-time estimate of the usage this period bills beyond the allowance, the plan credit and
     * credits (paid plans; `"0.00"` on the Free plan). Plan fees are not included; the invoice is the authority.
     */
    billableUsd?: string;
    /** The spending limit of a Pro or Business account for the period in US dollars. Absent when no limit applies. */
    spendingLimitUsd?: string;
    /** The Pro or Business account reached its spending limit: new joins are refused until the next period or until the limit is raised. */
    spendingLimitReached?: boolean;
    /** On the Free plan and used up (allowance and credits): new joins are refused until `periodEnd`, a new credit or a paid plan. */
    allowanceExceeded?: boolean;
    /** On a paid plan (Pro, Business or Enterprise): the allowance is not enforced (the spending limit is, on Pro and Business). The field keeps its earlier name. */
    pro?: boolean;
    /** The account's plan. */
    plan?: 'free' | 'pro' | 'business' | 'enterprise' | (string & {});
    /** The usage the plan covers in this period in US dollars (`"200.00"` on Business). Absent without a plan credit. */
    planCreditUsd?: string;
    /** Real-time estimate of what the plan credit paid in this period, in US dollars. Absent without a plan credit. */
    planCreditUsedUsd?: string;
  };
}

export const EVENT_TYPES = [
  'room.started',
  'room.finished',
  'participant.joined',
  'participant.left',
  'track.published',
  'track.unpublished',
  'moderation.flagged',
  'moderation.unavailable',
  'moderation.recovered',
  'moderation.paused',
  'moderation.resumed',
  'usage.free_tier_threshold',
  'webhook.test',
] as const;

export type EventType = (typeof EVENT_TYPES)[number];

export interface WebhookEndpointInput {
  /** Must be `https://` and resolve to a public address. */
  url: string;
  /** Event types to deliver. Omit or empty for all. */
  events?: readonly EventType[] | undefined;
  /** At most 256 characters. */
  description?: string | undefined;
  /** Default true. */
  enabled?: boolean | undefined;
}

export interface WebhookEndpointPatch {
  url?: string | undefined;
  events?: readonly EventType[] | undefined;
  description?: string | undefined;
  enabled?: boolean | undefined;
}

export interface WebhookEndpoint {
  id: string;
  url: string;
  /** Empty when the endpoint receives every event type. */
  events: EventType[];
  description?: string;
  enabled: boolean;
  disabledReason?: 'manual' | 'repeated_failures' | null;
  createdAt: string;
  lastSuccessAt?: string | null;
  lastFailureAt?: string | null;
}

export interface WebhookEndpointWithSecret extends WebhookEndpoint {
  /** Signing secret (`whsec_...`). Shown once: store it. */
  secret: string;
}

export type DeliveryStatus = 'pending' | 'succeeded' | 'failed' | 'retrying';

export interface WebhookDelivery {
  id: string;
  eventId: string;
  eventType: EventType;
  status: DeliveryStatus;
  attempts: number;
  responseStatus?: number | null;
  durationMs?: number | null;
  /** Short reason when the last attempt failed (timeout, tls, dns, http_5xx, blocked_address, ...). */
  error?: string | null;
  createdAt: string;
  nextAttemptAt?: string | null;
}

export type ModerationCategory = 'sexual' | 'violence' | 'dangerous';

/**
 * `notify`: event only. `blur`: clients are told to blur the track. `block`:
 * the server stops forwarding the track. `disconnect`: the participant is removed.
 */
export type ModerationAction = 'notify' | 'blur' | 'block' | 'disconnect';

export type FailMode = 'open' | 'closed';

export interface ModerationSettings {
  /** Moderate video tracks by default. */
  enabled: boolean;
  /**
   * How often frames are analysed, per room: `auto` (one frame every 1-5 seconds,
   * moderation minutes) or `fixed` (one frame every second, fixed moderation minutes).
   * Absent from servers older than the fixed mode: treat as `auto`.
   */
  mode?: ModerationMode;
  /** Action per category. Categories that are absent use `notify`. */
  actions: Partial<Record<ModerationCategory, ModerationAction>>;
  /** Score (0-1) at or above which a category is flagged. Default 0.8. */
  thresholds?: Partial<Record<ModerationCategory, number>>;
  /** Sources to moderate. */
  sources?: Array<'camera' | 'screen'>;
  /** `open`: keep forwarding while moderation is unavailable. `closed`: stop until it recovers. */
  failMode: FailMode;
  /** Let a token's `moderation: false` turn moderation off for its participant (and `moderationMode` override `mode`); `moderation: true` works without it. */
  allowTokenOverride: boolean;
  /** Allow frames to be analysed outside the room's region when its moderation mode is `remote`. */
  allowRemoteProcessing: boolean;
  /**
   * Allow embeddings (feature vectors, never images) derived from this project's video to be used to
   * train the first-stage classifier (default `false`). Absent from older servers.
   */
  allowDistillation?: boolean;
  /**
   * Allow frames the first stage finds suspicious to go to the external moderation service of the
   * second stage (default `true`). `false` keeps every frame in-house: the first stage alone decides.
   */
  allowExternalProcessing?: boolean;
}

export interface ModerationSettingsPatch {
  enabled?: boolean | undefined;
  /** Merged per category. */
  actions?: Partial<Record<ModerationCategory, ModerationAction>> | undefined;
  /** Merged per category. Each 0.5 to 0.99. */
  thresholds?: Partial<Record<ModerationCategory, number>> | undefined;
  /** Replaces the list. */
  sources?: ReadonlyArray<'camera' | 'screen'> | undefined;
  failMode?: FailMode | undefined;
  mode?: ModerationMode | undefined;
  allowTokenOverride?: boolean | undefined;
  allowRemoteProcessing?: boolean | undefined;
  allowDistillation?: boolean | undefined;
  allowExternalProcessing?: boolean | undefined;
}

export interface ModerationIncident {
  id: string;
  createdAt: string;
  region: RegionId;
  room: { name?: string; sid?: string };
  participant: { sid?: string; identity?: string };
  track: { sid?: string; source?: TrackSource };
  category: ModerationCategory;
  score: number;
  action: ModerationAction;
  processedIn?: RegionId;
}

// ------------------------------------------------------------------ events

export interface RoomEventData {
  room: {
    name: RoomName;
    sid: string;
    createdAt?: string;
  };
  /** Present on `room.finished`. */
  usage?: {
    durationSeconds?: number;
    participantMinutes?: number;
    moderationMinutes?: number;
    peakParticipants?: number;
  };
}

export type ParticipantLeftReason =
  | 'left'
  | 'kicked'
  | 'banned'
  | 'replaced'
  | 'timeout'
  | 'room_closed'
  | 'account_suspended'
  | 'moderation'
  | 'server_restart'
  /** The account is on the Free plan and its free allowance is used up (the room was closed). */
  | 'free_allowance_exhausted'
  /** The account is on the Pro or Business plan and stayed at its spending limit (the room was closed). */
  | 'spending_limit';

export interface ParticipantEventData {
  room: { name: string; sid: string };
  participant: {
    sid: string;
    identity: string;
    name?: string;
    metadata?: string;
  };
  /**
   * Present on `participant.left`. A newer server may send a reason this
   * version of the SDK does not list, so keep a default branch.
   */
  reason?: ParticipantLeftReason | (string & {});
  /** Present on `participant.left`. */
  durationSeconds?: number;
}

export interface TrackEventData {
  room: { name?: string; sid?: string };
  participant: { sid?: string; identity?: string };
  track: {
    sid: string;
    kind: TrackKind;
    source: TrackSource;
  };
}

export interface ModerationFlaggedData {
  incidentId: string;
  room: { name?: string; sid?: string };
  participant: { sid?: string; identity?: string };
  /** The flagged track. Moderation analyses video, so `kind` is `video` today. */
  track: { sid?: string; kind?: TrackKind; source?: TrackSource };
  category: ModerationCategory;
  /** 0 to 1. */
  score: number;
  action: ModerationAction;
  processedIn?: RegionId;
}

export interface ModerationAvailabilityData {
  failMode: FailMode;
  affectedRooms?: number;
}

/**
 * `moderation.paused`: the account's moderation stopped. No video is analysed; with fail mode
 * `open` it keeps flowing, with `closed` the server holds it back.
 */
export interface ModerationPausedData {
  account: string;
  /**
   * `quota`: a Free account has used the billing period's free moderation minutes or its free
   * allowance. `review`: its sign-up is being reviewed. Newer servers may send other reasons.
   */
  reason: 'quota' | 'review' | (string & {});
  /** The room the pause was noticed in; null for the account as a whole (a pause covers every room). */
  room: { name: string; sid: string } | null;
  /** When moderation resumes by itself (RFC 3339, UTC); null when not known. */
  resumesAt: string | null;
  /** Moderation minutes used, when the reason is a limit of minutes. */
  usedMinutes?: number;
  /** The monthly limit of moderation minutes, when the reason is a limit of minutes. */
  limitMinutes?: number;
}

/** `moderation.resumed`: the account's moderation runs again. */
export interface ModerationResumedData {
  account: string;
  /** The reason of the pause that ended. */
  reason: 'quota' | 'review' | (string & {});
  /** Null for the account as a whole. */
  room: { name: string; sid: string } | null;
}

export interface FreeTierThresholdData {
  /**
   * `free_allowance`: the free tier, an amount (`used` and `included` in micro-dollars).
   * `spending_limit` (Pro and Business plans): `used` is the billed usage and `included` the
   * spending limit, both in micro-dollars.
   */
  meter: 'free_allowance' | 'spending_limit' | 'participant_minutes' | 'participant_minutes_1080p' | 'participant_minutes_audio' | 'moderation_minutes' | 'moderation_fixed_minutes';
  percent: 80 | 100;
  used: number;
  included: number;
  /** With meter `free_allowance` or `spending_limit`: the usage in US dollars (`"80.00"`). */
  usedUsd?: string;
  /** With meter `free_allowance`: the allowance in US dollars (`"300.00"`); with `spending_limit`: the limit. */
  allowanceUsd?: string;
  /** Start of the billing period the free tier is counted in (ISO 8601, UTC, inclusive). */
  periodStart: string;
  /** End of that billing period (ISO 8601, UTC, exclusive). */
  periodEnd: string;
}

export interface WebhookTestData {
  message?: string;
}

/** The data shape of each event type. */
export interface EventDataMap {
  'room.started': RoomEventData;
  'room.finished': RoomEventData;
  'participant.joined': ParticipantEventData;
  'participant.left': ParticipantEventData;
  'track.published': TrackEventData;
  'track.unpublished': TrackEventData;
  'moderation.flagged': ModerationFlaggedData;
  'moderation.unavailable': ModerationAvailabilityData;
  'moderation.recovered': ModerationAvailabilityData;
  'moderation.paused': ModerationPausedData;
  'moderation.resumed': ModerationResumedData;
  'usage.free_tier_threshold': FreeTierThresholdData;
  'webhook.test': WebhookTestData;
}

/** The envelope of one event type. */
export interface EventOf<T extends EventType> {
  /** `evt_...`. Never changes across retries and resends: de-duplicate on it. */
  id: string;
  type: T;
  /** Unix seconds. */
  created: number;
  /** Null for project-wide events such as `usage.free_tier_threshold`. */
  region: RegionId | null;
  /** `prj_...`. */
  project: string;
  apiVersion: string;
  data: EventDataMap[T];
}

/**
 * An event, as delivered to webhook endpoints and listed by `GET /v1/events`.
 * A discriminated union: checking `event.type` narrows `event.data`.
 */
export type Event = { [T in EventType]: EventOf<T> }[EventType];

/** Alias of {@link Event} that does not shadow the DOM `Event` type. */
export type WebhookEvent = Event;

export type RoomStartedEvent = EventOf<'room.started'>;
export type RoomFinishedEvent = EventOf<'room.finished'>;
export type ParticipantJoinedEvent = EventOf<'participant.joined'>;
export type ParticipantLeftEvent = EventOf<'participant.left'>;
export type TrackPublishedEvent = EventOf<'track.published'>;
export type TrackUnpublishedEvent = EventOf<'track.unpublished'>;
export type ModerationFlaggedEvent = EventOf<'moderation.flagged'>;
export type ModerationUnavailableEvent = EventOf<'moderation.unavailable'>;
export type ModerationRecoveredEvent = EventOf<'moderation.recovered'>;
export type ModerationPausedEvent = EventOf<'moderation.paused'>;
export type ModerationResumedEvent = EventOf<'moderation.resumed'>;
export type FreeTierThresholdEvent = EventOf<'usage.free_tier_threshold'>;
export type WebhookTestEvent = EventOf<'webhook.test'>;

/** One page of a list. `nextCursor` is null on the last page. */
export interface Page<T> {
  data: T[];
  nextCursor: string | null;
}

/**
 * Every error code the REST API documents (`ErrorCode` in api/openapi.yaml).
 * The list can grow: an `ApiError` may carry a code that is not here, and it
 * is passed through unchanged; decide on such a code by its HTTP status.
 */
export const API_ERROR_CODES = [
  'invalid_request',
  'unauthorized',
  'forbidden',
  'account_suspended',
  'not_found',
  'rate_limited',
  'limit_exceeded',
  'region_unknown',
  'region_at_capacity',
  'moderation_unavailable_in_region',
  'plan_resolution_limit',
  'payment_method_required',
  'webhook_disabled',
  'internal',
  'unavailable',
] as const;

/** Error codes of the API. The list can grow (see {@link API_ERROR_CODES}). */
export type ApiErrorCode = (typeof API_ERROR_CODES)[number];
