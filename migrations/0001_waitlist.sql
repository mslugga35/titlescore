-- Waitlist store (gvccrs). Apply once to the shared D1 database bound as WAITLIST_DB on both Pages projects:
--   npx wrangler d1 execute waitlist --remote --file=migrations/0001_waitlist.sql
CREATE TABLE IF NOT EXISTS waitlist_kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, exp INTEGER);
CREATE INDEX IF NOT EXISTS waitlist_kv_exp ON waitlist_kv (exp) WHERE exp IS NOT NULL;
