import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import { startTime, endTime } from 'hono/timing';
import type { AppEnv } from '../types.js';
import { requireMinTier, type HadokuAuthContext } from '@wolffm/worker-utils';
import {
	ErrorResponseSchema,
	IdentityErrorResponseSchema,
	IngestPayloadSchema,
	IngestResponseSchema,
} from '../schemas.js';
import { mailboxOwnerRefusal, reconcileMail, reconcileView } from '../reconcileMail.js';
import { effectiveUserId, isEffectiveUserError, ownerNameQuery } from './jobs/shared.js';
import { isTestBoardPosting } from '../testBoards.js';
import { recordEvent } from '../opEvents.js';
import { parseAtsSlug } from '../slugParse.js';
import { classifyRole } from '../roleClassify.js';
import { geoKeys } from '../geo.js';
import { directivePlaces, parseKeywordList } from '../directivePlaces.js';
import { parseSalaryRange } from '../salaryParse.js';
import { loadScorableProfile } from '../profileScore.js';
import { insertJobStatement, rankNewJobs } from '../ingestWrite.js';
import { rankIsCurrent, rebuildRank } from '../rank.js';

interface RouteContext {
	Bindings: AppEnv;
	Variables: { authContext: HadokuAuthContext };
}

const app = new OpenAPIHono<RouteContext>();

// All three gate at friend and up. Tiers rank (public < friend < service <
// admin), so naming the LOWEST legitimate caller admits every tier above it:
// /ingest is the scraper webhook target (hadoku-scrape POSTs batches with its
// HADOKU_SERVICE_KEY — service tier, which outranks friend); /backfill-slugs is
// an operator tool; /directives is pulled by the scraper each run and read by
// operators for debugging. None of them needs to enumerate tiers.

// ── 2-month cull (owner directive 2026-08-19) ────────────────────────────────
// A listing older than CULL_DAYS by its freshest signal — posted date, first
// scrape, or last time a scrape still saw it — is dead weight. Rows the owner
// touched are IMMUNE: job_states (triage, packets) and job_feedback (votes) are
// records and training data, never garbage. Board postings still listed keep
// last_seen_at advancing, so they never age into the cull while alive.
const CULL_DAYS = 60;
const CULL_BATCH = 500;

async function cullExpired(db: AppEnv['JOB_PLATFORM_DB']): Promise<number> {
	const cutoff = new Date(Date.now() - CULL_DAYS * 86_400_000).toISOString();
	// `j.scraped_at < ?` is implied by the MAX and changes no result; it is
	// there so SQLite can seek idx_jobs_scraped_at instead of scanning. The
	// expression index that used to serve this (0019) was dropped in 0025: it
	// changed on every liveness bump, so it cost a written row per posting per
	// scrape (~26k/day) to save reads that are a thousandth the price. What the
	// seek reads now is every posting first scraped before the cutoff — the
	// long-lived ones still listed — not the whole table.
	const res = await db
		.prepare(
			`DELETE FROM jobs WHERE id IN (
				SELECT j.id FROM jobs j
				WHERE j.scraped_at < ?
				  AND MAX(COALESCE(j.posted_date, ''), COALESCE(j.last_seen_at, ''), j.scraped_at) < ?
				  AND NOT EXISTS (SELECT 1 FROM job_states s WHERE s.job_id = j.id)
				  AND NOT EXISTS (SELECT 1 FROM job_feedback f WHERE f.job_id = j.id)
				LIMIT ${CULL_BATCH}
			)`
		)
		.bind(cutoff, cutoff)
		.run();
	return res.meta?.changes ?? 0;
}

// ── Description strip (owner directive 2026-10-17) ───────────────────────────
// A posting no scrape has seen for STRIP_DAYS is taken down, but the cull keeps
// it for 60 days — and its description is ~7.5 KB of the row's ~8 KB, three
// quarters of the database between them. Blank it early; the rest of the row
// stays for the cull. Owner-touched rows keep theirs (packets and tailoring read
// it), and a posting that comes back gets it restored by ingest.
const STRIP_DAYS = 14;

async function stripStaleDescriptions(db: AppEnv['JOB_PLATFORM_DB']): Promise<number> {
	const cutoff = new Date(Date.now() - STRIP_DAYS * 86_400_000).toISOString();
	// `scraped_at < ?` is implied by the MAX, for the same seek the cull uses.
	const res = await db
		.prepare(
			`UPDATE jobs SET description = '' WHERE id IN (
				SELECT j.id FROM jobs j
				WHERE j.scraped_at < ?
				  AND MAX(COALESCE(j.last_seen_at, ''), j.scraped_at) < ?
				  AND j.description <> ''
				  AND NOT EXISTS (SELECT 1 FROM job_states s WHERE s.job_id = j.id)
				  AND NOT EXISTS (SELECT 1 FROM job_feedback f WHERE f.job_id = j.id)
				LIMIT ${CULL_BATCH}
			)`
		)
		.bind(cutoff, cutoff)
		.run();
	return res.meta?.changes ?? 0;
}

