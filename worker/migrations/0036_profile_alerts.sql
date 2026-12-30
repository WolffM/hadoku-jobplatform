-- Job alerts, one row per profile that has them (routes/jobs/alerts.ts).
--
-- What an alert watches is the profile itself: its companies, keywords, track,
-- location and radius. This row holds only what a profile does not say:
-- whether alerts are on, the optional score floor, and how far the reader got.
--
-- acked_rowid is that point: the highest jobs.rowid the reader has confirmed.
-- A rowid and not a timestamp because ingest only ever inserts, and SQLite
-- hands out rowids in commit order, while scraped_at is stamped when a batch
-- starts: a slow batch can commit behind one stamped later, and a timestamp
-- cursor would step over it. job_profile_rank_state keeps the same marker.
--
-- Owned through the profile, like profile_companies: no user_id of its own, so
-- ownership has one source. Deleted with the profile and by the account erase.
CREATE TABLE IF NOT EXISTS profile_alerts (
	profile_id TEXT PRIMARY KEY,
	enabled INTEGER NOT NULL DEFAULT 0,
	min_score REAL,
	include_remote INTEGER NOT NULL DEFAULT 1,
	acked_rowid INTEGER NOT NULL,
	acked_at TEXT,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
