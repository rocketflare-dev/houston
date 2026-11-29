-- A saved query can keep the results table's columns (a JSON list of column ids, shared/columns.ts); null = the
-- viewer's own.
ALTER TABLE saved_queries ADD COLUMN columns_json TEXT;
