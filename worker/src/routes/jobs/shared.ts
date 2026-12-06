import { z, type OpenAPIHono } from '@hono/zod-openapi';
import { tierAtLeast, type HadokuAuthContext } from '@wolffm/worker-utils';
import { isIdentityError } from '@wolffm/worker-utils/identity';
import { mayActOnBehalf, ON_BEHALF_REFUSAL, resolveOwnerName } from '../../ownerName.js';
import type { D1Database, Fetcher } from '@cloudflare/workers-types';
import type { AppEnv } from '../../types.js';
import { NoIdentityError, resolveUserId } from '../../userId.js';
import { runAfterResponse, type HasExecutionCtx } from '../../background.js';
import { ALL_LEVELS, type RoleLevel } from '../../roleClassify.js';
import { ErrorResponseSchema, IdentityErrorResponseSchema } from '../../schemas.js';

export interface RouteContext {
	Bindings: AppEnv;
	Variables: { authContext: HadokuAuthContext };
}

/**
 * `?ownerName=` — declared on every route that honours it, GET and POST alike.
 *
 * The POSTs also take it in the body and the body wins; this is the half that
 * is discoverable from the schema. See `effectiveUserId` for why both are read.
 */
export const ownerNameQuery = z.object({
	ownerName: z.string().optional().openapi({
		description:
			"Act as this registry display name. Admin, or a service caller named in ON_BEHALF_CALLER_USER_IDS, only — this is how the PC-side runner reaches the owner's rows while authenticating as itself. Resolved against the key registry; never stored.",
	}),
});

/** The app every module in this directory registers onto. */
export type JobsApp = OpenAPIHono<RouteContext>;

// D1 hands back plain TEXT for the classified columns. Narrow it here so a row
// written before 0009 (or by a future classifier that learned a new rung)
// degrades to null/'unknown' instead of leaking a bogus value into the response
// and failing the OpenAPI enum.
export function asRoleLevel(v: string | null): RoleLevel | null {
	return v !== null && (ALL_LEVELS as readonly string[]).includes(v) ? (v as RoleLevel) : null;
}

export function asRoleTrack(v: string): 'ic' | 'manager' | 'unknown' {
	return v === 'ic' || v === 'manager' ? v : 'unknown';
}

// Resolve the caller to a user id, or null when unauthenticated.
//
// Prefers the edge-injected X-User-Id (the registry UUID that survives key
// rotation, and the identity job_states rows are keyed by after the one-time
// migration).
//
// Returns null when there is no identity to have — a public caller, or an
// authenticated one whose request never passed through the edge. The legacy
// credential-hash fallback that used to fill that gap is gone: it MINTED an id
// nothing could authenticate as, and derived it from the credential, so a
// rotation orphaned every row. See userId.ts.
export async function maybeUserId(c: {
	req: { header: (name: string) => string | undefined };
	get: (k: 'authContext') => HadokuAuthContext;
}): Promise<string | null> {
	const auth = c.get('authContext');
	if (!tierAtLeast(auth, 'friend') || !auth.credential) return null;
	try {
		return await resolveUserId(c);
	} catch (err) {
		// "maybe" is exactly what this means: authenticated, but nobody
		// established WHO, so there is no identity to scope rows to.
		if (err instanceof NoIdentityError) return null;
		throw err;
	}
}

/** The 403 for a caller with no identity to scope rows to. */
export const AUTH_REQUIRED = {
	success: false as const,
	error: 'Forbidden',
	message: 'Authentication required',
};

/** The OpenAPI entry for `AUTH_REQUIRED`, on a route with no other 403. */
export const FORBIDDEN_RESPONSE = {
	description: 'Forbidden',
	content: { 'application/json': { schema: ErrorResponseSchema } },
};

/** The 404 body for a row that does not exist, or is not the caller's. */
export function notFound(kind: string, id: string) {
	return { success: false as const, error: 'Not found', message: `${kind} '${id}' not found` };
}

