-- Concurrent first identifies could insert several rows for one
-- (session_id, data_key). Keep the newest row of each group, then make the
-- pair unique so saveSessionData can upsert atomically.
DELETE FROM "session_data"
WHERE "session_data_id" IN (
  SELECT "session_data_id"
  FROM (
    SELECT
      "session_data_id",
      ROW_NUMBER() OVER (
        PARTITION BY "session_id", "data_key"
        ORDER BY "created_at" DESC NULLS LAST, "session_data_id" DESC
      ) AS rn
    FROM "session_data"
  ) ranked
  WHERE ranked.rn > 1
);

-- IF NOT EXISTS: production received this index by hand on 2026-11-30.
CREATE UNIQUE INDEX IF NOT EXISTS "session_data_session_id_data_key_key"
  ON "session_data"("session_id", "data_key");
