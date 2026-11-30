// Contract test against the REST API document. It reads api/openapi.yaml from
// the repository (the SDK has no YAML dependency, so the few facts it needs
// are read from the text) and is skipped when the file is not there, for
// example in a published tarball.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { API_ERROR_CODES, PurpleumeClient } from '../src/index.js';
import { API_SECRET, here, startStub } from './helpers.js';
import type { Stub } from './helpers.js';

const SPEC = join(here, '..', '..', '..', 'api', 'openapi.yaml');
const spec = existsSync(SPEC) ? readFileSync(SPEC, 'utf8').replace(/\r\n/g, '\n') : undefined;

/** Values of `components.schemas.ErrorCode.enum`. */
function errorCodes(text: string): string[] {
  const start = text.indexOf('\n    ErrorCode:\n');
  if (start < 0) throw new Error('ErrorCode schema not found');
  const block = text.slice(start + 1);
  const enumAt = block.indexOf('\n      enum:\n');
  if (enumAt < 0) throw new Error('ErrorCode enum not found');
  const codes: string[] = [];
  for (const line of block.slice(enumAt + '\n      enum:\n'.length).split('\n')) {
    const m = /^ {8}- ([a-z_]+)\s*$/.exec(line);
    if (!m) break;
    codes.push(m[1]!);
  }
  return codes;
}

/** operationIds whose 200 response is a page (carries `nextCursor`). */
function pagedOperations(text: string): string[] {
  const paths = text.slice(text.indexOf('\npaths:\n'), text.indexOf('\ncomponents:\n'));
  const parts = paths.split(/\n\s+operationId: /).slice(1);
  return parts.filter((part) => part.includes('nextCursor')).map((part) => part.split('\n')[0]!.trim());
}

type Run = (c: PurpleumeClient, cursor: string, limit: number) => Promise<{ data: unknown[]; nextCursor: string | null }>;

/** The paged method of the SDK for each paged operation of the API. */
const PAGED: Record<string, Run> = {
  listRooms: (c, cursor, limit) => c.rooms.list({ cursor, limit }),
  listParticipants: (c, cursor, limit) => c.participants.list('standup', { cursor, limit }),
  listWebhookDeliveries: (c, cursor, limit) => c.webhooks.listDeliveries('wh_1', { cursor, limit }),
  listEvents: (c, cursor, limit) => c.events.list({ cursor, limit }),
  listModerationIncidents: (c, cursor, limit) => c.moderation.listIncidents({ cursor, limit }),
};

const stubs: Stub[] = [];
afterEach(async () => {
  await Promise.all(stubs.splice(0).map((s) => s.close()));
});

describe.skipIf(spec === undefined)('contract with api/openapi.yaml', () => {
  it('knows every ErrorCode of the API', () => {
    const codes = errorCodes(spec!);
    expect(codes.length).toBeGreaterThan(5);
    const missing = codes.filter((c) => !(API_ERROR_CODES as readonly string[]).includes(c));
    expect(missing, 'codes missing from API_ERROR_CODES').toEqual([]);
  });

  it('has a paged method for every paginated list operation', async () => {
    const ops = pagedOperations(spec!);
    expect(ops).toContain('listParticipants');
    const missing = ops.filter((op) => PAGED[op] === undefined);
    expect(missing, 'paginated operations without a paged SDK method').toEqual([]);
    for (const op of ops) {
      const stub = await startStub({ status: 200, body: { data: [], nextCursor: 'next' } });
      stubs.push(stub);
      const client = new PurpleumeClient({ apiSecret: API_SECRET, baseUrl: stub.url, maxRetries: 0 });
      const page = await PAGED[op]!(client, 'c1', 7);
      expect(page, op).toEqual({ data: [], nextCursor: 'next' });
      const q = new URLSearchParams(stub.requests[0]!.query);
      expect([q.get('cursor'), q.get('limit')], op).toEqual(['c1', '7']);
    }
  });
});
