/**
 * Job alerts: the postings a profile is watching for, handed to a reader that
 * polls (an agent on a timer) without losing or repeating any.
 *
 *   GET  /alerts/config?profile_id=  what is watched, and how far the reader got
 *   PUT  /alerts/config?profile_id=  turn it on or off, set the score floor
 *   GET  /alerts/jobs?profile_id=    matching postings since the acknowledged point
 *   POST /alerts/ack?profile_id=     move that point forward
 *
 * READING CHANGES NOTHING. Only the acknowledge moves the point, so a reader
 * that dies between the two gets the same postings again, and a repeated or
 * late acknowledge never moves it back.
 *
 * What matches: near the profile's location (when it has one), and either
 *   - from one of the profile's companies, whatever its title or score; or
 *   - a profile keyword in the title, on the profile's track, at or above
 *     `min_score` when one is set.
 * A company match skips the score on purpose: naming the employer is already
 * the decision, and the scorer sinks whole disciplines and regions.
 *
 * What is left out: anything the person has already acted on (a triage state, a
 * vote, an application), blocked employers, and postings typed in by hand.
 *
 * Each read covers at most WINDOW postings by rowid, a primary-key range, so
 * its cost does not grow with the corpus (issue #79) or with a long absence;
 * `has_more` says there is more to read, even when `jobs` is empty.
 *
 * Accepts `ownerName` like every per-person route, through effectiveUserId.
 */
import { createRoute, z } from '@hono/zod-openapi';
import type { D1Database } from '@cloudflare/workers-types';
import {
	AckAlertsResponseSchema,
	AckAlertsSchema,
	AlertConfigResponseSchema,
	AlertCursorSchema,
	AlertJobsResponseSchema,
	ErrorResponseSchema,
	UpdateAlertConfigSchema,
} from '../../schemas.js';
import { geoKeys, placesWithin, resolvePlace, type Place } from '../../geo.js';
import { MANUAL_SOURCE, publicUrl } from '../../ingestWrite.js';
import { loadScorableProfile, type ScorableProfile } from '../../profileScore.js';
import { jobsHead } from '../../rank.js';
import { scoreJob, wordHit } from '../../scoring.js';
import {
	asRoleLevel,
	asRoleTrack,
	effectiveUserId,
	gateAuthed,
	IDENTITY_ERROR_RESPONSES,
	identityError,
	isEffectiveUserError,
	type JobsApp,
	notFound,
	ownerNameQuery,
} from './shared.js';

/** Postings one read examines. A nightly scrape's additions are a few of these. */
const WINDOW = 1000;

interface AlertRow {
	enabled: number;
	min_score: number | null;
	include_remote: number;
	acked_rowid: number;
	acked_at: string | null;
}

interface WatchedCompany {
	ats: string;
	slug: string;
	display_name: string;
}

/** What a profile watches: its own fields, read as they are now. */
interface Watch {
	profile: ScorableProfile;
	companies: WatchedCompany[];
	location: string | null;
	radius_miles: number;
	place: Place | null;
}

interface CandidateRow {
	rowid: number;
	id: string;
	title: string;
	company: string;
	location: string;
	workplace_type: string;
	salary_min: number | null;
	salary_max: number | null;
	source_site: string;
	url: string;
	application_url: string | null;
	posted_date: string | null;
	scraped_at: string;
	ats: string | null;
	slug: string | null;
	role_track: string;
	role_level: string | null;
	geo_keys: string | null;
}