/** Middleware for the mutating routes: admin/friend and above only. */
export async function gateAuthed(
	c: { get: (k: 'authContext') => HadokuAuthContext; json: (b: unknown, s?: number) => Response },
	next: () => Promise<void>
) {
	const auth = c.get('authContext');
	if (!tierAtLeast(auth, 'friend')) {
		return c.json(AUTH_REQUIRED, 403);
	}
	await next();
	return;
}

/** The score shape returned when nothing was scored. */
export const ZERO_BREAKDOWN = {
	relevance: 0,
	level_match: 0,
	geo_fit: 0,
	comp_fit: 0,
	stack_fit: 0,
	domain_interest: 0,
	discipline_factor: 0,
};

/**
 * Narrow jobs.slug_source to the values the API promises.
 *
 * Anything unrecognised — including the NULL on every row written before
 * migration 0018 — becomes 'guessed', which is the SAFE reading: a consumer
 * that will not build a URL from an unverified slug should treat "we don't
 * know where this came from" exactly like "we made it up".
 */
export function asSlugSource(value: string | null): 'scraped' | 'guessed' | 'verified' | null {
	if (value === null) return null;
	return value === 'scraped' || value === 'verified' ? value : 'guessed';
}

/** The refusal body, shaped to match ErrorResponseSchema / IdentityErrorResponseSchema. */
export interface IdentityRefusal {
	status: 403 | 404 | 409 | 503;
	body: {
		success: false;
		error: string;
		message: string;
		code?: 'NO_REGISTRY' | 'NAME_NOT_FOUND' | 'NO_USER_ID';
	};
}

/** An OpenAPI response entry whose body is an `IdentityRefusal`. */
export function identityError(description: string) {
	return {
		description,
		content: { 'application/json': { schema: IdentityErrorResponseSchema } },
	};
}

/**
 * The four refusals `effectiveUserId` can answer with, as OpenAPI response
 * entries. Spread into the `responses` of every route that resolves its caller
 * through it; a route whose 404 or 409 also means something of its own
 * overrides that entry after the spread with `identityError(...)`.
 */
export const IDENTITY_ERROR_RESPONSES = {
	403: identityError('Forbidden'),
	404: identityError('No such owner name'),
	409: identityError('That owner name has never signed in'),
	503: identityError('Identity could not be resolved right now — retry'),
};

/** What `effectiveUserId` decided, or the response the caller should get. */
export type EffectiveUser =
	{ userId: string; onBehalfOf: string | null } | { error: IdentityRefusal };

export function isEffectiveUserError(v: EffectiveUser): v is { error: IdentityRefusal } {
	return 'error' in v;
}

/**
 * Whose rows this request operates on.
 *
 * Without `ownerName` it is the caller's own — the browser case, unchanged.
 *
 * With `ownerName`, the caller is asking to act as a named person. That is how the
 * PC-side form runner works at all: it authenticates as a SERVICE and the queue
 * is keyed to a PERSON, so without this the two can never see the same rows.
 * The runner drained its own service-owned queue for a day while the owner's
 * dashboard showed nothing, which is what this exists to fix.
 *
 * ADMIN, OR A SERVICE CALLER NAMED IN ON_BEHALF_CALLER_USER_IDS
 * (ownerName.ts `mayActOnBehalf`), and that gate is the whole security of it:
 * whoever may pass `ownerName=SomeoneElse` can read and mutate another person's
 * queue. Service tier alone is every service key in the fleet and every person
 * with a service grant, so it used to be exactly that hole. Anyone else gets 403 — not a 404, because the row
 * they are reaching for is real and refusing to say so would be misleading
 * about their OWN permissions rather than about someone else's data.
 *
 * The name is resolved, never trusted (R5). What comes back is a userId from
 * the registry; `ownerName` itself never reaches a database column.
 *
 * IT IS READ FROM THE BODY *OR* THE QUERY, and the body wins. The routes split
 * on method — a GET has no body, a POST validates one — so the same caller had
 * to remember which shape each route wanted, and a POST silently ignored
 * `?ownerName=` and queued onto the CALLER's rows instead. That failure is
 * invisible from the response: the write succeeds, returns 200, and reports a
 * perfectly valid application that simply belongs to the wrong person. It cost
 * a debugging round on 2026-09-07 and would have cost another one every time.
 * Reading both here rather than per-route means no future route can reintroduce
 * it. Accepting the query adds no privilege: the on-behalf gate below
 * and the resolve-never-trust rule apply to the value whatever carried it.
 *
 * IT IS CALLED `ownerName`, NOT `owner`, AND THAT IS LOAD-BEARING. The field
 * carries a display NAME to be resolved — never an already-resolved identity —
 * and `owner` is one of the names the identity-model contract reserves for the
 * resolved kind (alongside userId/ownerUserId/ownerId), because there is no way
 * to re-resolve one of those and reading it off a body is therefore always
 * wrong. Under the old name this function's own call sites read as G3
 * violations while doing exactly the right thing, and the check could not tell
 * the difference from the field name alone — which is the point: if the two
 * kinds share a name, neither a reviewer nor a gate can separate them. Renamed
 * 2026-09-03. Keep any future on-behalf-of parameter in the `*Name` shape.
 */
