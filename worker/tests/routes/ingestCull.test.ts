import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, type Harness } from '../helpers/harness.ts';
import { seedJob, seedJobState } from '../helpers/seed.ts';

const BASE = '/jobplatform/api';
const AUTH = {
	headers: { 'X-Edge-Auth': 'test-edge-secret', 'X-Hadoku-Tier': 'friend', 'X-User-Id': 'u-cull' },
};

let h: Harness;

before(async () => {
	h = await createHarness();
	const old = '2026-05-01T00:00:00.000Z'; // ~110 days before "now"
	const fresh = new Date().toISOString();
	await seedJob(h.db, { id: 'cull-old', title: 'Old dead posting', scraped_at: old });
	await h.db
		.prepare('UPDATE jobs SET last_seen_at = ?, posted_date = NULL WHERE id = ?')
		.bind(old, 'cull-old')
		.run();
	await seedJob(h.db, { id: 'cull-protected', title: 'Old but owner-touched', scraped_at: old });
	await h.db
		.prepare('UPDATE jobs SET last_seen_at = ? WHERE id = ?')
		.bind(old, 'cull-protected')
		.run();
	await seedJobState(h.db, { job_id: 'cull-protected', user_id: 'u-cull', state: 'applied' });
	await seedJob(h.db, { id: 'cull-fresh', title: 'Fresh posting', scraped_at: fresh });
	await h.db
		.prepare('UPDATE jobs SET last_seen_at = ? WHERE id = ?')
		.bind(fresh, 'cull-fresh')
		.run();
	// still-listed board job: posted long ago but seen this week
	await seedJob(h.db, { id: 'cull-alive', title: 'Old post still listed', scraped_at: old });
	await h.db
		.prepare('UPDATE jobs SET posted_date = ?, last_seen_at = ? WHERE id = ?')
		.bind(old, fresh, 'cull-alive')
		.run();
});

after(async () => {
	await h.dispose();
});

describe('POST /ingest/cull', () => {
	it('403s anonymously — maintenance is friend-gated', async () => {
		const res = await h.fetch(`${BASE}/ingest/cull`, { method: 'POST' });
		assert.equal(res.status, 403);
	});

	it("a scrape's final batch leaves expired rows for the daily sweep", async () => {
		const res = await h.fetch(`${BASE}/ingest`, {
			method: 'POST',
			...AUTH,
			body: JSON.stringify({
				jobs: [job({ id: 'cull-final', url: 'https://boards.greenhouse.io/acme/jobs/cull-final' })],
				source: 'greenhouse',
				batch_number: 1,
				is_final: true,
			}),
		});
		assert.equal(res.status, 200);
		const old = await h.db.prepare("SELECT id FROM jobs WHERE id = 'cull-old'").first();
		assert.ok(old, 'ingest no longer culls; jobplatform:sweep does');
	});

	it('culls expired rows, spares owner-touched, fresh, and still-listed ones', async () => {
		const { status, body } = await h.json<{ success: boolean; data: { culled: number } }>(
			`${BASE}/ingest/cull`,
			{ method: 'POST', ...AUTH }
		);
		assert.equal(status, 200);
		assert.ok(body.data.culled >= 1, 'at least the dead row goes');
		const remaining = await h.db
			.prepare("SELECT id FROM jobs WHERE id LIKE 'cull-%' ORDER BY id")
			.all<{ id: string }>();
		assert.deepEqual(
			remaining.results.map((r) => r.id),
			['cull-alive', 'cull-final', 'cull-fresh', 'cull-protected'],
			'only the untouchable dead row was deleted'
		);
	});
});

/** One minimal job as the scraper posts it. */
function job(over: { id: string; url: string }) {
	return {
		id: over.id,
		url: over.url,
		source_site: 'greenhouse',
		title: 'Engineer',
		company: 'Example',
		location: 'Remote',
		description: 'We build things.',
	};
}

async function ingest(
	jobs: ReturnType<typeof job>[],
	extra: { source: string; board_slug?: string }
) {
	return h.fetch(`${BASE}/ingest`, {
		method: 'POST',
		...AUTH,
		body: JSON.stringify({ jobs, batch_number: 1, is_final: false, ...extra }),
	});
}

