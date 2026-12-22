-- Ask hint. Earshot sends an optional `hint` with an ask: what the user wants back (a plain
-- answer, a route, or a search). The agent reads it in get_asks. `kind` does not change.
-- Nullable, no backfill: an ask from before this migration, or from a phone that sends no hint, has hint NULL.
ALTER TABLE asks ADD COLUMN hint TEXT CHECK (hint IN ('question', 'route', 'search'));
