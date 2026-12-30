import { z } from '@hono/zod-openapi';
import { DetailedErrorResponseSchema, createSuccessResponseSchema } from '@wolffm/worker-utils';
import { IC_LEVELS, MANAGER_LEVELS } from './roleClassify.js';

export const ErrorResponseSchema = DetailedErrorResponseSchema;
const S = createSuccessResponseSchema;

// ============================================================================
// Health
// ============================================================================

export const HealthResponseSchema = z
	.object({
		status: z.enum(['healthy', 'degraded', 'unhealthy']),
		service: z.literal('jobplatform-worker'),
		timestamp: z.string(),
	})
	.openapi('HealthResponse');

// ============================================================================
// Profiles
// ============================================================================

// The two orthogonal axes of "what kind of role am I looking for". `track` is a
// hard filter on jobs.role_track; `levels` is a graded score factor. See
// worker/src/roleClassify.ts for how a posting gets classified onto them.
export const ProfileTrackSchema = z.enum(['ic', 'manager', 'either']).openapi('ProfileTrack');
export const RoleLevelSchema = z.enum([...IC_LEVELS, ...MANAGER_LEVELS]).openapi('RoleLevel');

/**
 * View defaults a UI passes to GET /jobs (migration 0034). Not scoring
 * criteria: rank.ts's criteriaHash leaves them out, so they never touch the
 * precomputed ranking.
 */
const ProfileViewDefaultsShape = {
	/** near= centre: a place key from GET /locations or free text, stored as given. */
	location: z.string().trim().max(100).nullable(),
	radius_miles: z.number().int().min(1).max(500),
	min_salary: z.number().int().min(0).max(10_000_000).nullable(),
	include_undisclosed_salary: z.boolean(),
	us_only: z.boolean(),
};

export const ProfileSchema = z
	.object({
		id: z.string(),
		name: z.string(),
		keywords: z.array(z.string()),
		track: ProfileTrackSchema,
		levels: z.array(RoleLevelSchema),
		remote_pref: z.enum(['remote', 'hybrid', 'onsite', 'any']),
		...ProfileViewDefaultsShape,
		created_at: z.string(),
		// True for the shared default profile (id 'default') — whether the caller
		// is seeing the code seed or their own edited copy. Regular profiles omit
		// it (defaults to false).
		is_default: z.boolean().default(false),
	})
	.openapi('Profile');

/** A profile's writable fields, with no defaults (see UpdateProfileSchema). */
const ProfileWritableShape = {
	name: z.string().min(1),
	keywords: z.array(z.string()),
	track: ProfileTrackSchema,
	levels: z.array(RoleLevelSchema),
	remote_pref: z.enum(['remote', 'hybrid', 'onsite', 'any']),
	...ProfileViewDefaultsShape,
};

export const CreateProfileSchema = z
	.object({
		...ProfileWritableShape,
		keywords: ProfileWritableShape.keywords.default([]),
		track: ProfileWritableShape.track.default('either'),
		levels: ProfileWritableShape.levels.default([]),
		remote_pref: ProfileWritableShape.remote_pref.default('any'),
		location: ProfileWritableShape.location.default(null),
		radius_miles: ProfileWritableShape.radius_miles.default(25),
		min_salary: ProfileWritableShape.min_salary.default(null),
		include_undisclosed_salary: ProfileWritableShape.include_undisclosed_salary.default(true),
		us_only: ProfileWritableShape.us_only.default(false),
	})
	.openapi('CreateProfile');

/**
 * Every field optional and NOT defaulted: an omitted field keeps its stored
 * value. Built from the default-free shape on purpose — under zod 4,
 * `CreateProfileSchema.partial()` still applies each field's `.default()`, so a
 * PUT naming only `radius_miles` used to reset keywords to [], track to
 * 'either', levels to [] and remote_pref to 'any'.
 */
export const UpdateProfileSchema = z
	.object(ProfileWritableShape)
	.partial()
	.openapi('UpdateProfile');

export const ProfilesResponseSchema = S(z.object({ profiles: z.array(ProfileSchema) })).openapi(
	'ProfilesResponse'
);
export const ProfileResponseSchema = S(z.object({ profile: ProfileSchema })).openapi(
	'ProfileResponse'
);
export const DeleteResponseSchema = S(
	z.object({ deleted: z.literal(true), id: z.string() })
).openapi('DeleteResponse');

// ============================================================================
// Jobs
// ============================================================================

export const ScoreBreakdownSchema = z
	.object({
		relevance: z.number(),
		level_match: z.number(),
		geo_fit: z.number(),
		comp_fit: z.number(),
		stack_fit: z.number(),
		domain_interest: z.number(),
		discipline_factor: z.number(),
	})
	.openapi('ScoreBreakdown');

/** As classified at ingest. 'unknown' only for a blank title. */
export const RoleTrackSchema = z.enum(['ic', 'manager', 'unknown']).openapi('RoleTrack');