describe('board_slug — the scraper knows which board it fetched', () => {
	/**
	 * `parseAtsSlug` guesses the slug from the hostname whenever an employer
	 * hosts its own careers site. Measured 2026-09-01, that guess is wrong for
	 * 12 of 37 employer-hosted Greenhouse boards — 1,633 postings — and the
	 * failure is silent: a wrong slug still looks like a slug, and only shows up
	 * when something tries to USE it (a derived apply URL 404s).
	 */
	it('prefers the scraper slug over the hostname guess', async () => {
		await ingest(
			[
				job({
					id: 'pin-1',
					url: 'https://www.pinterestcareers.com/jobs/?gh_jid=7888329',
				}),
			],
			{ source: 'greenhouse', board_slug: 'pinterest' }
		);
		const row = await h.db
			.prepare('SELECT ats, slug FROM jobs WHERE id = ?')
			.bind('pin-1')
			.first<{ ats: string; slug: string }>();
		assert.equal(row?.slug, 'pinterest', 'hostname says pinterestcareers; the board is pinterest');
		assert.equal(row?.ats, 'greenhouse');
	});

	it('still parses the URL when no board slug is sent', async () => {
		await ingest([job({ id: 'gh-1', url: 'https://boards.greenhouse.io/anthropic/jobs/123456' })], {
			source: 'greenhouse',
		});
		const row = await h.db
			.prepare('SELECT ats, slug FROM jobs WHERE id = ?')
			.bind('gh-1')
			.first<{ ats: string; slug: string }>();
		assert.equal(row?.slug, 'anthropic');
		assert.equal(row?.ats, 'greenhouse');
	});

	it('records that the scraper supplied the slug', async () => {
		await ingest([job({ id: 'prov-1', url: 'https://x.example.com/?gh_jid=1' })], {
			source: 'greenhouse',
			board_slug: 'pinterest',
		});
		const row = await h.db
			.prepare('SELECT slug_source FROM jobs WHERE id = ?')
			.bind('prov-1')
			.first<{ slug_source: string }>();
		assert.equal(row?.slug_source, 'scraped');
	});

	it('marks a hostname-derived slug as a guess', async () => {
		// The whole point: 'pinterestcareers' and 'pinterest' are both strings.
		// Only provenance tells a consumer which one it may build a URL from.
		await ingest([job({ id: 'prov-2', url: 'https://www.pinterestcareers.com/?gh_jid=2' })], {
			source: 'greenhouse',
		});
		const row = await h.db
			.prepare('SELECT slug, slug_source FROM jobs WHERE id = ?')
			.bind('prov-2')
			.first<{ slug: string; slug_source: string }>();
		assert.equal(row?.slug, 'pinterestcareers');
		assert.equal(row?.slug_source, 'guessed');
	});

	it('promotes a guess to scraped when the board is later named', async () => {
		await ingest([job({ id: 'prov-3', url: 'https://www.pinterestcareers.com/?gh_jid=3' })], {
			source: 'greenhouse',
		});
		await ingest([job({ id: 'prov-3', url: 'https://www.pinterestcareers.com/?gh_jid=3' })], {
			source: 'greenhouse',
			board_slug: 'pinterest',
		});
		const row = await h.db
			.prepare('SELECT slug, slug_source FROM jobs WHERE id = ?')
			.bind('prov-3')
			.first<{ slug: string; slug_source: string }>();
		assert.equal(row?.slug, 'pinterest');
		assert.equal(row?.slug_source, 'scraped');
	});

	it('heals a row already carrying the hostname guess', async () => {
		// Otherwise the rows written before this change keep a slug that derives
		// a 404 apply URL until someone runs a backfill.
		await ingest([job({ id: 'pin-2', url: 'https://www.pinterestcareers.com/jobs/?gh_jid=1' })], {
			source: 'greenhouse',
		});
		const before = await h.db
			.prepare('SELECT slug FROM jobs WHERE id = ?')
			.bind('pin-2')
			.first<{ slug: string }>();
		assert.equal(before?.slug, 'pinterestcareers');

		await ingest([job({ id: 'pin-2', url: 'https://www.pinterestcareers.com/jobs/?gh_jid=1' })], {
			source: 'greenhouse',
			board_slug: 'pinterest',
		});
		const after = await h.db
			.prepare('SELECT slug FROM jobs WHERE id = ?')
			.bind('pin-2')
			.first<{ slug: string }>();
		assert.equal(after?.slug, 'pinterest', 'a re-scrape corrects it');
	});
});