app.use('/ingest', requireMinTier('friend'));
app.use('/ingest/backfill-slugs', requireMinTier('friend'));
app.use('/ingest/backfill-roles', requireMinTier('friend'));
app.use('/ingest/backfill-geo', requireMinTier('friend'));
app.use('/ingest/backfill-salary', requireMinTier('friend'));
app.use('/ingest/cull', requireMinTier('friend'));
app.use('/ingest/rebuild-rank', requireMinTier('friend'));
app.use('/ingest/reconcile-mail', requireMinTier('friend'));
app.use('/directives', requireMinTier('friend'));

const ingestRoute = createRoute({
	method: 'post',
	path: '/ingest',
	tags: ['Ingest'],
	summary: 'Receive job batch from hadoku-scrape',
	description:
		'Called by hadoku-scrape after each batch. Requires admin, friend, or service auth via X-User-Key.',
	request: {
		body: {
			content: { 'application/json': { schema: IngestPayloadSchema } },
		},
	},
	responses: {
		200: {
			description: 'Batch accepted',
			content: { 'application/json': { schema: IngestResponseSchema } },
		},
	},
});

// One db.batch round trip can carry only so many statements comfortably;
// chunking keeps each D1 call bounded no matter how large a webhook batch the
// scraper sends.
const INGEST_BATCH_CHUNK = 100;