/** The profile's watch and its alert row, or null when it is not this person's. */
async function loadAlerts(
	db: D1Database,
	userId: string,
	profileId: string
): Promise<{ watch: Watch; alert: AlertRow | null } | null> {
	const owned = await db
		.prepare('SELECT location, radius_miles FROM profiles WHERE id = ? AND user_id = ?')
		.bind(profileId, userId)
		.first<{ location: string | null; radius_miles: number }>();
	if (!owned) return null;
	const [profile, companies, alert] = await Promise.all([
		loadScorableProfile(db, profileId),
		db
			.prepare(
				'SELECT ats, slug, display_name FROM profile_companies WHERE profile_id = ? ORDER BY added_at DESC'
			)
			.bind(profileId)
			.all<WatchedCompany>(),
		db
			.prepare(
				`SELECT enabled, min_score, include_remote, acked_rowid, acked_at
				 FROM profile_alerts WHERE profile_id = ?`
			)
			.bind(profileId)
			.first<AlertRow>(),
	]);
	return {
		watch: {
			profile,
			companies: companies.results,
			location: owned.location,
			radius_miles: owned.radius_miles,
			place: owned.location ? resolvePlace(owned.location) : null,
		},
		alert,
	};
}

/**
 * Why this profile cannot be watched, or null when it can. Said out loud
 * because the alternative is a reader that polls for weeks and hears nothing.
 */
function watchProblem({ profile, companies, location, place }: Watch): string | null {
	if (location && !place) {
		return `No known place matches the profile's location '${location}'; try GET /locations?q=`;
	}
	if (companies.length === 0 && !profile.keywords.some((k) => k.trim())) {
		return 'The profile has no companies and no keywords, so there is nothing to watch for';
	}
	return null;
}

function toConfig(profileId: string, watch: Watch, alert: AlertRow | null) {
	return {
		profile_id: profileId,
		enabled: alert?.enabled === 1,
		min_score: alert?.min_score ?? null,
		include_remote: alert ? alert.include_remote === 1 : true,
		acknowledged_cursor: alert ? String(alert.acked_rowid) : null,
		acknowledged_at: alert?.acked_at ?? null,
		watching: {
			companies: watch.companies,
			keywords: watch.profile.keywords,
			track: watch.profile.track,
			location: watch.location,
			radius_miles: watch.radius_miles,
			place: watch.place?.key ?? null,
		},
	};
}

const companyKey = (name: string) => name.trim().toLowerCase();

/** Tests a posting against the watch; null when it does not match. */
function buildMatcher({ profile, companies, place, radius_miles }: Watch, includeRemote: boolean) {
	const boards = new Set(companies.map((c) => `${c.ats}/${c.slug}`));
	// The same employer reaches the corpus through other sources too, where
	// there is no board to compare and its name is all there is.
	const names = new Set(companies.map((c) => companyKey(c.display_name)));
	const nearby = place ? new Set(placesWithin(place, radius_miles).map((p) => p.key)) : null;

	return (job: CandidateRow): { company: boolean; keywords: string[] } | null => {
		if (nearby && !(includeRemote && job.workplace_type === 'remote')) {
			const keys = (job.geo_keys ?? geoKeys(job.location)).split('|');
			if (!keys.some((k) => nearby.has(k))) return null;
		}
		const company = boards.has(`${job.ats}/${job.slug}`) || names.has(companyKey(job.company));
		const onTrack = profile.track === 'either' || job.role_track === profile.track;
		const keywords = onTrack ? profile.keywords.filter((k) => wordHit(job.title, k)) : [];
		return company || keywords.length > 0 ? { company, keywords } : null;
	};
}