/**
 * The cull's own plan (it seeks idx_jobs_light and never reads the table) is
 * asserted on the statement the route really prepares, in coldScans.test.ts.
 */
describe('cull query plan', () => {
	it("a culled job's rank rows are found by index, not by scanning job_profile_rank", async () => {
		// The cascade from jobs runs exactly this lookup once per deleted job.
		// Without an index leading on job_id it scans the whole table, and 500
		// of those per cull outran D1's statement limit from 2026-10-17 (0027).
		const plan = await h.db
			.prepare('EXPLAIN QUERY PLAN SELECT 1 FROM job_profile_rank WHERE job_id = ?')
			.bind('x')
			.all<{ detail: string }>();
		const details = plan.results.map((r) => r.detail).join('\n');
		assert.match(
			details,
			/USING (COVERING )?INDEX idx_job_profile_rank_job/,
			`plan was:\n${details}`
		);
		assert.doesNotMatch(details, /^SCAN job_profile_rank\b/m, `plan was:\n${details}`);
	});

	it('the dropped indexes are gone, and the ones covering them remain', async () => {
		const rows = await h.db
			.prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
			.all<{ name: string }>();
		const names = new Set(rows.results.map((r) => r.name));
		for (const dropped of [
			'idx_job_states_user',
			'idx_job_feedback_user',
			'idx_profiles_user',
			'idx_jobs_company',
			'idx_jobs_freshness',
			'idx_jobs_scraped_at',
			'idx_jobs_role_track',
		]) {
			assert.ok(!names.has(dropped), `${dropped} should have been dropped (0019/0025/0035)`);
		}
		// Each drop was safe only because a wider index still serves the lookup.
		for (const kept of [
			'idx_job_states_user_state',
			'idx_profiles_user_default',
			'idx_jobs_light',
		]) {
			assert.ok(names.has(kept), `${kept} is what makes dropping its prefix safe`);
		}
	});
});

/**
 * `culled` is postings, and `has_more` follows from it (issue #79).
 *
 * It was `meta.changes`, which on D1 also counts the job_profile_rank rows the
 * delete cascades into: production reported `culled 5000` for a 500-posting
 * batch. `has_more: culled === 500` was therefore never true, and a backlog
 * drained only on mornings when the strip filled its own batch.
 */
describe('a cull batch reports postings, not rows written', () => {
	it('fills at 500 postings with has_more, then finishes', async () => {
		const old = '2026-05-01T00:00:00.000Z';
		const ids = Array.from({ length: 501 }, (_, i) => `many-${String(i).padStart(3, '0')}`);
		for (let i = 0; i < ids.length; i += 50) {
			await h.db.batch(
				ids.slice(i, i + 50).flatMap((id) => [
					h.db
						.prepare(
							`INSERT INTO jobs (id, url, source_site, title, company, location, description,
							                   scraped_at, last_seen_at)
							 VALUES (?, ?, 'greenhouse', 'Engineer', 'Example', 'Remote', '', ?, ?)`
						)
						.bind(id, `https://boards.greenhouse.io/many/jobs/${id}`, old, old),
					// Three profiles' rank rows each, as a ranked corpus has.
					h.db
						.prepare(
							`INSERT INTO job_profile_rank (profile_id, job_id, bound)
							 VALUES ('many-a', ?1, 0.5), ('many-b', ?1, 0.5), ('many-c', ?1, 0.5)`
						)
						.bind(id),
				])
			);
		}

		const round = () =>
			h.json<{ data: { culled: number; stripped: number; has_more: boolean } }>(
				`${BASE}/ingest/cull`,
				{ method: 'POST', ...AUTH }
			);
		const first = await round();
		assert.equal(first.body.data.culled, 500);
		assert.equal(first.body.data.has_more, true, 'a full batch means there may be more');
		const second = await round();
		assert.equal(second.body.data.culled, 1);
		assert.equal(second.body.data.has_more, false);

		const left = await h.db
			.prepare("SELECT COUNT(*) AS n FROM job_profile_rank WHERE job_id LIKE 'many-%'")
			.first<{ n: number }>();
		assert.equal(left?.n, 0, 'the rank rows went with their postings');
	});
});