app.openapi(ingestRoute, async (c) => {
	const { jobs: received, batch_number, is_final, source, board_slug } = c.req.valid('json');
	// Test boards (testBoards.ts) never enter the corpus; they count as skipped.
	const jobs = received.filter(
		(job) =>
			!isTestBoardPosting(job.url, board_slug ? { ats: source, slug: board_slug } : undefined)
	);
	const db = c.env.JOB_PLATFORM_DB;
	const now = new Date().toISOString();

	// Same-source dedup rides the UNIQUE index on jobs.url: INSERT OR IGNORE
	// makes the whole write one batched round trip per chunk instead of a
	// SELECT + INSERT per job. The old per-job loop cost 2 D1 subrequests per
	// posting — a large batch could blow the 1,000-subrequest invocation cap,
	// and a full corpus refresh burned ~2 round trips per job for nothing.
	const stmts = jobs.map((job) => insertJobStatement(db, job, { source, board_slug, now }));

	// inserted[i] — did jobs[i] land as a new row (true) or hit an existing URL
	// or id and get ignored (false)? Each statement reports its own changes.
	const inserted: boolean[] = [];
	startTime(c, 'insert');
	for (let i = 0; i < stmts.length; i += INGEST_BATCH_CHUNK) {
		const results = await db.batch(stmts.slice(i, i + INGEST_BATCH_CHUNK));
		for (const r of results) inserted.push((r.meta?.changes ?? 0) > 0);
	}
	endTime(c, 'insert');
	const accepted = inserted.filter(Boolean).length;
	const skipped = received.length - accepted;

	// Liveness: every URL in this payload was just seen on its source — bump
	// last_seen_at for the skipped (already-known) rows too. A board posting
	// whose last_seen_at stops advancing has been taken down. Rows inserted
	// just now already carry `now`, so only the ones the insert ignored need it.
	//
	// This is the database's largest write by volume (every listed posting,
	// every scrape), so it touches nothing it does not have to: last_seen_at is
	// in no index since 0025, which makes each bump one written row. Folding the
	// slug correction into the same UPDATE, as this used to, also rewrote the
	// (ats, slug) index entry of every row on every scrape — 3 rows per posting
	// to change, on all but a handful, nothing.
	const seen = jobs.filter((_, i) => !inserted[i]);

	// What is stored for the postings the insert skipped. Matched on url OR id:
	// a board can move a posting's URL while its id stays (Ashby recasing
	// jobs.ashbyhq.com/adaptive/… to /Adaptive/…, a board moving to its own
	// careers domain). The insert is then ignored on the id, and a bump keyed
	// on url alone matched nothing, so a listed posting looked delisted for
	// good: its description was stripped and the cull would have deleted it.
	// 388 live postings were stuck that way on 2026-11-09.
	//
	// 45 per chunk keeps url + id binds at 90, under D1's 100.
	const SEEN_CHUNK = 45;
	const storedReads = [];
	for (let i = 0; i < seen.length; i += SEEN_CHUNK) {
		const chunk = seen.slice(i, i + SEEN_CHUNK);
		const inList = chunk.map(() => '?').join(',');
		storedReads.push(
			db
				.prepare(
					`SELECT id, url, description = '' AS blank FROM jobs
					 WHERE url IN (${inList}) OR id IN (${inList})`
				)
				.bind(...chunk.map((j) => j.url), ...chunk.map((j) => j.id))
		);
	}
	startTime(c, 'seen');
	const stored = storedReads.length
		? (await db.batch<{ id: string; url: string; blank: number }>(storedReads)).flatMap(
				(r) => r.results
			)
		: [];
	const byUrl = new Map(stored.map((r) => [r.url, r]));
	const byId = new Map(stored.map((r) => [r.id, r]));

	const writes = [];
	const sameUrl = seen.filter((j) => byUrl.has(j.url)).map((j) => j.url);
	for (let i = 0; i < sameUrl.length; i += 90) {
		const chunk = sameUrl.slice(i, i + 90);
		const inList = chunk.map(() => '?').join(',');
		writes.push(
			db.prepare(`UPDATE jobs SET last_seen_at = ? WHERE url IN (${inList})`).bind(now, ...chunk)
		);
		if (board_slug) {
			// Correct the slug on rows written before the scraper sent an
			// authoritative one, so postings carrying a hostname guess heal on
			// their next scrape instead of needing a backfill. Only ever narrows
			// to the truth: this runs solely when the scraper told us which board
			// it fetched — and only on the rows where that differs.
			writes.push(
				db
					.prepare(
						`UPDATE jobs SET slug = ?, slug_source = 'scraped'
						 WHERE url IN (${inList})
						   AND (slug IS NOT ? OR slug_source IS NOT 'scraped')`
					)
					.bind(board_slug, ...chunk, board_slug)
			);
		}
	}
	// The drifted: known by id under an older URL. Bump them by id, and adopt
	// the board's current URL so the next scrape matches the cheap way. OR
	// IGNORE because another row could already hold that URL; the bump stands
	// either way.
	let drifted = 0;
	for (const j of seen) {
		const row = byId.get(j.id);
		if (!row || row.url === j.url) continue;
		drifted++;
		writes.push(db.prepare('UPDATE jobs SET last_seen_at = ? WHERE id = ?').bind(now, row.id));
		writes.push(db.prepare('UPDATE OR IGNORE jobs SET url = ? WHERE id = ?').bind(j.url, row.id));
	}
	// A posting back on its board after its description was stripped gets it
	// back. Found by the read above, so the rows that never lost theirs —
	// nearly all of them — cost no extra write.
	let restored = 0;
	for (const j of seen) {
		const row = byUrl.get(j.url) ?? byId.get(j.id);
		if (row?.blank && j.description !== '') {
			restored++;
			writes.push(
				db
					.prepare(`UPDATE jobs SET description = ? WHERE id = ? AND description = ''`)
					.bind(j.description, row.id)
			);
		}
	}
	for (let i = 0; i < writes.length; i += INGEST_BATCH_CHUNK) {
		await db.batch(writes.slice(i, i + INGEST_BATCH_CHUNK));
	}
	endTime(c, 'seen');

	// Keep every profile's precomputed ranking covering the newest postings.
	//
	// A job with no rank row is invisible to the feed's fast path, and new jobs
	// are exactly the ones worth seeing — so this runs before the marker moves.
	// markRankBuilt is what tells the feed the ranking is current; if this
	// throws, the marker stays behind and the feed falls back to ranking live
	// rather than quietly omitting the postings that just landed.
	if (accepted > 0) {
		startTime(c, 'rank');
		await rankNewJobs(db);
		endTime(c, 'rank');
	}

	// No cull or strip here. Both used to run on every board's final batch —
	// ~900 a night, each reading 35-45k rows to find a few hundred expired ones.
	// mgmt-api's daily jobplatform:sweep drives POST /ingest/cull instead.

	// An event only for a batch that changed something (issue #43). A scrape is
	// thousands of batches and nearly all of them are a liveness bump and
	// nothing else: 22,664 events on 2026-11-27/28, 137 of which added a
	// posting. Those rows were most of the shared events table. Every batch is
	// still a request row in edge-router's log, and a failed one still posts
	// unhandled_error, so dropping the no-op rows loses nothing the log lacks.
	const dropped = received.length - jobs.length;
	if (accepted > 0 || dropped > 0 || drifted > 0 || restored > 0) {
		recordEvent(c, {
			level: 'info',
			event: 'ingest.batch',
			message: `${source}${board_slug ? `/${board_slug}` : ''} #${batch_number}: ${accepted} new of ${received.length}`,
			context: {
				source,
				board_slug: board_slug ?? null,
				batch_number,
				is_final,
				received: received.length,
				test_board_dropped: dropped,
				accepted,
				already_known: jobs.length - accepted,
				url_adopted: drifted,
				description_restored: restored,
			},
		});
	}
	return c.json(
		{
			success: true as const,
			data: { accepted, skipped, batch_number, is_final },
		},
		200
	);
});

// ============================================================================
// POST /ingest/backfill-slugs — one-off: parse (ats, slug) from job.url for
// existing rows where either field is NULL. Idempotent. Safe to re-run.
// ============================================================================