/** The postings in (from, to] this person has not acted on, oldest first. */
async function loadCandidates(
	db: D1Database,
	userId: string,
	from: number,
	to: number
): Promise<CandidateRow[]> {
	const rows = await db
		.prepare(
			`SELECT j.rowid AS rowid, j.id, j.title, j.company, j.location, j.workplace_type,
			        j.salary_min, j.salary_max, j.source_site, j.url, j.application_url,
			        j.posted_date, j.scraped_at, j.ats, j.slug, j.role_track, j.role_level, j.geo_keys
			 FROM jobs j
			 WHERE j.rowid > ? AND j.rowid <= ?
			   AND j.source_site IS NOT '${MANUAL_SOURCE}'
			   AND NOT EXISTS (SELECT 1 FROM job_states s WHERE s.job_id = j.id AND s.user_id = ?)
			   AND NOT EXISTS (SELECT 1 FROM job_feedback f WHERE f.job_id = j.id AND f.user_id = ?)
			   AND NOT EXISTS (SELECT 1 FROM applications a WHERE a.job_id = j.id AND a.user_id = ?)
			   AND NOT EXISTS (SELECT 1 FROM blocked_companies b
			                   WHERE b.user_id = ? AND b.company_key = LOWER(TRIM(j.company)))
			 ORDER BY j.rowid`
		)
		.bind(from, to, userId, userId, userId, userId)
		.all<CandidateRow>();
	return rows.results;
}

async function loadDescriptions(db: D1Database, ids: string[]): Promise<Map<string, string>> {
	const rows = await db
		.prepare(`SELECT id, description FROM jobs WHERE id IN (${ids.map(() => '?').join(',')})`)
		.bind(...ids)
		.all<{ id: string; description: string }>();
	return new Map(rows.results.map((r) => [r.id, r.description]));
}

type AlertJob = z.infer<typeof AlertJobsResponseSchema>['data']['jobs'][number];

/**
 * One page: up to `limit` matches from the window after `from`, and the cursor
 * covering exactly what was examined. Descriptions are read `limit` at a time
 * and only until the page is full.
 */
async function readPage(
	db: D1Database,
	userId: string,
	watch: Watch,
	alert: AlertRow,
	from: number,
	to: number,
	limit: number
): Promise<{ jobs: AlertJob[]; next: number }> {
	const match = buildMatcher(watch, alert.include_remote === 1);
	const matches = (await loadCandidates(db, userId, from, to)).flatMap((job) => {
		const matched = match(job);
		return matched ? [{ job, matched }] : [];
	});

	const jobs: AlertJob[] = [];
	for (let i = 0; i < matches.length && jobs.length < limit; i += limit) {
		const chunk = matches.slice(i, i + limit);
		const descriptions = await loadDescriptions(
			db,
			chunk.map((m) => m.job.id)
		);
		for (const { job, matched } of chunk) {
			if (jobs.length === limit) break;
			const { rowid, geo_keys: _geoKeys, ...posting } = job;
			const role_level = asRoleLevel(job.role_level);
			const { score } = scoreJob(
				{ ...posting, role_level, description: descriptions.get(job.id) ?? '' },
				watch.profile
			);
			if (!matched.company && alert.min_score !== null && score < alert.min_score) continue;
			jobs.push({
				...posting,
				url: publicUrl(job.url),
				role_track: asRoleTrack(job.role_track),
				role_level,
				score,
				matched,
				cursor: String(rowid),
			});
		}
	}
	// A full page ends at its last posting; whatever is past it was not returned.
	return { jobs, next: jobs.length === limit ? Number(jobs[limit - 1].cursor) : to };
}

const alertsQuery = ownerNameQuery.extend({
	profile_id: z.string().min(1).openapi({ description: "One of the caller's own profiles." }),
});

const NOT_YOURS = identityError("No such profile among the caller's, or no such owner name");

const badRequest = (description: string) => ({
	description,
	content: { 'application/json': { schema: ErrorResponseSchema } },
});

