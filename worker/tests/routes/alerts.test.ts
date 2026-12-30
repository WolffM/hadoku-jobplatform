/**
 * Job alerts (routes/jobs/alerts.ts): what matches, whose they are, and the
 * promise a polling reader depends on: nothing is lost, and nothing it has
 * acknowledged comes back.
 */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BASE, createHarness, type Harness } from '../helpers/harness.ts';
import { seedJob, seedJobState, seedProfile, seedProfileCompany } from '../helpers/seed.ts';

const ALICE = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const BOB = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
const PROFILE = 'alerts-alice';

interface Config {
	enabled: boolean;
	min_score: number | null;
	include_remote: boolean;
	acknowledged_cursor: string | null;
	watching: { companies: { slug: string }[]; keywords: string[]; place: string | null };
}
interface Page {
	enabled: boolean;
	jobs: {
		id: string;
		score: number;
		cursor: string;
		matched: { company: boolean; keywords: string[] };
	}[];
	next_cursor: string | null;
	has_more: boolean;
}

let h: Harness;

before(async () => {
	h = await createHarness();
});
after(async () => {
	await h.dispose();
});
beforeEach(async () => {
	for (const table of [
		'profile_alerts',
		'profile_companies',
		'profiles',
		'blocked_companies',
		'job_feedback',
		'applications',
		'job_states',
		'jobs',
	]) {
		await h.db.prepare(`DELETE FROM ${table}`).run();
	}
	await seedJob(h.db, { id: 'old', title: 'Project Manager', slug: 'watched' });
	await seedProfile(h.db, { id: PROFILE, user_id: ALICE, keywords: ['project manager'] });
	await seedProfileCompany(h.db, {
		id: 'pc-1',
		profile_id: PROFILE,
		ats: 'greenhouse',
		slug: 'watched',
		display_name: 'Watched Co',
	});
});