const backfillRoute = createRoute({
	method: 'post',
	path: '/ingest/backfill-slugs',
	tags: ['Ingest'],
	summary: 'Populate jobs.ats / jobs.slug from job.url for rows where either is NULL',
	description:
		'Bounded by `limit` (default 500) per call so a single invocation stays under ' +
		'the edge-router timeout even as the jobs table grows. Loop until `has_more` is false.',
	request: {
		query: z.object({
			limit: z.coerce
				.number()
				.int()
				.min(1)
				.max(2000)
				.default(500)
				.openapi({ description: 'Max rows to scan in this call' }),
		}),
	},
	responses: {
		200: {
			description: 'Backfill batch complete',
			content: {
				'application/json': {
					schema: z
						.object({
							success: z.literal(true),
							data: z.object({
								scanned: z.number(),
								updated: z.number(),
								unmatched: z.number(),
								remaining: z.number(),
								has_more: z.boolean(),
							}),
						})
						.openapi('BackfillSlugsResponse'),
				},
			},
		},
	},
});

app.openapi(backfillRoute, async (c) => {
	const { limit } = c.req.valid('query');
	const db = c.env.JOB_PLATFORM_DB;

	const rows = await db
		.prepare('SELECT id, url FROM jobs WHERE ats IS NULL OR slug IS NULL LIMIT ?')
		.bind(limit)
		.all<{ id: string; url: string }>();

	let updated = 0;
	let unmatched = 0;
	for (const row of rows.results) {
		const { ats, slug } = parseAtsSlug(row.url);
		if (ats === null && slug === null) {
			unmatched++;
			continue;
		}
		await db
			.prepare('UPDATE jobs SET ats = ?, slug = ? WHERE id = ?')
			.bind(ats, slug, row.id)
			.run();
		updated++;
	}

	// After the batch, count how many still need work. The unmatched rows from
	// this batch are still NULL in the DB (we didn't update them), so they're
	// included in `remaining`. Caller should stop looping when `remaining ===
	// unmatched` (nothing matchable left) rather than when `has_more` flips.
	const remainingRow = await db
		.prepare('SELECT COUNT(*) as n FROM jobs WHERE ats IS NULL OR slug IS NULL')
		.first<{ n: number }>();
	const remaining = remainingRow?.n ?? 0;

	return c.json({
		success: true as const,
		data: {
			scanned: rows.results.length,
			updated,
			unmatched,
			remaining,
			has_more: remaining > unmatched,
		},
	});
});

// ============================================================================
// POST /ingest/rebuild-rank — (re)build the feed's precomputed shortlist
// ============================================================================
//
// The feed now installs its own ranking the first time a profile's feed is
// opened, so this is no longer how the fast path gets switched on — it is the
// operator's override: force a rebuild after changing the SCORER, which nothing
// else would notice (the criteria hash covers the profile, not the code).
// Idempotent, and safe to run any time — the worst a run can do is leave the
// feed on the path it already uses.
//
// Pass ?profile_id= to rebuild a specific one; omit it to rebuild the next
// profile whose ranking is missing or stale, and repeat while remaining > 0.
const rebuildRankRoute = createRoute({
	method: 'post',
	path: '/ingest/rebuild-rank',
	tags: ['Ingest'],
	summary: 'Rebuild the precomputed feed ranking for one profile or all of them',
	request: { query: z.object({ profile_id: z.string().optional() }) },
	responses: {
		200: {
			description: 'Rebuilt',
			content: {
				'application/json': {
					schema: z
						.object({
							success: z.literal(true),
							data: z.object({
								rebuilt: z.string().nullable(),
								jobs_ranked: z.number(),
								remaining: z.number(),
							}),
						})
						.openapi('RebuildRankResponse'),
				},
			},
		},
	},
});

app.openapi(rebuildRankRoute, async (c) => {
	const { profile_id } = c.req.valid('query');
	const db = c.env.JOB_PLATFORM_DB;

	// ONE profile per call. A rebuild walks the whole corpus — ~10s for 31,748
	// rows — and the edge gives this route 30s, so looping over every profile
	// here timed out partway and left a half-written ranking behind. (Harmless,
	// because markRankBuilt runs last and the feed then falls back; still not a
	// thing to ship an endpoint that does.) The caller repeats while has_more.
	const pending = profile_id
		? [{ id: profile_id }]
		: (await db.prepare('SELECT id FROM profiles ORDER BY id').all<{ id: string }>()).results;

	let target: string | null = null;
	for (const { id } of pending) {
		const profile = await loadScorableProfile(db, id);
		if (profile_id || !(await rankIsCurrent(db, id, profile))) {
			target = id;
			break;
		}
	}
	if (!target) {
		return c.json(
			{ success: true as const, data: { rebuilt: null, jobs_ranked: 0, remaining: 0 } },
			200
		);
	}

	const profile = await loadScorableProfile(db, target);
	const ranked = await rebuildRank(db, target, profile);

	let remaining = 0;
	for (const { id } of pending) {
		const p = await loadScorableProfile(db, id);
		if (!(await rankIsCurrent(db, id, p))) remaining++;
	}
	recordEvent(c, {
		level: 'info',
		event: 'rank.rebuild',
		message: `profile ${target}: ${ranked} ranked, ${remaining} profiles left`,
		context: { profile_id: target, jobs_ranked: ranked, remaining },
	});
	return c.json(
		{ success: true as const, data: { rebuilt: target, jobs_ranked: ranked, remaining } },
		200
	);
});