// Triage states (V2) and the pipeline past "applied" (V5). 'new' is implicit —
// the absence of a job_states row. The DB column is unconstrained TEXT, so a
// state is a code-only change: this list is the one place it is made.
export const JOB_STATES = [
	'interested',
	'dismissed',
	'saved',
	'applied',
	'interviewing',
	'offered',
	'rejected',
] as const;
export const JobStateSchema = z.enum(JOB_STATES).openapi('JobState');
export type JobStateValue = z.infer<typeof JobStateSchema>;

// Read-only state on returned jobs. 'new' surfaces here when there's no row.
export const JobStateReadSchema = z.enum(['new', ...JOB_STATES]).openapi('JobStateRead');
export type JobStateReadValue = z.infer<typeof JobStateReadSchema>;

/** D1 hands back plain TEXT; anything this code never wrote reads as 'new'. */
export function asJobStateRead(v: string | null | undefined): JobStateReadValue {
	return v && (JOB_STATES as readonly string[]).includes(v) ? (v as JobStateValue) : 'new';
}

// The application lifecycle. 'needs_manual', 'failed' and 'job_closed' are the
// honest failure exits. The runner posts transitions via /applications/:id/status;
// only 'approved' is owner-only (via /applications/:id/approve).
//
// Declared here rather than beside the other application schemas because
// JobSummary now references it: a feed card has to be able to say that a
// posting is already queued.
export const ApplicationStatusSchema = z
	.enum(['queued', 'filled', 'approved', 'submitted', 'needs_manual', 'failed', 'job_closed'])
	.openapi('ApplicationStatus');

export const JobSummarySchema = z
	.object({
		id: z.string(),
		title: z.string(),
		company: z.string(),
		location: z.string(),
		workplace_type: z.string(),
		salary_min: z.number().nullable(),
		salary_max: z.number().nullable(),
		source_site: z.string(),
		/** null for a posting typed in by hand with no link. */
		url: z.string().nullable(),
		/**
		 * Where the form actually lives, when the posting names somewhere other
		 * than `url`. The feed carries it so a card's Apply lands on the same
		 * page the drawer's does — an Apply button that opens a different URL
		 * depending on which one you pressed is worse than no button.
		 */
		application_url: z.string().nullable(),
		posted_date: z.string().nullable(),
		scraped_at: z.string(),
		ats: z.string().nullable(),
		slug: z.string().nullable(),
		role_track: RoleTrackSchema,
		role_level: RoleLevelSchema.nullable(),
		score: z.number(),
		score_breakdown: ScoreBreakdownSchema,
		// 'new' when no row in job_states for the caller, or null when
		// unauthenticated (we don't know which user is asking).
		state: JobStateReadSchema.nullable(),
		/**
		 * The status of the caller's application for this job, or null if they
		 * have not queued one. Distinct from `state`: minting a packet lands a
		 * job_states row as 'saved', which says a kit was generated and nothing
		 * about whether the runner was ever given the job.
		 */
		application_status: ApplicationStatusSchema.nullable(),
		// The caller's curation vote + reasons, when authenticated; feed-only.
		vote: z
			.union([z.literal(1), z.literal(-1)])
			.nullable()
			.optional(),
		vote_reasons: z.array(z.string()).optional(),
	})
	.openapi('JobSummary');

/** V5: 1 high · 2 normal · 3 low. */
export const PrioritySchema = z.union([z.literal(1), z.literal(2), z.literal(3)]);

/** What a person tracks about one application (job_states, migration 0028). */
export const TrackingSchema = z
	.object({
		notes: z.string().nullable(),
		priority: PrioritySchema.nullable(),
		follow_up_at: z.string().nullable(),
		contact_name: z.string().nullable(),
		contact_email: z.string().nullable(),
	})
	.openapi('Tracking');

export const JobDetailSchema = JobSummarySchema.extend({
	/**
	 * Whether the form runner has an adapter for this posting. A PREDICTION
	 * read off the URL — no page has been opened. See worker/src/applyTier.ts.
	 *
	 * Detail-only, still, though the reason has narrowed: the feed now carries
	 * `application_url` (stage 2 selects it for the shortlist only, never for
	 * the whole corpus), so a card COULD compute the same tier this does. What
	 * is missing is the other half of the pair — `apply_verified` costs a query
	 * per board, and a tier shown without the evidence beside it reads as a
	 * check when it is a guess. The card links; the drawer explains.
	 */
	/**
	 * Where `slug` came from. 'scraped' is authoritative (the scraper fetched
	 * that board); 'guessed' was parsed from the URL and must be verified before
	 * anything builds another URL out of it; null predates the column and is
	 * treated as a guess. See migration 0018.
	 */
	slug_source: z.enum(['scraped', 'guessed', 'verified']).nullable(),
	apply_tier: z.enum(['supported', 'embedded', 'unsupported', 'unknown']),
	/**
	 * The runner has actually filled a form on this board before. Evidence,
	 * not inference — the only half of this pair that means "checked".
	 */
	apply_verified: z.boolean(),
	job_type: z.string(),
	description: z.string(),
	department: z.string().nullable(),
	scraper_used: z.string().nullable(),
	run_id: z.string().nullable(),
	state_updated_at: z.string().nullable(),
	/** V5 tracking; null when the caller has no state for this posting (or is anonymous). */
	tracking: TrackingSchema.nullable(),
	/** When a scrape last saw it on its board (null: never, or not a board posting). */
	last_seen_at: z.string().nullable(),
	/** Taken down: it has fallen behind its own board's scrapes (freshness.ts). */
	closed: z.boolean(),
}).openapi('JobDetail');