export function registerAlertRoutes(app: JobsApp): void {
	app.use('/alerts/*', gateAuthed);

	app.openapi(
		createRoute({
			method: 'get',
			path: '/alerts/config',
			tags: ['Alerts'],
			summary: "A profile's alert settings, and what it watches for",
			request: { query: alertsQuery },
			responses: {
				200: {
					description: 'The settings; a profile that never had any reads as disabled',
					content: { 'application/json': { schema: AlertConfigResponseSchema } },
				},
				...IDENTITY_ERROR_RESPONSES,
				404: NOT_YOURS,
			},
		}),
		async (c) => {
			const { ownerName, profile_id } = c.req.valid('query');
			const who = await effectiveUserId(c, ownerName);
			if (isEffectiveUserError(who)) return c.json(who.error.body, who.error.status);
			const found = await loadAlerts(c.env.JOB_PLATFORM_DB, who.userId, profile_id);
			if (!found) return c.json(notFound('Profile', profile_id), 404);
			return c.json(
				{
					success: true as const,
					data: { config: toConfig(profile_id, found.watch, found.alert) },
				},
				200
			);
		}
	);

	app.openapi(
		createRoute({
			method: 'put',
			path: '/alerts/config',
			tags: ['Alerts'],
			summary: "Change a profile's alert settings; omitted fields keep their value",
			description:
				'The first save starts the watch at the newest posting, so what is already in the ' +
				'feed is not alerted. No later save moves that point; only POST /alerts/ack does.',
			request: {
				query: alertsQuery,
				body: { content: { 'application/json': { schema: UpdateAlertConfigSchema } } },
			},
			responses: {
				200: {
					description: 'The settings as saved',
					content: { 'application/json': { schema: AlertConfigResponseSchema } },
				},
				400: badRequest('The profile cannot be watched: nothing to match, or an unknown location'),
				...IDENTITY_ERROR_RESPONSES,
				404: NOT_YOURS,
			},
		}),
		async (c) => {
			const { ownerName, profile_id } = c.req.valid('query');
			const who = await effectiveUserId(c, ownerName);
			if (isEffectiveUserError(who)) return c.json(who.error.body, who.error.status);
			const db = c.env.JOB_PLATFORM_DB;
			const found = await loadAlerts(db, who.userId, profile_id);
			if (!found) return c.json(notFound('Profile', profile_id), 404);

			const body = c.req.valid('json');
			const current = toConfig(profile_id, found.watch, found.alert);
			const enabled = body.enabled ?? current.enabled;
			const problem = enabled ? watchProblem(found.watch) : null;
			if (problem) {
				return c.json({ success: false as const, error: 'Bad request', message: problem }, 400);
			}

			const now = new Date().toISOString();
			const saved = await db
				.prepare(
					`INSERT INTO profile_alerts
					   (profile_id, enabled, min_score, include_remote, acked_rowid, created_at, updated_at)
					 VALUES (?, ?, ?, ?, (SELECT COALESCE(MAX(rowid), 0) FROM jobs), ?, ?)
					 ON CONFLICT (profile_id) DO UPDATE SET
					   enabled = excluded.enabled, min_score = excluded.min_score,
					   include_remote = excluded.include_remote, updated_at = excluded.updated_at
					 RETURNING enabled, min_score, include_remote, acked_rowid, acked_at`
				)
				.bind(
					profile_id,
					enabled ? 1 : 0,
					body.min_score === undefined ? current.min_score : body.min_score,
					(body.include_remote ?? current.include_remote) ? 1 : 0,
					now,
					now
				)
				.first<AlertRow>();
			return c.json(
				{ success: true as const, data: { config: toConfig(profile_id, found.watch, saved) } },
				200
			);
		}
	);

	app.openapi(
		createRoute({
			method: 'get',
			path: '/alerts/jobs',
			tags: ['Alerts'],
			summary: 'Matching postings since the acknowledged point, oldest first',
			description:
				'Changes nothing: call POST /alerts/ack with `next_cursor` once the postings are ' +
				'handled. While `has_more` is true there are more to read, even when `jobs` is ' +
				'empty: acknowledge and read again, or pass `next_cursor` as `cursor`. A profile ' +
				'whose alerts are off answers `enabled: false` and no postings.',
			request: {
				query: alertsQuery.extend({
					cursor: AlertCursorSchema.optional().openapi({
						description: 'Read on from here instead of from the acknowledged point.',
					}),
					limit: z.coerce.number().int().min(1).max(100).default(50),
				}),
			},
			responses: {
				200: {
					description: 'A page of matches',
					content: { 'application/json': { schema: AlertJobsResponseSchema } },
				},
				...IDENTITY_ERROR_RESPONSES,
				404: NOT_YOURS,
				409: identityError(
					'The profile was edited into one that cannot be watched, or that owner name has never signed in'
				),
			},
		}),
		async (c) => {
			const { ownerName, profile_id, cursor, limit } = c.req.valid('query');
			const who = await effectiveUserId(c, ownerName);
			if (isEffectiveUserError(who)) return c.json(who.error.body, who.error.status);
			const db = c.env.JOB_PLATFORM_DB;
			const found = await loadAlerts(db, who.userId, profile_id);
			if (!found) return c.json(notFound('Profile', profile_id), 404);

			const { watch, alert } = found;
			if (alert?.enabled !== 1) {
				return c.json(
					{
						success: true as const,
						data: {
							enabled: false,
							jobs: [],
							next_cursor: alert ? String(alert.acked_rowid) : null,
							has_more: false,
						},
					},
					200
				);
			}
			const problem = watchProblem(watch);
			if (problem) {
				return c.json({ success: false as const, error: 'Conflict', message: problem }, 409);
			}

			// Never past the newest posting: if the newest ones were deleted, their
			// rowids are handed out again, and the point has to come back with them.
			const head = await jobsHead(db);
			const from = Math.min(cursor === undefined ? alert.acked_rowid : Number(cursor), head);
			const to = Math.min(from + WINDOW, head);
			const { jobs, next } =
				from < to
					? await readPage(db, who.userId, watch, alert, from, to, limit)
					: { jobs: [], next: from };
			return c.json(
				{
					success: true as const,
					data: { enabled: true, jobs, next_cursor: String(next), has_more: next < head },
				},
				200
			);
		}
	);

	app.openapi(
		createRoute({
			method: 'post',
			path: '/alerts/ack',
			tags: ['Alerts'],
			summary: 'Confirm everything up to a cursor as handled',
			description:
				'Takes `next_cursor`, or the `cursor` of the last posting handled. Safe to repeat: ' +
				'an older cursor than the acknowledged one changes nothing.',
			request: {
				query: alertsQuery,
				body: { content: { 'application/json': { schema: AckAlertsSchema } } },
			},
			responses: {
				200: {
					description: 'The acknowledged point now',
					content: { 'application/json': { schema: AckAlertsResponseSchema } },
				},
				...IDENTITY_ERROR_RESPONSES,
				404: identityError(
					"No such profile among the caller's, it has no alert settings, or no such owner name"
				),
			},
		}),
		async (c) => {
			const { ownerName, profile_id } = c.req.valid('query');
			const who = await effectiveUserId(c, ownerName);
			if (isEffectiveUserError(who)) return c.json(who.error.body, who.error.status);
			// Forward only, and never past the newest posting: an acknowledge
			// beyond it would swallow postings that have not arrived yet.
			const row = await c.env.JOB_PLATFORM_DB.prepare(
				`UPDATE profile_alerts
				 SET acked_rowid = MIN(MAX(acked_rowid, ?), (SELECT COALESCE(MAX(rowid), 0) FROM jobs)),
				     acked_at = ?
				 WHERE profile_id = (SELECT id FROM profiles WHERE id = ? AND user_id = ?)
				 RETURNING acked_rowid, acked_at`
			)
				.bind(Number(c.req.valid('json').cursor), new Date().toISOString(), profile_id, who.userId)
				.first<{ acked_rowid: number; acked_at: string }>();
			if (!row) return c.json(notFound('Alert settings for profile', profile_id), 404);
			return c.json(
				{
					success: true as const,
					data: { acknowledged_cursor: String(row.acked_rowid), acknowledged_at: row.acked_at },
				},
				200
			);
		}
	);
}