// ============================================================================
// POST /ingest/backfill-roles — classify (role_track, role_level) for rows
// ingested before migration 0009. Idempotent, but only touches rows still at
// the 'unknown' default, so re-running is cheap and re-classifying after a
// classifier change needs an explicit `reclassify=true`.
// ============================================================================

const backfillRolesRoute = createRoute({
	method: 'post',
	path: '/ingest/backfill-roles',
	tags: ['Ingest'],
	summary: 'Populate jobs.role_track / jobs.role_level from title + description',
	description:
		'Bounded by `limit` (default 500) per call so a single invocation stays under ' +
		'the edge-router timeout. Loop until `has_more` is false. Pass `reclassify=true` ' +
		'to re-run over every row after a classifier change, not just unclassified ones.',
	request: {
		query: z.object({
			limit: z.coerce
				.number()
				.int()
				.min(1)
				.max(2000)
				.default(500)
				.openapi({ description: 'Max rows to scan in this call' }),
			reclassify: z.enum(['true', 'false']).default('false').openapi({
				description: 'Re-classify every row, not just those still at role_track = unknown',
			}),
		}),
	},
	responses: {
		200: {
			description: 'Backfill batch complete',
			content: {
				'application/json': {
					schema: z
						.object({
							success: z.literal(true),
							data: z.object({
								scanned: z.number(),
								updated: z.number(),
								unclassifiable: z.number(),
								remaining: z.number(),
								has_more: z.boolean(),
							}),
						})
						.openapi('BackfillRolesResponse'),
				},
			},
		},
	},
});

app.openapi(backfillRolesRoute, async (c) => {
	const { limit, reclassify } = c.req.valid('query');
	const db = c.env.JOB_PLATFORM_DB;
	const all = reclassify === 'true';

	// When reclassifying we walk the whole table; the "remaining" count below is
	// then meaningless as a stop condition, so the caller pages by scanned count
	// instead. Ordering by id keeps the walk stable across calls.
	const rows = await db
		.prepare(
			all
				? 'SELECT id, title, description FROM jobs ORDER BY id LIMIT ?'
				: "SELECT id, title, description FROM jobs WHERE role_track = 'unknown' LIMIT ?"
		)
		.bind(limit)
		.all<{ id: string; title: string; description: string }>();

	let updated = 0;
	let unclassifiable = 0;
	const stmts = rows.results.map((row) => {
		const role = classifyRole(row.title, row.description);
		if (role.track === 'unknown') unclassifiable++;
		else updated++;
		return db
			.prepare('UPDATE jobs SET role_track = ?, role_level = ? WHERE id = ?')
			.bind(role.track, role.level, row.id);
	});
	if (stmts.length) await db.batch(stmts);

	const remainingRow = await db
		.prepare("SELECT COUNT(*) as n FROM jobs WHERE role_track = 'unknown'")
		.first<{ n: number }>();
	const remaining = remainingRow?.n ?? 0;

	// A blank-titled row classifies straight back to 'unknown' and stays in the
	// WHERE clause, so "remaining > 0" alone would loop forever. Those rows are
	// counted as `unclassifiable` and excluded from the stop condition — same
	// contract as /ingest/backfill-slugs' `unmatched`.
	return c.json({
		success: true as const,
		data: {
			scanned: rows.results.length,
			updated,
			unclassifiable,
			remaining,
			has_more: all ? rows.results.length === limit : remaining > unclassifiable,
		},
	});
});

// ============================================================================
// POST /ingest/backfill-geo — fill jobs.geo_keys (migration 0030) for rows
// ingested before it, and re-read every row after geo.ts learns new places.
//
// A row with no known place gets '' rather than staying NULL, so the default
// mode only ever walks forward and stops. `reread=true` instead pages the whole
// table by id from `after`, handing back `next_after` until it is done.
// ============================================================================