// PUT /jobs/:id/state — body
export const FEEDBACK_REASONS = [
	// downvote-flavored
	'pay',
	'location',
	'stack',
	'domain',
	'level',
	'company',
	// upvote-flavored
	'comp',
	'fit',
	'other',
] as const;

export const SetJobFeedbackSchema = z
	.object({
		vote: z.union([z.literal(1), z.literal(-1)]),
		// Multi-select: a posting can be wrong on several axes at once.
		reasons: z.array(z.enum(FEEDBACK_REASONS)).max(9).default([]),
	})
	.openapi('SetJobFeedback');

export const JobFeedbackResponseSchema = S(
	z.object({
		job_id: z.string(),
		vote: z.union([z.literal(1), z.literal(-1)]).nullable(),
		reasons: z.array(z.string()),
		updated_at: z.string(),
	})
).openapi('JobFeedbackResponse');

export const SetJobStateSchema = z
	.object({
		state: JobStateSchema,
		// Optional: the resume-api variant slug of the packet sent with this
		// application. Recorded (typically on "applied") so the state row remembers
		// what went out. Ignored for states where it makes no sense.
		variant_slug: z.string().optional(),
	})
	.openapi('SetJobState');

export const JobStateResponseSchema = S(
	z.object({
		job_id: z.string(),
		state: JobStateReadSchema,
		updated_at: z.string(),
	})
).openapi('JobStateResponse');

// GET /jobs/packets — every application packet the caller minted a link for:
// job_states rows carrying a variant_slug, joined with the job they belong to.
// The packet itself lives in resume-api; the slug is the key to both the public
// page (hadoku.me/resume?v={slug}) and the PDF (…/resume/api/resume.pdf?v=).
export const PacketSummarySchema = z
	.object({
		job_id: z.string(),
		title: z.string(),
		company: z.string(),
		location: z.string(),
		state: JobStateReadSchema,
		variant_slug: z.string(),
		updated_at: z.string(),
	})
	.openapi('PacketSummary');

export const PacketsResponseSchema = S(z.object({ packets: z.array(PacketSummarySchema) })).openapi(
	'PacketsResponse'
);

export const JobsResponseSchema = S(
	z.object({
		jobs: z.array(JobSummarySchema),
		total: z.number(),
		page: z.number(),
		limit: z.number(),
		has_more: z.boolean(),
	})
).openapi('JobsResponse');

export const JobResponseSchema = S(z.object({ job: JobDetailSchema })).openapi('JobResponse');

// ============================================================================
// Applications — the approve-to-apply queue (issue #15)
// ============================================================================

// 'review' pauses after the runner fills the form (owner approves the
// screenshot before submit); 'auto' fills and submits in one pass.
export const ApplicationModeSchema = z.enum(['review', 'auto']).openapi('ApplicationMode');

// queued → filled → approved → submitted, with needs_manual / failed as the
export const ApplyRequestSchema = z
	.object({
		mode: ApplicationModeSchema.optional(),
		/**
		 * Queue it even though the posting looks taken down. The delisted check
		 * is an inference from scrape history; the owner can open the page and
		 * see for themselves, and this is how they overrule it.
		 */
		force: z.boolean().optional(),
		/**
		 * Queue this for the named person instead of the caller. SERVICE or
		 * ADMIN only — it is how the runner queues on the owner's behalf while
		 * authenticating as itself. A NAME, resolved against the registry; the
		 * string never reaches a database column (R5).
		 */
		ownerName: z.string().optional(),
	})
	.openapi('ApplyRequest');

export const ApplicationSchema = z
	.object({
		id: z.string(),
		job_id: z.string(),
		variant_slug: z.string(),
		mode: ApplicationModeSchema,
		status: ApplicationStatusSchema,
		error: z.string().nullable(),
		// Runner-written JSON blob: screenshot paths, confirmation ids, deep links,
		// and the `fingerprint` of the fill (see migration 0015).
		evidence: z.record(z.string(), z.unknown()).nullable(),
		// Digest of the fill the owner approved, copied off `evidence` by
		// POST /applications/:id/approve. The runner will not submit unless the
		// application it re-fills matches this. Null on anything not approved.
		approved_fingerprint: z.string().nullable(),
		created_at: z.string(),
		updated_at: z.string(),
	})
	.openapi('Application');

