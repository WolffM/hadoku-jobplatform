/**
 * GET /directives is gated at service tier: the scraper (service key) and
 * operators (admin) read it; a friend-tier key does not, since the response
 * holds every profile's companies and keywords.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BASE, createHarness, type Harness } from '../helpers/harness.ts';
import { seedProfile } from '../helpers/seed.ts';

let h: Harness;

before(async () => {
	h = await createHarness();
	await seedProfile(h.db, { id: 'tier-p1', user_id: 'u-tier', keywords: ['engineer'] });
});

after(async () => {
	await h.dispose();
});

describe('GET /directives tier gate', () => {
	it('refuses an anonymous caller', async () => {
		const res = await h.fetch(`${BASE}/directives`);
		assert.equal(res.status, 403);
	});

	it('refuses a friend-tier key', async () => {
		const res = await h.fetch(`${BASE}/directives`, { tier: 'friend', userId: 'some-friend' });
		assert.equal(res.status, 403);
	});

	it('serves the scraper at service tier', async () => {
		const res = await h.json<{ data: { keywords: string[] } }>(`${BASE}/directives`, {
			tier: 'service',
			userId: 'the-service',
		});
		assert.equal(res.status, 200);
		assert.ok(res.body.data.keywords.includes('engineer'));
	});

	it('serves an admin', async () => {
		const res = await h.fetch(`${BASE}/directives`, { tier: 'admin', userId: 'the-admin' });
		assert.equal(res.status, 200);
	});
});