const backfillGeoRoute = createRoute({
	method: 'post',
	path: '/ingest/backfill-geo',
	tags: ['Ingest'],
	summary: "Populate jobs.geo_keys from each posting's location",
	description:
		'Bounded by `limit` (default 1000) per call. Default mode: rows still NULL, loop until ' +
		'`has_more` is false. `reread=true`: every row by id, passing back `next_after` as ' +
		'`after` until `has_more` is false.',
	request: {
		query: z.object({
			limit: z.coerce.number().int().min(1).max(2000).default(1000),
			reread: z.enum(['true', 'false']).default('false'),
			after: z.string().default('').openapi({ description: 'reread only: the id to resume after' }),
		}),
	},
	responses: {
		200: {
			description: 'Backfill batch complete',
			content: {
				'application/json': {
					schema: z
						.object({
							success: z.literal(true),
							data: z.object({
								scanned: z.number(),
								placed: z.number(),
								remaining: z.number().nullable(),
								next_after: z.string().nullable(),
								has_more: z.boolean(),
							}),
						})
						.openapi('BackfillGeoResponse'),
				},
			},
		},
	},
});

app.openapi(backfillGeoRoute, async (c) => {
	const { limit, reread, after } = c.req.valid('query');
	const db = c.env.JOB_PLATFORM_DB;
	const all = reread === 'true';
	const rows = await db
		.prepare(
			all
				? 'SELECT id, location FROM jobs WHERE id > ? ORDER BY id LIMIT ?'
				: 'SELECT id, location FROM jobs WHERE geo_keys IS NULL LIMIT ?'
		)
		.bind(...(all ? [after, limit] : [limit]))
		.all<{ id: string; location: string }>();

	let placed = 0;
	const stmts = rows.results.map((row) => {
		const keys = geoKeys(row.location ?? '');
		if (keys) placed++;
		return db.prepare('UPDATE jobs SET geo_keys = ? WHERE id = ?').bind(keys, row.id);
	});
	for (let i = 0; i < stmts.length; i += INGEST_BATCH_CHUNK) {
		await db.batch(stmts.slice(i, i + INGEST_BATCH_CHUNK));
	}

	if (all) {
		const last = rows.results.at(-1)?.id ?? null;
		return c.json({
			success: true as const,
			data: {
				scanned: rows.results.length,
				placed,
				remaining: null,
				next_after: last,
				has_more: rows.results.length === limit,
			},
		});
	}
	const remainingRow = await db
		.prepare('SELECT COUNT(*) AS n FROM jobs WHERE geo_keys IS NULL')
		.first<{ n: number }>();
	const remaining = remainingRow?.n ?? 0;
	return c.json({
		success: true as const,
		data: {
			scanned: rows.results.length,
			placed,
			remaining,
			next_after: null,
			has_more: remaining > 0,
		},
	});
});

// ============================================================================
// GET /directives — the union of every profile's scrape directives.
//
// The single source of truth for what the scraper should fetch. hadoku-scrape
// pulls this at the start of each run: it scrapes every company board and runs
// every keyword against its keyword-search providers (Remotive/RemoteOK/Muse).
// Companies and keywords are unified here — both are just "things a profile
// asked to be scraped" — so the scraper learns them the same way (pull), rather
// than companies being pushed target-by-target.
// ============================================================================

const directivesRoute = createRoute({
	method: 'get',
	path: '/directives',
	tags: ['Ingest'],
	summary: 'Scrape directives: union of all profiles’ companies + keywords, and their places',
	description:
		'Pulled by hadoku-scrape each run. `companies` = distinct (ats, slug) across ' +
		'every profile_companies row; `keywords` = the deduped (case-insensitive) union ' +
		'of every profile’s keywords. The scraper scrapes each company board and runs ' +
		'each keyword against its keyword-search providers. `places` = each profile’s ' +
		'home place (its `location`, resolved to a known place), radius and keywords, ' +
		'merged per (place, radius), so place-bound feeds can search a profile’s keywords ' +
		'around that profile’s place. Profiles whose location does not resolve, or that ' +
		'have no keywords, are not listed.',
	responses: {
		200: {
			description: 'Directive set',
			content: {
				'application/json': {
					schema: z
						.object({
							success: z.literal(true),
							data: z.object({
								companies: z.array(z.object({ ats: z.string(), slug: z.string() })),
								keywords: z.array(z.string()),
								places: z.array(
									z.object({
										name: z.string(),
										country: z.string(),
										radius_miles: z.number(),
										keywords: z.array(z.string()),
									})
								),
							}),
						})
						.openapi('DirectivesResponse'),
				},
			},
		},
	},
});

app.openapi(directivesRoute, async (c) => {
	const db = c.env.JOB_PLATFORM_DB;

	const companyRows = await db
		.prepare('SELECT DISTINCT ats, slug FROM profile_companies ORDER BY ats, slug')
		.all<{ ats: string; slug: string }>();

	const profileRows = await db
		.prepare('SELECT keywords, location, radius_miles FROM profiles ORDER BY rowid')
		.all<{ keywords: string | null; location: string | null; radius_miles: number | null }>();

	// Union keywords across all profiles, case-insensitively deduped but keeping
	// the first-seen casing (what the scraper searches with).
	const seen = new Set<string>();
	const keywords: string[] = [];
	for (const r of profileRows.results) {
		for (const kw of parseKeywordList(r.keywords)) {
			const key = kw.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			keywords.push(kw);
		}
	}

	const places = directivePlaces(profileRows.results);

	return c.json(
		{
			success: true as const,
			data: { companies: companyRows.results, keywords, places },
		},
		200
	);
});