// GET /applications joins the job so the dashboard can render the queue
// without a second round-trip.
export const ApplicationSummarySchema = ApplicationSchema.extend({
	title: z.string(),
	company: z.string(),
	location: z.string(),
	/** The application form to open — where the Fill extension runs. */
	form_url: z.string(),
	/**
	 * The stored fill, reconciled against the answers that exist NOW.
	 *
	 * `evidence` is a photograph taken when the runner filled the form and is
	 * never rewritten — it is what an approval refers to. These three say what
	 * has changed underneath it, so a day-old snapshot stops being rendered as
	 * though it were a live check.
	 */
	answered_since: z.array(z.object({ question: z.string(), answer: z.string() })),
	still_unanswered: z.array(z.string()),
	/** Filled with something other than the stored standing answer. */
	overridden: z.array(z.object({ question: z.string(), filled: z.string(), stored: z.string() })),
}).openapi('ApplicationSummary');

export const ApplicationResponseSchema = S(z.object({ application: ApplicationSchema })).openapi(
	'ApplicationResponse'
);

export const ApplicationsResponseSchema = S(
	z.object({
		applications: z.array(ApplicationSummarySchema),
		/**
		 * Whose queue this is, as resolved for THIS request. `name` is the
		 * `ownerName` it was resolved from, null when the caller read their own.
		 * The unattended runner names its owner by display name, so it checks
		 * `userId` against a pinned one before touching a row: a rename, or a
		 * name someone else later claims, must stop the run rather than drain
		 * the wrong person's queue (hadoku-scraper#49).
		 */
		owner: z.object({ userId: z.string(), name: z.string().nullable() }),
	})
).openapi('ApplicationsResponse');

export const SetApplicationStatusSchema = z
	.object({
		status: ApplicationStatusSchema,
		// The current status's story: omitted → cleared (a stale error must not
		// outlive the failure it described). Evidence is the opposite — omitted →
		// kept, so a bare transition never wipes the runner's screenshots.
		error: z.string().optional(),
		evidence: z.record(z.string(), z.unknown()).optional(),
		/** Act as this registry display name. Admin, or a named service caller, only (mayActOnBehalf). */
		ownerName: z.string().optional(),
	})
	.openapi('SetApplicationStatus');

// ============================================================================
// Standing answers, and the queue of questions still missing one
// ============================================================================

export const AnswerSchema = z
	.object({
		/** Normalized question — what the runner matches on. See questionKey.ts. */
		question_key: z.string(),
		/** As the board worded it, so the owner recognises what they answered. */
		question: z.string(),
		answer: z.string(),
		updated_at: z.string(),
	})
	.openapi('Answer');

export const SetAnswerSchema = z
	.object({
		question: z.string().min(1),
		/**
		 * Deliberately allowed to be empty: "" is a real answer meaning "leave
		 * this blank", and forbidding it would leave the question in the queue
		 * forever with no way to dismiss it.
		 */
		answer: z.string(),
		/**
		 * Save this answer for the named person instead of the caller. SERVICE or
		 * ADMIN only, resolved against the registry; the string never reaches a
		 * database column (R5).
		 *
		 * A standing answer is the owner's own statement, which is an argument for
		 * keeping this caller-only — the same argument that keeps `ownerName` off
		 * `POST /applications/:id/approve`. The owner decided otherwise on
		 * 2026-09-08, and the two cases are not alike: approval is CONSENT to send
		 * a specific filled form, while an answer is a fact about the owner that
		 * the runner already collects from them and merely stores here. Writing one
		 * on their behalf sends nothing.
		 */
		ownerName: z.string().optional(),
	})
	.openapi('SetAnswer');

export const AnswerResponseSchema = S(z.object({ answer: AnswerSchema })).openapi('AnswerResponse');
export const AnswersResponseSchema = S(z.object({ answers: z.array(AnswerSchema) })).openapi(
	'AnswersResponse'
);

/**
 * Handing an application to someone else.
 *
 * A NAME, never a userId. `.strict()` is load-bearing: zod's default strips an
 * unknown key silently, so an old client sending `{"userId": "…"}` would arrive
 * as an empty body. Strict turns the retired field into a 400 that names itself
 * rather than a request that quietly means something else.
 */
export const ReassignOwnerInputSchema = z
	.object({
		name: z.string().trim().min(1).max(200).openapi({
			example: 'Hadoku',
			description:
				"The recipient's registry display name, as listed by GET /session/users/search. Resolved against the key registry; a name nobody holds is a 404 rather than a row assigned to nobody.",
		}),
	})
	.strict()
	.openapi('ReassignOwnerInput');

/**
 * An identity failure, carrying the resolver's own code.
 *
 * The three codes mean different things and the caller must be able to tell
 * them apart: NO_REGISTRY is OUR deployment failing and is retryable,
 * NAME_NOT_FOUND is a name nobody holds, NO_USER_ID is a real name that has
 * never signed in. Flattening them into one message sends someone hunting for
 * a typo in a name that was spelled correctly.
 */
export const IdentityErrorResponseSchema = ErrorResponseSchema.extend({
	code: z.enum(['NO_REGISTRY', 'NAME_NOT_FOUND', 'NO_USER_ID']).optional(),
}).openapi('IdentityErrorResponse');

