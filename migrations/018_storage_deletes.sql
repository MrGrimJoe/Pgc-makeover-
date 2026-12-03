-- 018_storage_deletes.sql: files are removed from storage with one call each, and nothing is forgotten.
--
-- Backblaze B2 deletes a file by its file id. The old adapter did not know the id, so every delete cost two calls
-- (look the id up, then delete). The Workers free plan allows 50 outbound calls per run, so removing about 25
-- files in one go failed quietly, and the database rows were deleted anyway: the files stayed in B2 for good.
-- The upload now keeps the id, deletes cost one call, and whatever cannot be removed in this run is queued here
-- and removed by the hourly job.
ALTER TABLE media ADD COLUMN file_id TEXT;
ALTER TABLE media ADD COLUMN thumb_file_id TEXT;
CREATE TABLE IF NOT EXISTS pending_storage_deletes (
  object_key TEXT PRIMARY KEY NOT NULL,
  file_id TEXT,
  queued_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pending_storage_deletes_queued ON pending_storage_deletes(queued_at);