// ── POST /ingest/backfill-salary — mine prose salary ranges for NULL rows ────
// Cursor-paged by id: unparseable rows stay NULL forever, so a WHERE-count stop
// condition would loop. Loop while has_more, passing back `cursor`.
const backfillSalaryRoute = createRoute({
	method: 'post',
	path: '/ingest/backfill-salary',
	tags: ['Ingest'],
	summary: 'Populate jobs.salary_min/max from description prose where NULL',
	request: {
		query: z.object({
			limit: z.coerce.number().int().min(1).max(2000).default(500),
			cursor: z.string().default('').openapi({ description: 'Last id from the previous call' }),
		}),
	},
	responses: {
		200: {
			description: 'Backfill batch complete',
			content: {
				'application/json': {
					schema: z
						.object({
							success: z.literal(true),
							data: z.object({
								scanned: z.number(),
								updated: z.number(),
								cursor: z.string(),
								has_more: z.boolean(),
							}),
						})
						.openapi('BackfillSalaryResponse'),
				},
			},
		},
	},
});

app.openapi(backfillSalaryRoute, async (c) => {
	const { limit, cursor } = c.req.valid('query');
	const db = c.env.JOB_PLATFORM_DB;

	const rows = await db
		.prepare(
			'SELECT id, description FROM jobs WHERE salary_max IS NULL AND id > ? ORDER BY id LIMIT ?'
		)
		.bind(cursor, limit)
		.all<{ id: string; description: string }>();

	let updated = 0;
	const stmts = [];
	for (const row of rows.results) {
		const parsed = parseSalaryRange(row.description);
		if (!parsed) continue;
		updated++;
		stmts.push(
			db
				.prepare('UPDATE jobs SET salary_min = ?, salary_max = ? WHERE id = ?')
				.bind(parsed.min, parsed.max, row.id)
		);
	}
	if (stmts.length) await db.batch(stmts);

	const last = rows.results.at(-1)?.id ?? cursor;
	return c.json({
		success: true as const,
		data: {
			scanned: rows.results.length,
			updated,
			cursor: last,
			has_more: rows.results.length === limit,
		},
	});
});

// ── POST /ingest/cull — one batch of the daily sweep of expired listings and
// stale descriptions. mgmt-api's jobplatform:sweep calls it until has_more is
// false; an operator can call it by hand the same way.
const cullRoute = createRoute({
	method: 'post',
	path: '/ingest/cull',
	tags: ['Ingest'],
	summary: `Delete listings older than ${CULL_DAYS} days (freshest of posted/first-seen/last-seen) and blank the descriptions of postings unseen for ${STRIP_DAYS}, sparing rows with owner activity`,
	responses: {
		200: {
			description: 'Cull batch complete',
			content: {
				'application/json': {
					schema: z
						.object({
							success: z.literal(true),
							data: z.object({ culled: z.number(), stripped: z.number(), has_more: z.boolean() }),
						})
						.openapi('CullResponse'),
				},
			},
		},
	},
});

app.openapi(cullRoute, async (c) => {
	const culled = await cullExpired(c.env.JOB_PLATFORM_DB);
	const stripped = await stripStaleDescriptions(c.env.JOB_PLATFORM_DB);
	recordEvent(c, {
		level: 'info',
		event: 'ingest.cull',
		message: `culled ${culled}, stripped ${stripped}`,
		context: { culled, stripped },
	});
	return c.json(
		{
			success: true as const,
			data: {
				culled,
				stripped,
				has_more: culled === CULL_BATCH || stripped === CULL_BATCH,
			},
		},
		200
	);
});

// ── /ingest/reconcile-mail — what the INBOX says about our applications ─────
//
// The queue is the runner's account of itself; this walks the employer's. It
// never overwrites `status` — the disagreement between the two is the product,
// and on 2026-09-19 the queue reported zero applications sent while a Pinecone
// confirmation sat unread for an application it had no row for.
//
// ALWAYS scoped to one owner. Mail to the owner's mailbox is evidence about the
// owner's applications; the first production run matched with no user filter
// and confirmed Pinecone against an identity that has no Pinecone application.
const reconcileMailRoute = createRoute({
	method: 'post',
	path: '/ingest/reconcile-mail',
	tags: ['Ingest'],
	summary: 'Reconcile ATS mail against the application queue',
	request: {
		query: ownerNameQuery.extend({
			reset: z
				.string()
				.optional()
				.openapi({ description: 'Replay from the first message rather than the stored cursor' }),
		}),
	},
	responses: {
		200: {
			description: 'Reconciliation complete',
			content: {
				'application/json': {
					schema: z
						.object({
							success: z.literal(true),
							data: z.object({
								scope_label: z.string(),
								scope_domains: z.number(),
								messages_seen: z.number(),
								confirmed: z.number(),
								verification_flagged: z.number(),
								unmatched: z.number(),
								duplicates_flagged: z.number(),
								ignored: z.number(),
								warnings: z.array(z.string()),
							}),
						})
						.openapi('ReconcileMailResponse'),
				},
			},
		},
		403: {
			description: 'Not the mailbox owner, or naming an owner without service/admin tier',
			content: { 'application/json': { schema: IdentityErrorResponseSchema } },
		},
		404: {
			description: 'No such owner name',
			content: { 'application/json': { schema: IdentityErrorResponseSchema } },
		},
		409: {
			description: 'That owner name has never signed in',
			content: { 'application/json': { schema: IdentityErrorResponseSchema } },
		},
		503: {
			description: 'Identity could not be resolved, or no mailbox owner is configured',
			content: { 'application/json': { schema: IdentityErrorResponseSchema } },
		},
		502: {
			description: 'The mail feed could not be read',
			content: { 'application/json': { schema: ErrorResponseSchema } },
		},
	},
});