export const ReassignOwnerResponseSchema = S(
	z.object({
		application_id: z.string(),
		/**
		 * WHO it went to — the R4 echo, so the caller can confirm the identity.
		 * `name` is nullable because a resolved identity legitimately may not
		 * carry a display name; declaring it non-null would be a claim about the
		 * registry that the registry does not make.
		 */
		grantedTo: z.object({ name: z.string().nullable(), tier: z.string().nullable() }),
	})
).openapi('ReassignOwnerResponse');

export const UnansweredQuestionSchema = z
	.object({
		question_key: z.string(),
		question: z.string(),
		/** Companies whose forms asked it. */
		companies: z.array(z.string()),
		applications: z.number(),
		/** How many applications it actually stopped (status needs_manual). */
		blocking: z.number(),
		/**
		 * The choices the form offers, empty when it is a free-text question.
		 * Not a hint: an answer has to match one of these verbatim to land, so
		 * a question with options must be answered by picking, never by typing.
		 */
		options: z.array(z.string()),
		/**
		 * Whether the form takes SEVERAL of `options` ("select all that apply").
		 * Answered with the picks joined by " | ", which the runner splits.
		 */
		multi: z.boolean(),
		/**
		 * Already-answered questions that look like this one — flagged for a
		 * human to judge, never applied.
		 *
		 * The word difference is the payload, not the similarity: two questions
		 * about work authorization that differ only by "United States" vs "the
		 * country where the job is located" are the SAME question in every
		 * respect except the one that decides the answer. Presenting a
		 * pre-filled guess gets it rubber-stamped; presenting the difference
		 * gets it read. Nothing here is stored until the owner saves it.
		 */
		similar: z.array(
			z.object({
				question_key: z.string(),
				question: z.string(),
				answer: z.string(),
				shared_terms: z.array(z.string()),
				/** Words this pending question adds — what it asks that the other did not. */
				only_in_pending: z.array(z.string()),
				/** Words only the answered one had — what that answer was scoped to. */
				only_in_answered: z.array(z.string()),
				/** One is negated and the other is not: a copied answer would state the opposite. */
				polarity_differs: z.boolean(),
				/** The runner's own rule would have transferred this unaided. */
				runner_would_match: z.boolean(),
			})
		),
		/**
		 * The personal fact this question asks, when it is one that does not vary
		 * by employer (sponsorship, work authorization, the demographics, where
		 * you live…). Null for anything that must be answered on its own —
		 * another country, a legal agreement, a follow-up, a future intent. See
		 * worker/src/questionFamily.ts.
		 */
		family: z.string().nullable(),
		family_label: z.string().nullable(),
		/** Every distinct answer the owner has given in this family, newest first. */
		family_answers: z.array(z.string()),
		/**
		 * THIS board's option that says what the owner last said in the family —
		 * or the answer as typed for free text. Null when no option clearly
		 * matches, and the owner picks. A suggestion to confirm, never saved
		 * on the owner's behalf.
		 */
		suggested: z.string().nullable(),
		/**
		 * The owner's saved answer, present only when it is the reason this
		 * question is back: it did not fit this board's options and blocked the
		 * row. Null for every question that simply has no answer yet.
		 */
		saved_answer: z.string().nullable(),
	})
	.openapi('UnansweredQuestion');

export const UnansweredResponseSchema = S(
	z.object({ questions: z.array(UnansweredQuestionSchema) })
).openapi('UnansweredResponse');

// ============================================================================
// V3 — tailored application packets (proxied to resume-api via service binding)
// ============================================================================

export const GenerateResumeRequestSchema = z
	.object({
		/** Block-selection hint forwarded to resume-api (e.g. "ml", "leadership"). */
		profile_type: z.string().optional(),
		/** false skips the pass-2 bullet rewrite (faster, less tailored). */
		tailor: z.boolean().optional(),
	})
	.openapi('GenerateResumeRequest');

export const GenerateResumeResponseSchema = S(
	z.object({
		resume_markdown: z.string(),
		blocks_used: z.array(z.string()),
		cached: z.boolean(),
	})
).openapi('GenerateResumeResponse');

export const GenerateCoverLetterRequestSchema = z
	.object({
		tone: z.enum(['formal', 'conversational']).optional(),
	})
	.openapi('GenerateCoverLetterRequest');

export const GenerateCoverLetterResponseSchema = S(
	z.object({
		cover_letter_markdown: z.string(),
		cached: z.boolean(),
	})
).openapi('GenerateCoverLetterResponse');

// ============================================================================
// Ingest
// ============================================================================

const IngestSalarySchema = z
	.object({
		min: z.number().nullable(),
		max: z.number().nullable(),
		currency: z.string().nullable(),
		period: z.string().nullable(),
		text: z.string().nullable(),
	})
	.nullable()
	.optional();

