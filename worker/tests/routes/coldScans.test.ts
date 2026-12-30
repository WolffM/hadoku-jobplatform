/**
 * No request the feed, the cull or the rank build makes may walk the `jobs`
 * table itself (issue #79).
 *
 * `jobs` is ~495 MB for ~49k rows. Warm, a walk of it is 150 ms; cold it
 * measured 4.5-8.7 s on production, and D1 refuses the next statement once a
 * database has spent about ten seconds of query time in a ten-second window.
 * So one cold walk turned into `D1 DB is overloaded` 503s for whoever came
 * next: the unscored feed's COUNT(*) (2026-11-30, 12-03), a never-ranked
 * profile's live candidate pass (12-12), the cull's second round (ten
 * mornings). Migration 0035's idx_jobs_light carries every column those
 * statements filter, sort or score on.
 *
 * A database this size cannot be built here, and a plan does not depend on
 * one. So this records the SQL the worker ACTUALLY prepares while it serves
 * each request, and asks SQLite how it would run each statement. The planner
 * here is the one D1 runs, and production has no sqlite_stat tables to make it
 * choose differently (checked 2026-12-17).
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BASE, createHarness, type Harness } from '../helpers/harness.ts';
import { seedJob, seedProfile } from '../helpers/seed.ts';

const AUTH = { tier: 'friend' as const, userId: 'cold-user' };
const PROFILE = 'cold-p1';

let h: Harness;

before(async () => {
	h = await createHarness();
	await seedProfile(h.db, {
		id: PROFILE,
		user_id: 'cold-user',
		keywords: ['software engineer'],
		track: 'ic',
		levels: ['senior'],
	});
	for (let i = 0; i < 6; i++) {
		await seedJob(h.db, {
			id: `cold-${i}`,
			title: 'Senior Software Engineer',
			scraped_at: `2026-11-${String(10 + i).padStart(2, '0')}T00:00:00.000Z`,
		});
	}
});

after(async () => {
	await h.dispose();
});

interface Planned {
	sql: string;
	plan: string;
}

/** The plan of each statement the worker prepared that reads `jobs`. */
async function plansSince(run: () => Promise<void>): Promise<Planned[]> {
	h.prepared.length = 0;
	await run();
	await h.settle();
	const seen = [...new Set(h.prepared)].filter((sql) => /\bjobs\b/.test(sql));
	const out: Planned[] = [];
	for (const sql of seen) {
		const binds = Array.from({ length: sql.split('?').length - 1 }, () => null);
		const res = await h.db
			.prepare(`EXPLAIN QUERY PLAN ${sql}`)
			.bind(...binds)
			.all<{ detail: string }>();
		out.push({ sql, plan: res.results.map((r) => r.detail).join('\n') });
	}
	return out;
}

/**
 * A walk of the table: `jobs` as a loop that is neither answered from an index
 * alone nor a seek to particular rows. `SCAN j` is the plain one. `SEARCH j
 * USING INDEX` on a column with a handful of values is the same walk in index
 * order (idx_jobs_role_track was, until 0035 dropped it), so a non-covering
 * index is allowed only where it is named in SEEKS below.
 */