function call<T>(method: string, path: string, body?: unknown, userId = ALICE) {
	return h.json<{ data: T; message?: string }>(`${BASE}${path}`, {
		method,
		tier: 'friend',
		userId,
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
}
const save = (body: unknown = { enabled: true }, userId = ALICE) =>
	call<{ config: Config }>('PUT', `/alerts/config?profile_id=${PROFILE}`, body, userId);
const config = (userId = ALICE) =>
	call<{ config: Config }>('GET', `/alerts/config?profile_id=${PROFILE}`, undefined, userId);
const read = (qs = '', userId = ALICE) =>
	call<Page>('GET', `/alerts/jobs?profile_id=${PROFILE}${qs}`, undefined, userId);
const ack = (cursor: string | null, userId = ALICE) =>
	call<{ acknowledged_cursor: string }>(
		'POST',
		`/alerts/ack?profile_id=${PROFILE}`,
		{ cursor },
		userId
	);
const ids = async (qs = '') => (await read(qs)).body.data.jobs.map((j) => j.id);
const setProfile = (sql: string, ...args: unknown[]) =>
	h.db
		.prepare(`UPDATE profiles SET ${sql} WHERE id = '${PROFILE}'`)
		.bind(...args)
		.run();
/** A posting that matches by keyword and not by company. */
const role = (id: string, extra: Partial<Parameters<typeof seedJob>[1]> = {}) =>
	seedJob(h.db, { id, title: 'Senior Project Manager', slug: 'elsewhere', ...extra });

describe('settings', () => {
	it('reads as disabled before the first save, and shows what the profile watches', async () => {
		const { status, body } = await config();
		assert.equal(status, 200);
		assert.equal(body.data.config.enabled, false);
		assert.equal(body.data.config.acknowledged_cursor, null);
		assert.deepEqual(body.data.config.watching.keywords, ['project manager']);
		assert.deepEqual(
			body.data.config.watching.companies.map((c) => c.slug),
			['watched']
		);
	});

	it('keeps omitted fields, clears min_score with null, and never moves the point', async () => {
		const first = await save({ enabled: true, min_score: 0.4, include_remote: false });
		await role('new-1');
		const second = await save({ min_score: null });
		assert.deepEqual(second.body.data.config, { ...first.body.data.config, min_score: null });
		assert.deepEqual(await ids(), ['new-1'], 'a save must not skip what is waiting');
		await save({ enabled: false });
		await save({ enabled: true });
		assert.deepEqual(await ids(), ['new-1'], 'nor must turning it off and on');
	});

	it('400s enabling a watch that could never match, and saves nothing', async () => {
		await setProfile("location = 'Nowhereville'");
		const unknown = await save();
		assert.equal(unknown.status, 400);
		assert.match(unknown.body.message ?? '', /Nowhereville/);
		await setProfile("location = NULL, keywords = '[]'");
		await h.db.prepare('DELETE FROM profile_companies').run();
		assert.equal((await save()).status, 400);
		assert.equal((await config()).body.data.config.acknowledged_cursor, null);
	});

	it('400s a score outside 0..1 and a cursor that is not one', async () => {
		assert.equal((await save({ min_score: 2 })).status, 400);
		await save();
		assert.equal((await ack('soon')).status, 400);
		assert.equal((await read('&cursor=-1')).status, 400);
	});

	it('answers enabled: false and nothing else while off', async () => {
		assert.deepEqual((await read()).body.data, {
			enabled: false,
			jobs: [],
			next_cursor: null,
			has_more: false,
		});
	});

	it('409s a read once the profile is edited into one that cannot be watched', async () => {
		await save();
		await setProfile("location = 'Nowhereville'");
		assert.equal((await read()).status, 409);
	});
});

describe('ownership', () => {
	it('403s a caller below friend on every route', async () => {
		for (const [method, path, body] of [
			['GET', '/alerts/config', undefined],
			['PUT', '/alerts/config', { enabled: true }],
			['GET', '/alerts/jobs', undefined],
			['POST', '/alerts/ack', { cursor: '1' }],
		] as const) {
			const res = await h.fetch(`${BASE}${path}?profile_id=${PROFILE}`, {
				method,
				...(body ? { body: JSON.stringify(body) } : {}),
			});
			assert.equal(res.status, 403, `${method} ${path}`);
		}
	});

	it("404s another person's profile on every route, and changes nothing", async () => {
		await save();
		await role('new-1');
		const before = (await config()).body.data.config;
		assert.equal((await config(BOB)).status, 404);
		assert.equal((await save({ enabled: false }, BOB)).status, 404);
		assert.equal((await read('', BOB)).status, 404);
		assert.equal((await ack('999', BOB)).status, 404);
		assert.deepEqual((await config()).body.data.config, before);
		assert.deepEqual(await ids(), ['new-1']);
	});

	it('lets a named service caller act for a person, and refuses anyone else', async () => {
		await h.db.prepare("UPDATE profiles SET user_id = 'user-hadoku'").run();
		const as = (userId: string) =>
			h.fetch(`${BASE}/alerts/config?profile_id=${PROFILE}&ownerName=Hadoku`, {
				tier: 'service',
				userId,
			});
		assert.equal((await as('the-service')).status, 200);
		assert.equal((await as('another-service')).status, 403);
	});
});

describe('reading and acknowledging', () => {
	it('starts at the newest posting: the existing corpus is not alerted', async () => {
		await save();
		assert.deepEqual(await ids(), []);
		await role('new-1');
		assert.deepEqual(await ids(), ['new-1']);
	});

	it('repeats a page until it is acknowledged, then never again', async () => {
		await save();
		await role('new-1');
		await role('new-2');
		const first = await read();
		assert.deepEqual(
			first.body.data.jobs.map((j) => j.id),
			['new-1', 'new-2']
		);
		assert.deepEqual((await read()).body, first.body, 'a reader that died gets the same page');
		assert.equal((await ack(first.body.data.next_cursor)).status, 200);
		assert.deepEqual(await ids(), []);
	});

	it('keeps a posting that arrives between the read and the acknowledge', async () => {
		await save();
		await role('new-1');
		const { next_cursor } = (await read()).body.data;
		await role('late');
		await ack(next_cursor);
		assert.deepEqual(await ids(), ['late']);
	});

	it('does not lose a posting stamped earlier but stored later', async () => {
		await save();
		await role('fast-batch', { scraped_at: '2026-08-02T00:00:10.000Z' });
		await ack((await read()).body.data.next_cursor);
		await role('slow-batch', { scraped_at: '2026-08-02T00:00:01.000Z' });
		assert.deepEqual(await ids(), ['slow-batch']);
	});

	it('is safe to repeat an acknowledge, and an old one never moves back', async () => {
		await save();
		await role('new-1');
		const older = (await read()).body.data.next_cursor;
		await role('new-2');
		const newer = (await read()).body.data.next_cursor;
		await ack(newer);
		for (const cursor of [newer, older]) {
			assert.equal((await ack(cursor)).body.data.acknowledged_cursor, newer);
		}
		assert.deepEqual(await ids(), []);
	});

	it('does not let an acknowledge past the newest posting swallow future ones', async () => {
		await save();
		await ack('999999');
		await role('new-1');
		assert.deepEqual(await ids(), ['new-1']);
	});

	it('comes back when the newest postings are deleted and their rowids reused', async () => {
		await save();
		await role('gone-1');
		await role('gone-2');
		await ack((await read()).body.data.next_cursor);
		await h.db.prepare("DELETE FROM jobs WHERE id LIKE 'gone-%'").run();
		await ack((await read()).body.data.next_cursor);
		await role('new-1');
		assert.deepEqual(await ids(), ['new-1']);
	});

	it('pages by limit without a gap or an overlap, by cursor and by acknowledge', async () => {
		await save();
		for (let i = 1; i <= 5; i++) await role(`new-${i}`);
		const want = ['new-1', 'new-2', 'new-3', 'new-4', 'new-5'];

		const byCursor: string[] = [];
		let cursor = '';
		for (let more = true; more;) {
			const { data } = (await read(`&limit=2${cursor && `&cursor=${cursor}`}`)).body;
			byCursor.push(...data.jobs.map((j) => j.id));
			cursor = data.next_cursor!;
			more = data.has_more;
		}
		assert.deepEqual(byCursor, want);

		// Reading on by cursor acknowledged nothing.
		const byAck: string[] = [];
		for (let more = true; more;) {
			const { data } = (await read('&limit=2')).body;
			byAck.push(...data.jobs.map((j) => j.id));
			await ack(data.next_cursor);
			more = data.has_more;
		}
		assert.deepEqual(byAck, want);
	});

	it('acknowledges part of a page by one posting’s own cursor', async () => {
		await save();
		await role('new-1');
		await role('new-2');
		await ack((await read()).body.data.jobs[0].cursor);
		assert.deepEqual(await ids(), ['new-2']);
	});

	it('bounds one read, and has_more leads past a stretch with no match', async () => {
		await save();
		await h.db
			.prepare(
				`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000)
				 INSERT INTO jobs (id, url, source_site, title, company, location, scraped_at)
				 SELECT 'filler-' || i, 'https://x.test/' || i, 'greenhouse', 'Nurse', 'Other', 'Remote', '2026-08-02'
				 FROM n`
			)
			.run();
		await role('beyond');
		const first = (await read()).body.data;
		assert.deepEqual([first.jobs.length, first.has_more], [0, true]);
		const second = (await read(`&cursor=${first.next_cursor}`)).body.data;
		assert.deepEqual([second.jobs.map((j) => j.id), second.has_more], [['beyond'], false]);
	});

	it('404s an acknowledge with no settings to move', async () => {
		assert.equal((await ack('1')).status, 404);
	});
});

describe('what matches', () => {
	it('keeps a watched company below min_score, and drops a keyword match there', async () => {
		await save({ enabled: true, min_score: 0.9 });
		const sunk = { location: 'Berlin, Germany', workplace_type: 'remote' };
		await seedJob(h.db, { id: 'by-company', title: 'Project Manager', slug: 'watched', ...sunk });
		await role('by-role', sunk);
		const { jobs } = (await read()).body.data;
		assert.deepEqual(
			jobs.map((j) => j.id),
			['by-company']
		);
		assert.ok(jobs[0].score < 0.9, `the score is reported as it is: ${jobs[0].score}`);
		assert.deepEqual(jobs[0].matched, { company: true, keywords: ['project manager'] });
		await save({ min_score: null });
		assert.deepEqual(await ids(), ['by-company', 'by-role']);
	});

	it('keeps a keyword match at or above min_score', async () => {
		await save({ enabled: true, min_score: 0.01 });
		await role('by-role');
		assert.deepEqual(await ids(), ['by-role']);
	});

	it('fills a page past keyword matches the score floor drops', async () => {
		await save({ enabled: true, min_score: 0.9 });
		for (let i = 0; i < 3; i++) await role(`low-${i}`);
		await seedJob(h.db, { id: 'by-company', title: 'Nurse', slug: 'watched' });
		assert.deepEqual(await ids('&limit=1'), ['by-company']);
	});

	it('knows a watched company by name when the posting came from elsewhere', async () => {
		await save();
		await seedJob(h.db, {
			id: 'by-name',
			title: 'Nurse',
			company: ' WATCHED co ',
			ats: null,
			slug: null,
		});
		await seedJob(h.db, { id: 'other', title: 'Nurse', company: 'Other', slug: 'other' });
		assert.deepEqual(await ids(), ['by-name']);
	});

	it('looks for keywords in the title only, as whole words, on the profile’s track', async () => {
		await setProfile("track = 'manager'");
		await save();
		await role('on-track', { role_track: 'manager' });
		await role('off-track', { role_track: 'ic' });
		await role('in-text', {
			title: 'Nurse',
			role_track: 'manager',
			description: 'Reports to the project manager.',
		});
		await seedJob(h.db, { id: 'by-company', title: 'Nurse', slug: 'watched', role_track: 'ic' });
		assert.deepEqual(await ids(), ['on-track', 'by-company']);
	});

	it('keeps to the radius for both kinds of match; include_remote decides on remote', async () => {
		await setProfile("location = 'Berlin, Germany', radius_miles = 30");
		assert.equal((await save()).body.data.config.watching.place, 'berlin-de');
		const onsite = { workplace_type: 'onsite' };
		await role('near', { location: 'Berlin, Germany', ...onsite });
		await role('far', { location: 'Munich, Germany', ...onsite });
		await seedJob(h.db, { id: 'far-co', slug: 'watched', location: 'London, UK', ...onsite });
		await role('remote', { location: 'Remote', workplace_type: 'remote' });
		assert.deepEqual(await ids(), ['near', 'remote']);
		await save({ include_remote: false });
		assert.deepEqual(await ids(), ['near']);
	});

	it('leaves out what this person triaged, voted on, applied to, blocked or typed in', async () => {
		await save();
		for (const id of ['saved', 'dismissed', 'voted', 'applied', 'bobs']) await role(id);
		await role('blocked', { company: 'Initech ' });
		await role('typed', { source_site: 'manual' });
		await seedJobState(h.db, { job_id: 'saved', user_id: ALICE, state: 'saved' });
		await seedJobState(h.db, { job_id: 'dismissed', user_id: ALICE, state: 'dismissed' });
		await seedJobState(h.db, { job_id: 'bobs', user_id: BOB, state: 'dismissed' });
		await call('PUT', '/jobs/voted/feedback', { vote: -1 });
		await call('PUT', '/blocked-companies', { company: 'initech' });
		await h.db
			.prepare(
				`INSERT INTO applications (id, user_id, job_id, variant_slug, mode, status, created_at, updated_at)
				 VALUES ('a1', ?, 'applied', 'packet', 'review', 'queued', '2026-08-02', '2026-08-02')`
			)
			.bind(ALICE)
			.run();
		assert.deepEqual(await ids(), ['bobs'], 'another person’s triage hides nothing');
	});

	it('does not alert a posting again when a later scrape re-sends it', async () => {
		await save();
		const send = () =>
			call('POST', '/ingest', {
				source: 'greenhouse',
				board_slug: 'watched',
				batch_number: 1,
				is_final: true,
				jobs: [
					{
						id: 'greenhouse_1',
						url: 'https://boards.greenhouse.io/watched/jobs/1',
						source_site: 'greenhouse',
						title: 'Project Manager',
						company: 'Watched Co',
						location: 'Remote',
						job_type: 'full_time',
						workplace_type: 'remote',
						description: 'x',
						raw: {},
					},
				],
			});
		assert.equal((await send()).status, 200);
		const page = (await read()).body.data;
		assert.deepEqual(
			page.jobs.map((j) => j.id),
			['greenhouse_1']
		);
		await ack(page.next_cursor);
		await send();
		assert.deepEqual(await ids(), []);
	});
});

describe('deletion', () => {
	it('goes with the profile', async () => {
		await save();
		assert.equal((await call('DELETE', `/profiles/${PROFILE}`)).status, 200);
		const row = await h.db.prepare('SELECT COUNT(*) AS n FROM profile_alerts').first();
		assert.deepEqual(row, { n: 0 });
		assert.equal((await config()).status, 404);
	});
	// The account erase is covered with every other per-person table in erase.test.ts.
});