export const IngestJobSchema = z.object({
	id: z.string(),
	url: z.string(),
	source_site: z.string(),
	title: z.string(),
	company: z.string(),
	location: z.string(),
	job_type: z.string().default('unknown'),
	workplace_type: z.string().default('unknown'),
	salary: IngestSalarySchema,
	description: z.string().default(''),
	posted_date: z.string().nullable().optional(),
	application_url: z.string().nullable().optional(),
	department: z.string().nullable().optional(),
	scraper_used: z.string().nullable().optional(),
	raw: z.record(z.string(), z.unknown()).default({}),
});

export const IngestPayloadSchema = z
	.object({
		jobs: z.array(IngestJobSchema),
		// A free-form batch label (greenhouse/lever/ashby/linkedin/remotive/
		// remoteok/themuse/…). NOT an enum — every provider the scraper adds
		// would otherwise 400 the whole batch here (this silently dropped ashby
		// and all keyword-source jobs). Per-job `source_site` is authoritative.
		source: z.string(),
		/**
		 * The board slug the scraper actually fetched, e.g. "pinterest".
		 *
		 * Authoritative, and the reason this exists: `parseAtsSlug` has to GUESS
		 * the slug from the URL when an employer hosts its own careers site, and
		 * the guess is the hostname. That is right often enough to look fine —
		 * stripe.com→stripe, coinbase.com→coinbase — and wrong for 12 of 37
		 * employer-hosted boards measured 2026-09-01 (1,633 postings):
		 * pinterestcareers→pinterest, careers.datadoghq.com→datadog,
		 * withwaymo→waymo, and app.careerpuck.com→lyft, where the host carries
		 * no company name at all.
		 */
		board_slug: z.string().optional(),
		batch_number: z.number().int().positive(),
		is_final: z.boolean(),
		search_term: z.string().optional(),
	})
	.openapi('IngestPayload');

export const IngestResponseSchema = S(
	z.object({
		accepted: z.number(),
		skipped: z.number(),
		batch_number: z.number(),
		is_final: z.boolean(),
	})
).openapi('IngestResponse');

// ============================================================================
// Companies (user company subscriptions)
// ============================================================================

export const ProfileCompanySchema = z
	.object({
		id: z.string(),
		ats: z.string(),
		slug: z.string(),
		display_name: z.string(),
		added_at: z.string(),
	})
	.openapi('ProfileCompany');

export const AddProfileCompanySchema = z
	.object({
		ats: z.string().min(1),
		slug: z.string().min(1),
		display_name: z.string().min(1),
	})
	.openapi('AddProfileCompany');

export const ProbeCompanySchema = z
	.object({
		slugs: z.array(z.string().min(1)).min(1),
		providers: z.array(z.string()).optional(),
	})
	.openapi('ProbeCompany');

export const ProviderHitSchema = z
	.object({
		ats: z.string(),
		company_name: z.string().nullable(),
		n_jobs: z.number().int(),
		sample_titles: z.array(z.string()),
	})
	.openapi('ProviderHit');

export const ProbeCompanyResponseSchema = S(
	z.object({
		results: z.array(
			z.object({
				slug: z.string(),
				hits: z.array(ProviderHitSchema),
				unreachable: z.array(z.string()).optional().openapi({
					description:
						'Providers that did not answer (scraper ≥ 47bcdce). Missing from hits because they could not be asked, not because there is no board.',
				}),
			})
		),
	})
).openapi('ProbeCompanyResponse');

export const MatchCompanySchema = z
	.object({
		names: z.array(z.string().min(1)).min(1),
		providers: z.array(z.string()).optional(),
	})
	.openapi('MatchCompany');

export const CompanyMatchSchema = z
	.object({
		query: z.string(),
		matched: z.boolean(),
		ats: z.string().nullable(),
		slug: z.string().nullable(),
		company_name: z.string().nullable(),
		n_jobs: z.number().int(),
		sample_titles: z.array(z.string()),
		domain: z.string().nullable(),
		unreachable: z.array(z.string()).optional().openapi({
			description:
				'Providers that did not answer (scraper ≥ 47bcdce). Missing from hits because they could not be asked, not because there is no board.',
		}),
	})
	.openapi('CompanyMatch');

export const MatchCompanyResponseSchema = S(
	z.object({ results: z.array(CompanyMatchSchema) })
).openapi('MatchCompanyResponse');

export const ProfileCompaniesResponseSchema = S(
	z.object({ companies: z.array(ProfileCompanySchema) })
).openapi('ProfileCompaniesResponse');

export const AddProfileCompanyResponseSchema = S(
	z.object({
		company: ProfileCompanySchema,
		search_triggered: z.boolean(),
	})
).openapi('AddProfileCompanyResponse');

export const DeleteCompanyResponseSchema = S(
	z.object({ deleted: z.literal(true), id: z.string() })
).openapi('DeleteCompanyResponse');

// ============================================================================
// V5 pipeline — tracking an application after it is sent (routes/jobs/pipeline.ts)
// ============================================================================