const SEEKS = [
	/USING (COVERING )?INDEX sqlite_autoindex_jobs_1 \(id=\?\)/, // the primary key
	/USING INTEGER PRIMARY KEY \(rowid[=<>]/,
	/^SEARCH jobs$/, // MAX(rowid): one step to the end of the table
	/USING (COVERING )?INDEX idx_jobs_url \(url=\?\)/,
	/USING (COVERING )?INDEX idx_jobs_ats_slug \(ats=\? AND slug=\?\)/,
];

function tableWalks(plan: string, allow: RegExp[] = []): string[] {
	return plan
		.split('\n')
		.filter((line) => /^(SCAN|SEARCH) (j|jobs)\b/.test(line))
		.filter((line) => !/USING COVERING INDEX idx_jobs_light/.test(line))
		.filter((line) => ![...SEEKS, ...allow].some((ok) => ok.test(line)));
}

function assertNoTableWalk(plans: Planned[], allow: RegExp[] = []): void {
	assert.ok(plans.length > 0, 'the request prepared no statement on jobs; nothing was checked');
	for (const { sql, plan } of plans) {
		assert.deepEqual(tableWalks(plan, allow), [], `walks the jobs table:\n${sql}\nplan:\n${plan}`);
	}
}

async function get(path: string, init?: Parameters<Harness['fetch']>[1]): Promise<void> {
	const res = await h.fetch(`${BASE}${path}`, init);
	assert.equal(res.status, 200, `${path} answered ${res.status}: ${await res.text()}`);
}

describe('no request walks the jobs table', () => {
	// The 11-30 and 12-03 sightings: an anonymous list with a filter on a
	// column no index held, so its COUNT(*) read all 49,782 rows.
	for (const query of [
		'workplace=remote',
		'q=engineer',
		'source=greenhouse',
		'track=ic',
		'min_salary=100000',
		'near=seattle&radius_miles=25',
		'sort=salary',
	]) {
		it(`the unscored feed, ${query}`, async () => {
			const plans = await plansSince(() => get(`/jobs?${query}`));
			assertNoTableWalk(plans);
			const count = plans.find((p) => /COUNT\(\*\)/.test(p.sql));
			assert.match(
				count?.plan ?? '',
				/USING COVERING INDEX idx_jobs_light/,
				`the total is not counted from the index:\n${count?.sql}\nplan:\n${count?.plan}`
			);
		});
	}

	it('the unscored feed for a signed-in person, with their state joins', async () => {
		assertNoTableWalk(
			await plansSince(() => get('/jobs?workplace=remote&hide_dismissed=true', AUTH))
		);
	});

	// The 12-12 sighting: a profile nobody has ranked yet is ranked live over
	// the whole corpus, and its ranking is then built behind the response.
	it("a never-ranked profile's live candidate pass, and the build behind it", async () => {
		const plans = await plansSince(() => get(`/jobs?profile_id=${PROFILE}&sort=score`, AUTH));
		assertNoTableWalk(plans);
		const pass = plans.find((p) => /ORDER BY j\.scraped_at DESC\s+LIMIT 50000/.test(p.sql));
		assert.match(
			pass?.plan ?? '',
			/SCAN j USING COVERING INDEX idx_jobs_light/,
			`the candidate pass reads rows, not the index:\n${pass?.sql}\nplan:\n${pass?.plan}`
		);
		const build = plans.find((p) =>
			/^SELECT id, title, location, workplace_type, salary_max, role_level FROM jobs$/.test(p.sql)
		);
		assert.match(
			build?.plan ?? '',
			/USING COVERING INDEX idx_jobs_light/,
			`the rank build reads rows, not the index:\nplan:\n${build?.plan}`
		);
	});

	// These never use the stored ranking, so every request is a live pass.
	for (const sort of ['interest', 'comp', 'relevance', 'date', 'salary']) {
		it(`the live pass under sort=${sort}`, async () => {
			assertNoTableWalk(
				await plansSince(() => get(`/jobs?profile_id=${PROFILE}&sort=${sort}`, AUTH))
			);
		});
	}

	it('the daily cull: both its statements seek the index', async () => {
		const plans = await plansSince(async () => {
			const res = await h.fetch(`${BASE}/ingest/cull`, { method: 'POST', ...AUTH });
			assert.equal(res.status, 200);
		});
		// The strip is not covering: a posting unseen for 14 days has its row
		// read for the description. The liveness test before it runs on the
		// index, so that is a few thousand rows and not the corpus.
		assertNoTableWalk(plans, [/^SEARCH j USING INDEX idx_jobs_light \(scraped_at<\?\)$/]);
		const cull = plans.find((p) => /^DELETE FROM jobs/.test(p.sql));
		const strip = plans.find((p) => /^UPDATE jobs SET description/.test(p.sql));
		assert.match(
			cull?.plan ?? '',
			/SEARCH j USING COVERING INDEX idx_jobs_light \(scraped_at<\?\)/,
			`plan:\n${cull?.plan}`
		);
		assert.match(
			strip?.plan ?? '',
			/SEARCH j USING INDEX idx_jobs_light \(scraped_at<\?\)/,
			`plan:\n${strip?.plan}`
		);
	});

	it('job alerts: a read seeks a rowid range, and saving or acknowledging reads one row', async () => {
		const query = `profile_id=${PROFILE}`;
		const send = async (method: string, path: string, body: unknown) => {
			const res = await h.fetch(`${BASE}${path}?${query}`, {
				method,
				...AUTH,
				body: JSON.stringify(body),
			});
			assert.equal(res.status, 200);
		};
		assertNoTableWalk(
			await plansSince(() => send('PUT', '/alerts/config', { enabled: true, min_score: 0 }))
		);
		const plans = await plansSince(() => get(`/alerts/jobs?${query}&cursor=0`, AUTH));
		assertNoTableWalk(plans);
		const window = plans.find((p) => /FROM jobs j\b/.test(p.sql));
		assert.match(
			window?.plan ?? '',
			/SEARCH j USING INTEGER PRIMARY KEY \(rowid>\? AND rowid<\?\)/,
			`plan:\n${window?.plan}`
		);
		assert.doesNotMatch(window?.plan ?? '', /TEMP B-TREE|SCAN/, `plan:\n${window?.plan}`);
		assertNoTableWalk(await plansSince(() => send('POST', '/alerts/ack', { cursor: '1' })));
	});

	it("the profile editor's track and level probes", async () => {
		assertNoTableWalk(await plansSince(() => get('/jobs/preflight?track=ic&level=senior')));
	});
});

describe('0035', () => {
	it('replaced idx_jobs_scraped_at, which idx_jobs_light leads with', async () => {
		const rows = await h.db
			.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'jobs'")
			.all<{ name: string }>();
		const names = rows.results.map((r) => r.name);
		assert.ok(names.includes('idx_jobs_light'), names.join(', '));
		assert.ok(!names.includes('idx_jobs_scraped_at'), names.join(', '));
	});

	it('a liveness bump writes no index but idx_jobs_light', async () => {
		// The bump is the largest write there is (every listed posting, every
		// scrape). 0035 accepts one index entry for it; a second index holding
		// last_seen_at would be a cost nobody decided on.
		const rows = await h.db
			.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'jobs'")
			.all<{ name: string; sql: string | null }>();
		const holding = rows.results.filter((r) => r.sql?.includes('last_seen_at')).map((r) => r.name);
		assert.deepEqual(holding, ['idx_jobs_light']);
	});
});