app.openapi(reconcileMailRoute, async (c) => {
	const { reset, ownerName } = c.req.valid('query');
	const who = await effectiveUserId(c, ownerName);
	if (isEffectiveUserError(who)) return c.json(who.error.body, who.error.status);
	const refused = mailboxOwnerRefusal(c.env, who.userId);
	if (refused) return c.json(refused.body, refused.status);

	const report = await reconcileMail(c.env, who.userId, { reset: reset === 'true' });
	if ('error' in report) {
		// A feed we cannot read is reported, never treated as an empty mailbox.
		// "No mail" and "no access" look identical downstream, and telling them
		// apart is the entire reason this feature exists.
		recordEvent(c, {
			level: 'error',
			event: 'mail.reconcile_failed',
			message: report.error,
			context: { user_id: who.userId, reset: reset === 'true' },
		});
		return c.json({ success: false as const, error: 'Bad gateway', message: report.error }, 502);
	}
	recordEvent(c, {
		level: report.warnings.length ? 'warn' : 'info',
		event: 'mail.reconciled',
		message: `${report.messagesSeen} seen, ${report.confirmed} confirmed, ${report.unmatched} unmatched`,
		context: {
			user_id: who.userId,
			messages_seen: report.messagesSeen,
			confirmed: report.confirmed,
			verification_flagged: report.verificationFlagged,
			unmatched: report.unmatched,
			duplicates_flagged: report.duplicatesFlagged,
			warnings: report.warnings.slice(0, 5),
		},
	});
	return c.json(
		{
			success: true as const,
			data: {
				scope_label: report.scopeLabel,
				scope_domains: report.scopeDomains,
				messages_seen: report.messagesSeen,
				confirmed: report.confirmed,
				verification_flagged: report.verificationFlagged,
				unmatched: report.unmatched,
				duplicates_flagged: report.duplicatesFlagged,
				ignored: report.ignored,
				warnings: report.warnings,
			},
		},
		200
	);
});

// ── GET /ingest/reconcile-mail — what reconciliation currently says ──────────
//
// Shipped late, and the omission mattered: the first version wrote its findings
// into D1 with no way to read them back, so a feature whose entire purpose is
// making a disagreement VISIBLE delivered nothing a human could look at.
const reconcileViewRoute = createRoute({
	method: 'get',
	path: '/ingest/reconcile-mail',
	tags: ['Ingest'],
	summary: 'Read the current mail-reconciliation state for one owner',
	request: { query: ownerNameQuery },
	responses: {
		200: {
			description: 'Current reconciliation view',
			content: {
				'application/json': {
					schema: z
						.object({ success: z.literal(true), data: z.any() })
						.openapi('ReconcileViewResponse'),
				},
			},
		},
		403: {
			description: 'Not the mailbox owner, or naming an owner without service/admin tier',
			content: { 'application/json': { schema: IdentityErrorResponseSchema } },
		},
		404: {
			description: 'No such owner name',
			content: { 'application/json': { schema: IdentityErrorResponseSchema } },
		},
		409: {
			description: 'That owner name has never signed in',
			content: { 'application/json': { schema: IdentityErrorResponseSchema } },
		},
		503: {
			description: 'Identity could not be resolved, or no mailbox owner is configured',
			content: { 'application/json': { schema: IdentityErrorResponseSchema } },
		},
	},
});

app.openapi(reconcileViewRoute, async (c) => {
	const { ownerName } = c.req.valid('query');
	const who = await effectiveUserId(c, ownerName);
	if (isEffectiveUserError(who)) return c.json(who.error.body, who.error.status);
	const refused = mailboxOwnerRefusal(c.env, who.userId);
	if (refused) return c.json(refused.body, refused.status);

	const view = await reconcileView(c.env, who.userId);
	return c.json({ success: true as const, data: view }, 200);
});

export const ingestRoutes = app;