/** Kinds a person writes; 'state' rows are written by PUT /jobs/:id/state only. */
export const PERSON_EVENT_KINDS = ['note', 'interview', 'contact', 'follow_up'] as const;
export const JobEventKindSchema = z.enum(['state', ...PERSON_EVENT_KINDS]).openapi('JobEventKind');

export const JobEventSchema = z
	.object({
		id: z.number().int(),
		job_id: z.string(),
		kind: JobEventKindSchema,
		from_state: JobStateSchema.nullable(),
		to_state: JobStateSchema.nullable(),
		note: z.string().nullable(),
		occurred_at: z.string(),
		created_at: z.string(),
	})
	.openapi('JobEvent');

export const JobEventsResponseSchema = S(z.object({ events: z.array(JobEventSchema) })).openapi(
	'JobEventsResponse'
);
export const JobEventResponseSchema = S(z.object({ event: JobEventSchema })).openapi(
	'JobEventResponse'
);

const NOTE_MAX = 5000;
/** A calendar date or a full ISO timestamp, as a person would enter either. */
const WhenSchema = z
	.string()
	.regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/, {
		message: 'a date (YYYY-MM-DD) or an ISO timestamp',
	});

export const AddJobEventSchema = z
	.object({
		kind: z.enum(PERSON_EVENT_KINDS),
		note: z.string().trim().min(1).max(NOTE_MAX),
		/** When it happened; defaults to now. */
		occurred_at: WhenSchema.optional(),
	})
	.openapi('AddJobEvent');

/** Every field optional; `null` clears one. At least one must be present. */
export const SetTrackingSchema = z
	.object({
		notes: z.string().max(NOTE_MAX).nullable().optional(),
		priority: PrioritySchema.nullable().optional(),
		follow_up_at: z
			.string()
			.regex(/^\d{4}-\d{2}-\d{2}$/, { message: 'a date, YYYY-MM-DD' })
			.nullable()
			.optional(),
		contact_name: z.string().trim().max(200).nullable().optional(),
		contact_email: z.string().trim().email().max(320).nullable().optional(),
	})
	.refine((o) => Object.values(o).some((v) => v !== undefined), {
		message: 'name at least one field to change',
	})
	.openapi('SetTracking');

export const TrackingResponseSchema = S(
	z.object({ job_id: z.string(), tracking: TrackingSchema })
).openapi('TrackingResponse');

export const PipelineItemSchema = z
	.object({
		job_id: z.string(),
		title: z.string(),
		company: z.string(),
		location: z.string(),
		workplace_type: z.string(),
		salary_min: z.number().nullable(),
		salary_max: z.number().nullable(),
		/** null for a posting typed in by hand with no link. */
		url: z.string().nullable(),
		posted_date: z.string().nullable(),
		state: JobStateSchema,
		updated_at: z.string(),
		tracking: TrackingSchema,
		variant_slug: z.string().nullable(),
		/** The apply queue's view of the same posting, when it has been queued. */
		application_status: ApplicationStatusSchema.nullable(),
		/** First time it moved to 'applied', from the timeline. */
		applied_at: z.string().nullable(),
		/** Newest timeline row, of any kind. */
		last_event_at: z.string().nullable(),
		/** When a scrape last saw it on its board (null: never, or not a board posting). */
		last_seen_at: z.string().nullable(),
		/** Taken down: it has fallen behind its own board's scrapes (freshness.ts). */
		closed: z.boolean(),
	})
	.openapi('PipelineItem');

export const PipelineResponseSchema = S(z.object({ items: z.array(PipelineItemSchema) })).openapi(
	'PipelineResponse'
);

// ============================================================================
// Blocked companies — a per-person feed filter (routes/jobs/blocked.ts)
// ============================================================================

export const BlockedCompanySchema = z
	.object({ company: z.string(), company_key: z.string(), created_at: z.string() })
	.openapi('BlockedCompany');

export const BlockedCompaniesResponseSchema = S(
	z.object({ companies: z.array(BlockedCompanySchema) })
).openapi('BlockedCompaniesResponse');

export const BlockCompanySchema = z
	.object({ company: z.string().trim().min(1).max(200) })
	.openapi('BlockCompany');

export const BlockedCompanyResponseSchema = S(z.object({ company: BlockedCompanySchema })).openapi(
	'BlockedCompanyResponse'
);

export const UnblockCompanyResponseSchema = S(
	z.object({ company_key: z.string(), deleted: z.boolean() })
).openapi('UnblockCompanyResponse');

// ============================================================================
// Alerts: new matching postings, pulled by a reader (routes/jobs/alerts.ts)
// ============================================================================

/** Opaque to a client: pass back what a read returned. */
export const AlertCursorSchema = z
	.string()
	.regex(/^\d{1,15}$/, 'not a cursor from GET /alerts/jobs');

