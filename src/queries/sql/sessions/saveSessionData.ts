import clickhouse from '@/lib/clickhouse';
import { DATA_TYPE, FIELD_LENGTH } from '@/lib/constants';
import { uuid } from '@/lib/crypto';
import { flattenJSON, getStoredStringValue } from '@/lib/data';
import { CLICKHOUSE, PRISMA, runQuery } from '@/lib/db';
import { truncateString } from '@/lib/format';
import kafka from '@/lib/kafka';
import prisma from '@/lib/prisma';
import { partitionTruleafIdentityProof } from '@/lib/truleaf/identity-proof';
import type { DynamicData } from '@/lib/types';

export interface SaveSessionDataArgs {
  websiteId: string;
  sessionId: string;
  sessionData: DynamicData;
  distinctId?: string;
  createdAt?: Date;
}

export async function saveSessionData(data: SaveSessionDataArgs) {
  const sessionData = partitionTruleafIdentityProof(data.sessionData).sessionData;

  if (!Object.keys(sessionData).length) {
    return;
  }

  const sanitizedData = { ...data, sessionData };

  return runQuery({
    [PRISMA]: () => relationalQuery(sanitizedData),
    [CLICKHOUSE]: () => clickhouseQuery(sanitizedData),
  });
}

export async function relationalQuery({
  websiteId,
  sessionId,
  sessionData,
  distinctId,
  createdAt,
}: SaveSessionDataArgs) {
  const { client } = prisma;

  const jsonKeys = flattenJSON(sessionData);
  const normalizedDistinctId = truncateString(distinctId, FIELD_LENGTH.distinctId);

  const flattenedData = jsonKeys.map(a => ({
    id: uuid(),
    websiteId,
    sessionId,
    dataKey: truncateString(a.key, FIELD_LENGTH.dataKey),
    stringValue: getStoredStringValue(a.value, a.dataType),
    numberValue: a.dataType === DATA_TYPE.number ? a.value : null,
    dateValue: a.dataType === DATA_TYPE.date ? new Date(a.value) : null,
    dataType: a.dataType,
    distinctId: normalizedDistinctId,
    createdAt,
  }));

  for (const data of flattenedData) {
    // One row per (session, key). The row id is only ever assigned on insert:
    // rewriting it on update collided as soon as two rows matched, which left
    // the session unable to save properties ever again.
    const { id: _id, sessionId, dataKey, ...props } = data;

    const where = { sessionId_dataKey: { sessionId, dataKey } };

    try {
      await client.sessionData.upsert({ where, update: props, create: data });
    } catch (error) {
      // The upsert is a read followed by a write, so two first writes of the
      // same key can both choose to insert. The loser finds the row the
      // winner created and applies its value as a plain update.
      if (!isUniqueViolation(error)) {
        throw error;
      }

      await client.sessionData.update({ where, data: props });
    }
  }
}

function isUniqueViolation(error: unknown) {
  return (
    typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2002'
  );
}

async function clickhouseQuery({
  websiteId,
  sessionId,
  sessionData,
  distinctId,
  createdAt,
}: SaveSessionDataArgs) {
  const { insert, getUTCString } = clickhouse;
  const { sendMessage } = kafka;

  const jsonKeys = flattenJSON(sessionData);
  const normalizedDistinctId = truncateString(distinctId, FIELD_LENGTH.distinctId);

  const messages = jsonKeys.map(({ key, value, dataType }) => {
    return {
      website_id: websiteId,
      session_id: sessionId,
      data_key: truncateString(key, FIELD_LENGTH.dataKey),
      data_type: dataType,
      string_value: getStoredStringValue(value, dataType),
      number_value: dataType === DATA_TYPE.number ? value : null,
      date_value: dataType === DATA_TYPE.date ? getUTCString(value) : null,
      distinct_id: normalizedDistinctId,
      created_at: getUTCString(createdAt),
    };
  });

  if (kafka.enabled) {
    await sendMessage('session_data', messages);
  } else {
    await insert('session_data', messages);
  }
}
