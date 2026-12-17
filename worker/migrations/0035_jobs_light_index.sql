-- A narrow copy of the columns the feed, the cull and the rank build read
-- across the WHOLE corpus, so none of them has to read the table to do it.
--
-- `jobs` is 495 MB for 49k rows (descriptions and `raw` sit in the row). A
-- statement that walks it is cheap warm and ruinous cold: measured on
-- production 2026-12-17, `SELECT COUNT(*) FROM jobs WHERE workplace_type = ?`
-- took 151 ms warm and 4.5-8.7 s cold, and D1 allows a database about ten
-- seconds of query time in any ten-second window. One cold scan therefore got
-- the NEXT statement refused with `D1 DB is overloaded`, whoever sent it
-- (issue #79): the unscored feed's COUNT(*) (11-30, 12-03), a never-ranked
-- profile's live candidate pass (12-12), and the daily cull's second round
-- (ten mornings between 11-26 and 12-17).
--
-- Every column those statements filter, sort or score on is here, so each of
-- them becomes a scan of this index (about 17 MB) and touches the table only
-- for the rows it returns or writes. tests/routes/coldScans.test.ts holds the
-- plans.
--
-- last_seen_at is in it ON PURPOSE, and that reverses half of 0025. That
-- migration dropped idx_jobs_freshness because every liveness bump rewrote
-- its entry: ~26k written rows a day for a cull that then sought ~2k rows.
-- The same bump rewrites this entry, and the price is the same. What changed
-- is the other side: the cull's seek is 27-41k rows now (most of the corpus
-- was first scraped more than 14 days ago), and the live candidate pass and
-- staleFactor need last_seen_at for every candidate. December's writes are
-- ~55k rows a day against 50M a month included in the plan.
--
-- The unscored list's own columns (salary_min, slug, url, application_url)
-- are here too, so its page is read from the index as well: under sort=salary
-- that page was a walk of the table followed by a sort.
--
-- Two indexes go:
--
-- idx_jobs_scraped_at, because this one leads with the same key. It serves
-- the same seeks and orderings, and keeping both would cost a written row per
-- new posting for nothing and leave the planner a wrong choice to make.
--
-- idx_jobs_role_track (0009), because it was that wrong choice. role_track
-- has three values and `ic` is most of the corpus, so `WHERE role_track = ?`
-- through it is a walk of the table in index order, one row lookup at a time,
-- followed by a sort for ORDER BY scraped_at. Every profile with a track
-- took that path on its live candidate pass.
CREATE INDEX IF NOT EXISTS idx_jobs_light ON jobs(
	scraped_at DESC, id, title, company, location, workplace_type, salary_min,
	salary_max, posted_date, last_seen_at, role_level, role_track, source_site,
	ats, slug, url, application_url, geo_keys
);
DROP INDEX IF EXISTS idx_jobs_scraped_at;
DROP INDEX IF EXISTS idx_jobs_role_track;