export const AlertConfigSchema = z
	.object({
		profile_id: z.string(),
		enabled: z.boolean(),
		/** Floor for keyword matches only; a company match ignores it. */
		min_score: z.number().nullable(),
		/** Keep remote postings wherever they are, when the profile has a location. */
		include_remote: z.boolean(),
		/** null until the settings are first saved. */
		acknowledged_cursor: z.string().nullable(),
		acknowledged_at: z.string().nullable(),
		/** The profile's own fields, edited through /profiles. */
		watching: z.object({
			companies: z.array(z.object({ ats: z.string(), slug: z.string(), display_name: z.string() })),
			keywords: z.array(z.string()),
			track: ProfileTrackSchema,
			location: z.string().nullable(),
			radius_miles: z.number(),
			/** The known place `location` resolves to; null means no place filter. */
			place: z.string().nullable(),
		}),
	})
	.openapi('AlertConfig');

export const AlertConfigResponseSchema = S(z.object({ config: AlertConfigSchema })).openapi(
	'AlertConfigResponse'
);

export const UpdateAlertConfigSchema = z
	.object({
		enabled: z.boolean(),
		min_score: z.number().min(0).max(1).nullable(),
		include_remote: z.boolean(),
	})
	.partial()
	.openapi('UpdateAlertConfig');

export const AlertJobSchema = JobSummarySchema.omit({
	score_breakdown: true,
	state: true,
	application_status: true,
	vote: true,
	vote_reasons: true,
})
	.extend({
		/** Why it is here: a watched company, and/or the profile keywords in its title. */
		matched: z.object({ company: z.boolean(), keywords: z.array(z.string()) }),
		/** Acknowledging this covers this posting and everything before it. */
		cursor: z.string(),
	})
	.openapi('AlertJob');

export const AlertJobsResponseSchema = S(
	z.object({
		enabled: z.boolean(),
		jobs: z.array(AlertJobSchema),
		next_cursor: z.string().nullable(),
		has_more: z.boolean(),
	})
).openapi('AlertJobsResponse');

export const AckAlertsSchema = z.object({ cursor: AlertCursorSchema }).openapi('AckAlerts');

export const AckAlertsResponseSchema = S(
	z.object({ acknowledged_cursor: z.string(), acknowledged_at: z.string() })
).openapi('AckAlertsResponse');

// ============================================================================
// Insights — the caller's search, summarised (routes/jobs/insights.ts)
// ============================================================================

export const InsightsSchema = z
	.object({
		/** Postings in each state right now. */
		states: z.record(z.string(), z.number().int()),
		/** Postings that have EVER reached each stage, from the timeline, the apply queue and the state. */
		reached: z.object({
			applied: z.number().int(),
			responded: z.number().int(),
			interviewed: z.number().int(),
			offered: z.number().int(),
		}),
		/** Shares of `reached.applied`; null until something has been applied to. */
		rates: z.object({
			response: z.number().nullable(),
			interview: z.number().nullable(),
			offer: z.number().nullable(),
		}),
		/** Applications per ISO week (Monday, UTC), oldest first, the last 12 weeks, zeros included. */
		weekly_applied: z.array(z.object({ week: z.string(), count: z.number().int() })),
		/** What the applied-to postings are, by workplace type. */
		workplace: z.array(z.object({ workplace_type: z.string(), count: z.number().int() })),
		/** Most-asked skills across the pipeline's postings (dismissed excluded). */
		skills: z.array(
			z.object({
				skill: z.string(),
				postings: z.number().int(),
				/** Named in the stack of any of the caller's scoring profiles. */
				in_stack: z.boolean(),
			})
		),
		/** How many postings the skill counts were taken over. */
		skill_postings: z.number().int(),
	})
	.openapi('Insights');

export const InsightsResponseSchema = S(InsightsSchema).openapi('InsightsResponse');

// ============================================================================
// Skills (a person's own list) and a posting's match against it
// ============================================================================

export const SkillProficiencySchema = z.enum(['beginner', 'intermediate', 'expert']);

export const SkillSchema = z
	.object({
		id: z.number().int(),
		name: z.string(),
		category: z.string().nullable(),
		proficiency: SkillProficiencySchema,
		created_at: z.string(),
	})
	.openapi('Skill');

export const AddSkillSchema = z
	.object({
		name: z.string().trim().min(1).max(80),
		category: z.string().trim().max(80).optional(),
		proficiency: SkillProficiencySchema.default('intermediate'),
	})
	.openapi('AddSkill');

export const SkillsResponseSchema = S(z.object({ skills: z.array(SkillSchema) })).openapi(
	'SkillsResponse'
);
export const SkillResponseSchema = S(z.object({ skill: SkillSchema })).openapi('SkillResponse');

export const JobMatchResponseSchema = S(
	z.object({
		/** Skills the posting names that the caller has (canonical names). */
		matched: z.array(z.string()),
		/** Skills the posting names that the caller lacks. */
		missing: z.array(z.string()),
		/** Every skill the posting names, in vocabulary order. */
		detected: z.array(z.string()),
		/** matched / detected, 0–100 (0 when the posting names none). */
		score: z.number().int(),
		summary: z.string(),
		/** What the caller's side came from: their skills list, their profiles' stack, or nothing. */
		against: z.enum(['skills', 'profile_stack', 'none']),
	})
).openapi('JobMatchResponse');
