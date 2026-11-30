import { beforeEach, expect, test, vi } from 'vitest';
import { TRULEAF_IDENTITY_PROOF_KEY } from '@/lib/truleaf/identity-proof';
import { saveEventData } from './events/saveEventData';
import { saveSessionData } from './sessions/saveSessionData';

const mocks = vi.hoisted(() => ({
  eventCreateMany: vi.fn(),
  sessionUpdate: vi.fn(),
  sessionUpsert: vi.fn(),
}));

vi.mock('@/lib/clickhouse', () => ({
  default: {
    getUTCString: vi.fn(),
    insert: vi.fn(),
  },
}));
vi.mock('@/lib/crypto', () => ({ uuid: () => 'generated-id' }));
vi.mock('@/lib/db', () => ({
  CLICKHOUSE: 'clickhouse',
  PRISMA: 'prisma',
  runQuery: (queries: Record<string, () => Promise<unknown>>) => queries.prisma(),
}));
vi.mock('@/lib/kafka', () => ({
  default: {
    enabled: false,
    sendMessage: vi.fn(),
  },
}));
vi.mock('@/lib/prisma', () => ({
  default: {
    client: {
      eventData: {
        createMany: mocks.eventCreateMany,
      },
      sessionData: {
        update: mocks.sessionUpdate,
        upsert: mocks.sessionUpsert,
      },
    },
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.eventCreateMany.mockResolvedValue({ count: 1 });
  mocks.sessionUpsert.mockResolvedValue({});
});

test('event-data persistence strips the reserved proof even when called directly', async () => {
  await saveEventData({
    websiteId: 'website-1',
    sessionId: 'session-1',
    eventId: 'event-1',
    eventData: {
      article: 'soil-health',
      [TRULEAF_IDENTITY_PROOF_KEY]: 'header.payload.signature',
    },
  });

  expect(mocks.eventCreateMany).toHaveBeenCalledOnce();
  expect(mocks.eventCreateMany.mock.calls[0][0].data).toHaveLength(1);
  expect(mocks.eventCreateMany.mock.calls[0][0].data[0]).toMatchObject({
    dataKey: 'article',
    stringValue: 'soil-health',
  });
  expect(JSON.stringify(mocks.eventCreateMany.mock.calls)).not.toContain(
    TRULEAF_IDENTITY_PROOF_KEY,
  );
});

test('session-data persistence strips the reserved proof even when called directly', async () => {
  await saveSessionData({
    websiteId: 'website-1',
    sessionId: 'session-1',
    distinctId: 'account-1',
    sessionData: {
      role: 'user',
      [TRULEAF_IDENTITY_PROOF_KEY]: 'header.payload.signature',
    },
  });

  expect(mocks.sessionUpsert).toHaveBeenCalledOnce();
  expect(mocks.sessionUpsert.mock.calls[0][0].where).toEqual({
    sessionId_dataKey: { sessionId: 'session-1', dataKey: 'role' },
  });
  expect(JSON.stringify(mocks.sessionUpsert.mock.calls)).not.toContain(TRULEAF_IDENTITY_PROOF_KEY);
});

test('session-data persistence never rewrites the row id of an existing property', async () => {
  await saveSessionData({
    websiteId: 'website-1',
    sessionId: 'session-1',
    distinctId: 'account-1',
    sessionData: { app_version: '1.0.90', locale: 'en' },
  });

  expect(mocks.sessionUpsert).toHaveBeenCalledTimes(2);
  for (const [args] of mocks.sessionUpsert.mock.calls) {
    expect(args.update).not.toHaveProperty('id');
    expect(args.update).not.toHaveProperty('sessionId');
    expect(args.update).not.toHaveProperty('dataKey');
    expect(args.create).toMatchObject({ id: 'generated-id', sessionId: 'session-1' });
  }
});

test('session-data persistence turns a lost insert race into an update', async () => {
  mocks.sessionUpsert.mockRejectedValueOnce(Object.assign(new Error('unique'), { code: 'P2002' }));

  await saveSessionData({
    websiteId: 'website-1',
    sessionId: 'session-1',
    sessionData: { app_version: '1.0.90' },
  });

  expect(mocks.sessionUpdate).toHaveBeenCalledOnce();
  expect(mocks.sessionUpdate.mock.calls[0][0].where).toEqual({
    sessionId_dataKey: { sessionId: 'session-1', dataKey: 'app_version' },
  });
  expect(mocks.sessionUpdate.mock.calls[0][0].data).not.toHaveProperty('id');
});

test('session-data persistence still surfaces other database errors', async () => {
  mocks.sessionUpsert.mockRejectedValueOnce(Object.assign(new Error('down'), { code: 'P1001' }));

  await expect(
    saveSessionData({
      websiteId: 'website-1',
      sessionId: 'session-1',
      sessionData: { app_version: '1.0.90' },
    }),
  ).rejects.toThrow('down');
  expect(mocks.sessionUpdate).not.toHaveBeenCalled();
});

test('generic persistence performs no write when only the reserved proof is supplied', async () => {
  await saveEventData({
    websiteId: 'website-1',
    eventId: 'event-1',
    eventData: {
      [TRULEAF_IDENTITY_PROOF_KEY]: 'header.payload.signature',
    },
  });
  await saveSessionData({
    websiteId: 'website-1',
    sessionId: 'session-1',
    sessionData: {
      [TRULEAF_IDENTITY_PROOF_KEY]: 'header.payload.signature',
    },
  });

  expect(mocks.eventCreateMany).not.toHaveBeenCalled();
  expect(mocks.sessionUpsert).not.toHaveBeenCalled();
});