export async function effectiveUserId(
	c: HasExecutionCtx & {
		req: {
			header: (name: string) => string | undefined;
			query?: (name: string) => string | undefined;
		};
		get: (k: 'authContext') => HadokuAuthContext;
		env: {
			EDGE?: Fetcher;
			HADOKU_SERVICE_KEY?: string;
			JOB_PLATFORM_DB: D1Database;
			ON_BEHALF_CALLER_USER_IDS?: string;
		};
	},
	ownerName: string | undefined
): Promise<EffectiveUser> {
	const named = ownerName?.trim() ? ownerName : c.req.query?.('ownerName');
	const callerId = await maybeUserId(c);
	if (!callerId) {
		return {
			error: {
				status: 403,
				body: AUTH_REQUIRED,
			},
		};
	}
	if (!named || !named.trim()) return { userId: callerId, onBehalfOf: null };

	if (!mayActOnBehalf(c.get('authContext'), callerId, c.env.ON_BEHALF_CALLER_USER_IDS)) {
		return {
			error: {
				status: 403,
				body: {
					success: false as const,
					error: 'Forbidden',
					message: ON_BEHALF_REFUSAL,
				},
			},
		};
	}

	const resolved = await resolveOwnerName(
		c.env.JOB_PLATFORM_DB,
		c.env.EDGE,
		c.env.HADOKU_SERVICE_KEY ?? '',
		named,
		Date.now(),
		(label, work) => runAfterResponse(c, label, work)
	);
	if (isIdentityError(resolved)) {
		// The three codes mean different things; 503 especially must not read as
		// "no such user" when it is our own resolver being unreachable.
		const status = ([404, 409, 503] as const).includes(resolved.status as 404 | 409 | 503)
			? (resolved.status as 404 | 409 | 503)
			: 503;
		return {
			error: {
				status,
				body: {
					success: false as const,
					error: status === 503 ? 'Unavailable' : status === 409 ? 'Conflict' : 'Not found',
					message: resolved.error,
					...(resolved.code ? { code: resolved.code } : {}),
				},
			},
		};
	}
	return { userId: resolved.userId, onBehalfOf: resolved.name };
}

/**
 * Narrow D1's plain TEXT `applications.status` to the union the schema declares.
 *
 * Same job as `asRoleTrack`/`asRoleLevel`: the column has no CHECK constraint,
 * so a value written by an older runner (or by hand) must not be handed to a
 * response typed as the union. Anything unrecognised reads as "no application",
 * which is the safe answer — a card then offers Apply rather than claiming a
 * status nothing else understands.
 */
export function asApplicationStatus(
	value: string | null
):
	'queued' | 'filled' | 'approved' | 'submitted' | 'needs_manual' | 'failed' | 'job_closed' | null {
	switch (value) {
		case 'queued':
		case 'filled':
		case 'approved':
		case 'submitted':
		case 'needs_manual':
		case 'failed':
		case 'job_closed':
			return value;
		default:
			return null;
	}
}
