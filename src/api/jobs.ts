import { authHeaders, type Auth } from './auth'
import type { ProfileTrack, RoleLevel } from './profiles'
import type { Tracking } from './pipeline'
import { trackedFetch } from '../telemetry'

/** Where the worker is mounted: every API module builds its URLs from this. */
export const BASE_URL = '/jobplatform/api'

export interface ScoreBreakdown {
  relevance: number
  level_match: number
  geo_fit: number
  comp_fit: number
  stack_fit: number
  domain_interest: number
  discipline_factor: number
}

/** As classified at ingest. 'unknown' only for a blank title. */
export type RoleTrack = 'ic' | 'manager' | 'unknown'

/**
 * Triage states (V2) and the pipeline past "applied" (V5). Mirrors JOB_STATES
 * in worker/src/schemas.ts. 'new' surfaces on read when the authed caller
 * hasn't touched a job yet. Writeable values exclude 'new' (no row = 'new').
 */
export type JobStateWrite =
  'interested' | 'dismissed' | 'saved' | 'applied' | 'interviewing' | 'offered' | 'rejected'
export type JobStateRead = 'new' | JobStateWrite

/** A curation vote on a posting: thumbs up or thumbs down. */
export type VoteValue = 1 | -1

/** Mirrors FEEDBACK_REASONS in worker/src/schemas.ts — one axis per vote. */
export type FeedbackReason =
  'pay' | 'location' | 'stack' | 'domain' | 'level' | 'company' | 'comp' | 'fit' | 'other'

export interface JobSummary {
  id: string
  title: string
  company: string
  location: string
  workplace_type: string
  salary_min: number | null
  salary_max: number | null
  source_site: string
  /** null for a posting typed in by hand with no link. */
  url: string | null
  /**
   * Where the form actually lives, when the posting names somewhere other than
   * `url`. The card's Apply uses `application_url ?? url` — the same expression
   * the drawer uses — so the two buttons can never open different pages.
   */
  application_url: string | null
  posted_date: string | null
  scraped_at: string
  ats: string | null
  slug: string | null
  /**
   * Whether the form runner has an adapter for this posting. A PREDICTION read
   * off the URL — nothing has been opened, so it must not be worded as if we
   * had checked.
   */
  apply_tier: 'supported' | 'embedded' | 'unsupported' | 'unknown'
  /** The runner has actually filled a form on this board. Evidence. */
  apply_verified: boolean
  role_track: RoleTrack
  role_level: RoleLevel | null
  score: number
  score_breakdown: ScoreBreakdown
  // null when caller is unauthenticated (no per-user join). 'new' when
  // there's no job_states row for the authed user.
  state: JobStateRead | null
  /**
   * The caller's application for this job, when one exists. Distinct from
   * `state`: minting a packet lands a job_states row as 'saved', which says a
   * kit was generated and nothing about whether the runner ever got the job.
   */
  application_status?: ApplicationStatus | null
  // The caller's curation vote, when authenticated. Only the feed populates
  // it — the detail endpoint doesn't — so undefined means "unknown", not
  // "unvoted".
  vote?: VoteValue | null
  vote_reasons?: string[]
}

export interface JobDetail extends JobSummary {
  job_type: string
  description: string
  department: string | null
  scraper_used: string | null
  run_id: string | null
  state_updated_at: string | null
  /** V5 tracking; null without a state (or signed out). */
  tracking: Tracking | null
}

export interface JobsListResponse {
  jobs: JobSummary[]
  total: number
  page: number
  limit: number
  has_more: boolean
}

export interface ListJobsOptions {
  profile_id?: string
  state?: JobStateRead
  hide_dismissed?: boolean
  /** Drop jobs already queued for the runner — they live under Applications. */
  hide_queued?: boolean
  page?: number
  limit?: number
  sort?: JobSort
  min_score?: number
  /** View filter only — never a profile criterion. Jobs with no listed salary survive it. */
  min_salary?: number
  workplace?: 'remote' | 'hybrid' | 'onsite'
  /** A place key from GET /locations; the feed keeps postings within `radius_miles` of it. */
  near?: string
  radius_miles?: number
  /** With `near`: whether remote postings stay in. The server defaults to yes. */
  include_remote?: boolean
}

export type JobSort = 'score' | 'date' | 'salary' | 'comp' | 'interest' | 'relevance'

interface Wrapped<T> {
  success: boolean
  data?: T
  error?: string
  message?: string
}

export class JobsApiError extends Error {
  constructor(
    message: string,
    public status: number
  ) {
    super(message)
    this.name = 'JobsApiError'
  }
}

async function parseWrapped<T>(response: Response): Promise<T> {
  const body = (await response.json()) as Wrapped<T>
  if (!response.ok || !body.success || !body.data) {
    throw new JobsApiError(body.message ?? body.error ?? `HTTP ${response.status}`, response.status)
  }
  return body.data
}

export async function listJobs(opts: ListJobsOptions, auth?: Auth): Promise<JobsListResponse> {
  const params = new URLSearchParams()
  if (opts.profile_id) params.set('profile_id', opts.profile_id)
  if (opts.state) params.set('state', opts.state)
  if (opts.hide_dismissed) params.set('hide_dismissed', 'true')
  if (opts.hide_queued) params.set('hide_queued', 'true')
  if (opts.page) params.set('page', String(opts.page))
  if (opts.limit) params.set('limit', String(opts.limit))
  if (opts.sort) params.set('sort', opts.sort)
  if (opts.min_score !== undefined) params.set('min_score', String(opts.min_score))
  if (opts.min_salary !== undefined) params.set('min_salary', String(opts.min_salary))
  if (opts.workplace) params.set('workplace', opts.workplace)
  if (opts.near) {
    params.set('near', opts.near)
    if (opts.radius_miles) params.set('radius_miles', String(opts.radius_miles))
    if (opts.include_remote === false) params.set('include_remote', 'false')
  }

  const url = `${BASE_URL}/jobs${params.toString() ? `?${params}` : ''}`
  const response = await trackedFetch(url, {
    method: 'GET',
    headers: authHeaders(auth),
    credentials: 'include'
  })
  return parseWrapped<JobsListResponse>(response)
}

/**
 * GET /jobs/preflight — how many corpus jobs match a keyword, track and/or
 * level. Powers the editor's per-field probes ("312 matching jobs"). The track
 * and level probes read the same classified columns the feed filters on, so the
 * count is exactly the population the selection would produce. Read-only.
 */
export async function preflightCount(
  probe: { keyword?: string; track?: Exclude<ProfileTrack, 'either'>; level?: RoleLevel },
  auth?: Auth
): Promise<number> {
  const params = new URLSearchParams()
  if (probe.keyword) params.set('keyword', probe.keyword)
  if (probe.track) params.set('track', probe.track)
  if (probe.level) params.set('level', probe.level)
  const response = await trackedFetch(`${BASE_URL}/jobs/preflight?${params}`, {
    method: 'GET',
    headers: authHeaders(auth),
    credentials: 'include'
  })
  const data = await parseWrapped<{ count: number }>(response)
  return data.count
}

export async function getJob(
  id: string,
  profileId: string | undefined,
  auth?: Auth
): Promise<JobDetail> {
  const params = profileId ? `?profile_id=${encodeURIComponent(profileId)}` : ''
  const response = await trackedFetch(`${BASE_URL}/jobs/${encodeURIComponent(id)}${params}`, {
    method: 'GET',
    headers: authHeaders(auth),
    credentials: 'include'
  })
  const data = await parseWrapped<{ job: JobDetail }>(response)
  return data.job
}

/**
 * PUT /jobs/:id/state — upsert the caller's triage state for one job.
 * Returns the new state + server-stamped updated_at. Pass variant_slug when
 * marking applied with a prepared packet, so the row remembers what was sent.
 */
export async function setJobState(
  id: string,
  state: JobStateWrite,
  auth?: Auth,
  variantSlug?: string
): Promise<{ job_id: string; state: JobStateRead; updated_at: string }> {
  const response = await trackedFetch(`${BASE_URL}/jobs/${encodeURIComponent(id)}/state`, {
    method: 'PUT',
    headers: authHeaders(auth, true),
    credentials: 'include',
    body: JSON.stringify(variantSlug ? { state, variant_slug: variantSlug } : { state })
  })
  return parseWrapped<{ job_id: string; state: JobStateRead; updated_at: string }>(response)
}

/**
 * PUT /jobs/:id/feedback — upsert the caller's vote on one posting: +1/-1
 * plus multi-select axis-aligned reasons. Same session auth as the state calls.
 */
export async function setJobFeedback(
  id: string,
  vote: VoteValue,
  reasons: FeedbackReason[],
  auth?: Auth
): Promise<{ job_id: string; vote: VoteValue | null; reasons: string[]; updated_at: string }> {
  const response = await trackedFetch(`${BASE_URL}/jobs/${encodeURIComponent(id)}/feedback`, {
    method: 'PUT',
    headers: authHeaders(auth, true),
    credentials: 'include',
    body: JSON.stringify({ vote, reasons })
  })
  return parseWrapped<{
    job_id: string
    vote: VoteValue | null
    reasons: string[]
    updated_at: string
  }>(response)
}

/**
 * DELETE /jobs/:id/feedback — clear the caller's vote on one posting.
 * Idempotent: safe to call when no vote exists.
 */
export async function clearJobFeedback(
  id: string,
  auth?: Auth
): Promise<{ job_id: string; vote: VoteValue | null; reasons: string[]; updated_at: string }> {
  const response = await trackedFetch(`${BASE_URL}/jobs/${encodeURIComponent(id)}/feedback`, {
    method: 'DELETE',
    headers: authHeaders(auth),
    credentials: 'include'
  })
  return parseWrapped<{
    job_id: string
    vote: VoteValue | null
    reasons: string[]
    updated_at: string
  }>(response)
}

/**
 * POST /jobs/:id/resume — generate a tailored resume for one job. jobplatform
 * proxies title/company/description to resume-api over a service binding.
 */
export async function generateResume(
  id: string,
  auth?: Auth,
  opts?: { profile_type?: string; tailor?: boolean }
): Promise<{ resume_markdown: string; blocks_used: string[]; cached: boolean }> {
  const response = await trackedFetch(`${BASE_URL}/jobs/${encodeURIComponent(id)}/resume`, {
    method: 'POST',
    headers: authHeaders(auth, true),
    credentials: 'include',
    body: JSON.stringify(opts ?? {})
  })
  return parseWrapped<{ resume_markdown: string; blocks_used: string[]; cached: boolean }>(response)
}

/**
 * POST /jobs/:id/cover-letter — generate a cover letter for one job (same
 * binding path; uses the full resume rather than blocks).
 */
export async function generateCoverLetter(
  id: string,
  auth?: Auth,
  opts?: { tone?: 'formal' | 'conversational' }
): Promise<{ cover_letter_markdown: string; cached: boolean }> {
  const response = await trackedFetch(`${BASE_URL}/jobs/${encodeURIComponent(id)}/cover-letter`, {
    method: 'POST',
    headers: authHeaders(auth, true),
    credentials: 'include',
    body: JSON.stringify(opts ?? {})
  })
  return parseWrapped<{ cover_letter_markdown: string; cached: boolean }>(response)
}

/**
 * POST /jobs/:id/packet-link — mint a shareable packet link from an
 * already-generated résumé + cover letter. jobplatform mints a resume-api
 * variant with the pre-rendered markdown (instant) and returns the public
 * hadoku.me/resume?v={slug} URL.
 */
export async function mintPacketLink(
  id: string,
  body: { resume_markdown: string; cover_letter_markdown?: string; ttl_days?: number },
  auth?: Auth
): Promise<{ slug: string; url: string }> {
  const response = await trackedFetch(`${BASE_URL}/jobs/${encodeURIComponent(id)}/packet-link`, {
    method: 'POST',
    headers: authHeaders(auth, true),
    credentials: 'include',
    body: JSON.stringify(body)
  })
  return parseWrapped<{ slug: string; url: string }>(response)
}

export interface ScreeningAnswer {
  q: string
  a: string
}

/**
 * The non-résumé half of an application kit — generated by resume-api and
 * proxied through jobplatform. Everything a form/email needs besides the
 * tailored résumé and cover letter.
 */
export interface ApplicationExtras {
  /** Cover letter, produced in the same call as the rest of the kit. */
  cover_letter_markdown: string
  intro_email: string
  why_hook: string
  screening_answers: ScreeningAnswer[]
  salary_line: string
  linkedin_note: string
  talking_points: string[]
  /** Deterministic copy-paste block for the boring repeated form fields. */
  standard_fields: string
  cached: boolean
}

/**
 * POST /jobs/:id/application-extras — generate the application extras from an
 * already-generated tailored résumé. jobplatform proxies the résumé +
 * title/company/description to resume-api over the service binding.
 */
export async function generateApplicationExtras(
  id: string,
  body: { resume_markdown: string },
  auth?: Auth
): Promise<ApplicationExtras> {
  const response = await trackedFetch(
    `${BASE_URL}/jobs/${encodeURIComponent(id)}/application-extras`,
    {
      method: 'POST',
      headers: authHeaders(auth, true),
      credentials: 'include',
      body: JSON.stringify(body)
    }
  )
  return parseWrapped<ApplicationExtras>(response)
}

/**
 * One generated application packet: a job_states row carrying the resume-api
 * variant slug minted for it, joined with the job. The slug keys both the
 * public packet page (hadoku.me/resume?v={slug}) and its PDF.
 */
export interface PacketSummary {
  job_id: string
  title: string
  company: string
  location: string
  state: JobStateRead
  variant_slug: string
  updated_at: string
}

/**
 * GET /jobs/packets — every packet the caller has generated, newest first.
 * Friend-gated: packets are per-user, so this 403s without auth.
 */
export async function listPackets(auth?: Auth): Promise<PacketSummary[]> {
  const response = await trackedFetch(`${BASE_URL}/jobs/packets`, {
    method: 'GET',
    headers: authHeaders(auth),
    credentials: 'include'
  })
  const data = await parseWrapped<{ packets: PacketSummary[] }>(response)
  return data.packets
}

/**
 * DELETE /jobs/:id/state — clear the caller's state for one job (returns to
 * implicit 'new'). Idempotent: safe to call when no state row exists.
 */
export async function clearJobState(
  id: string,
  auth?: Auth
): Promise<{ job_id: string; deleted: boolean }> {
  const response = await trackedFetch(`${BASE_URL}/jobs/${encodeURIComponent(id)}/state`, {
    method: 'DELETE',
    headers: authHeaders(auth),
    credentials: 'include'
  })
  return parseWrapped<{ job_id: string; deleted: boolean }>(response)
}

// ============================================================================
// Approve-to-apply queue (issue #15)
// ============================================================================

export type ApplicationStatus =
  'queued' | 'filled' | 'approved' | 'submitted' | 'needs_manual' | 'failed' | 'job_closed'

export interface ApplicationSummary {
  id: string
  job_id: string
  variant_slug: string
  mode: 'review' | 'auto'
  status: ApplicationStatus
  error: string | null
  evidence: Record<string, unknown> | null
  /**
   * Digest of the fill this approval refers to, copied off `evidence` when the
   * owner approves. The runner refuses to submit unless the application it
   * re-fills matches, so a `filled` row without one cannot be approved.
   */
  approved_fingerprint: string | null
  created_at: string
  updated_at: string
  title: string
  company: string
  location: string
  /** The application form — where the hadoku Fill extension runs. */
  form_url: string
  /**
   * The stored fill, reconciled against the answers that exist now.
   *
   * `evidence` is a photograph taken when the runner filled the form and is
   * never rewritten — it is what an approval refers to. These say what changed
   * underneath it, so a day-old snapshot is not rendered as a live check.
   * Optional because an older worker does not send them.
   */
  answered_since?: { question: string; answer: string }[]
  still_unanswered?: string[]
  /** Filled with something other than the stored standing answer. */
  overridden?: { question: string; filled: string; stored: string }[]
}

/**
 * POST /jobs/:id/apply — queue one application for the PC-side form runner.
 *
 * This click IS the consent step: the runner only ever drains this queue and
 * never picks jobs itself. Requires a minted packet, because the variant_slug
 * is copied onto the row at queue time so a later re-tailor cannot silently
 * change what an in-flight application sends.
 */
export async function queueApplication(
  id: string,
  mode: 'review' | 'auto' = 'review',
  auth?: Auth
): Promise<ApplicationSummary> {
  const response = await trackedFetch(`${BASE_URL}/jobs/${encodeURIComponent(id)}/apply`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders(auth) },
    credentials: 'include',
    body: JSON.stringify({ mode })
  })
  const data = await parseWrapped<{ application: ApplicationSummary }>(response)
  return data.application
}

/** GET /applications — the caller's queue, newest first. Friend-gated. */
export async function listApplications(
  status?: ApplicationStatus,
  auth?: Auth
): Promise<ApplicationSummary[]> {
  const query = status ? `?status=${encodeURIComponent(status)}` : ''
  const response = await trackedFetch(`${BASE_URL}/applications${query}`, {
    method: 'GET',
    headers: authHeaders(auth),
    credentials: 'include'
  })
  const data = await parseWrapped<{ applications: ApplicationSummary[] }>(response)
  return data.applications
}

/**
 * POST /applications/:id/approve — release a filled application for submission.
 *
 * Review mode's whole point: the runner pauses at `filled` with a screenshot,
 * and nothing is sent until a human has looked at it and called this.
 */
export async function approveApplication(id: string, auth?: Auth): Promise<ApplicationSummary> {
  const response = await trackedFetch(
    `${BASE_URL}/applications/${encodeURIComponent(id)}/approve`,
    {
      method: 'POST',
      headers: authHeaders(auth),
      credentials: 'include'
    }
  )
  const data = await parseWrapped<{ application: ApplicationSummary }>(response)
  return data.application
}

// ============================================================================
// Standing answers, and the queue of questions still missing one
// ============================================================================

export interface StandingAnswer {
  /** Normalized question — what the runner matches on. */
  question_key: string
  /** As the board worded it. */
  question: string
  answer: string
  updated_at: string
}

export interface UnansweredQuestion {
  question_key: string
  question: string
  companies: string[]
  applications: number
  /** How many applications this actually stopped. */
  blocking: number
  /**
   * The choices the form offers; empty when it is free text. An answer must
   * match one of these verbatim to land, so these are the only answers that
   * work — not suggestions.
   */
  options: string[]
  /** Whether several of `options` may be picked; answered as "A | B". */
  multi: boolean
  /**
   * Already-answered questions that look like this one.
   *
   * Flags, never suggestions, and nothing here is applied by itself. The word
   * DIFFERENCE is the payload: two work-authorization questions that differ
   * only by "United States" vs "the country where the job is located" are
   * identical except in the one respect that decides the answer. A pre-filled
   * guess gets rubber-stamped; a stated difference gets read.
   */
  similar: SimilarAnswer[]
  /**
   * The personal fact this asks, when it is one that does not vary by employer
   * — sponsorship, work authorization, the demographics, where you live. Null
   * for anything answered on its own: another country, a legal agreement, a
   * follow-up. Questions sharing a family are shown together and confirmed at
   * once. See worker/src/questionFamily.ts.
   */
  family: string | null
  family_label: string | null
  /** Every distinct answer the owner has given in this family, newest first. */
  family_answers: string[]
  /**
   * This board's option that says what the owner last said — or the answer as
   * typed for free text. Null when no option clearly matches. A suggestion the
   * owner confirms; nothing is saved without them.
   */
  suggested: string | null
  /**
   * Set only when this question is back because the owner's saved answer did
   * not fit this board's options and blocked the application.
   */
  saved_answer: string | null
}

export interface SimilarAnswer {
  question_key: string
  question: string
  answer: string
  shared_terms: string[]
  /** Words this pending question adds that the answered one did not have. */
  only_in_pending: string[]
  /** Words only the answered one had — what that answer was scoped to. */
  only_in_answered: string[]
  /** One is negated and the other is not: copying would state the opposite. */
  polarity_differs: boolean
  /** The runner's own matcher would transfer this unaided. */
  runner_would_match: boolean
}

export async function listUnansweredQuestions(auth: Auth): Promise<UnansweredQuestion[]> {
  const response = await trackedFetch(`${BASE_URL}/unanswered-questions`, {
    method: 'GET',
    headers: authHeaders(auth),
    credentials: 'include'
  })
  const data = await parseWrapped<{ questions: UnansweredQuestion[] }>(response)
  return data.questions
}

export async function listAnswers(auth: Auth): Promise<StandingAnswer[]> {
  const response = await trackedFetch(`${BASE_URL}/application-answers`, {
    method: 'GET',
    headers: authHeaders(auth),
    credentials: 'include'
  })
  const data = await parseWrapped<{ answers: StandingAnswer[] }>(response)
  return data.answers
}

export async function saveAnswer(
  question: string,
  answer: string,
  auth: Auth
): Promise<StandingAnswer> {
  const response = await trackedFetch(`${BASE_URL}/application-answers`, {
    method: 'PUT',
    headers: { ...authHeaders(auth), 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ question, answer })
  })
  const data = await parseWrapped<{ answer: StandingAnswer }>(response)
  return data.answer
}

export async function forgetAnswer(questionKey: string, auth: Auth): Promise<StandingAnswer[]> {
  const response = await trackedFetch(
    `${BASE_URL}/application-answers/${encodeURIComponent(questionKey)}`,
    { method: 'DELETE', headers: authHeaders(auth), credentials: 'include' }
  )
  const data = await parseWrapped<{ answers: StandingAnswer[] }>(response)
  return data.answers
}

/** One code an ATS emailed, as read from the hadoku.me mail feed. */
export interface VerificationCode {
  id: string
  /** The employer the mail names, lowercased, or null. */
  company: string | null
  subject: string
  received_at: string
  /** Null when the code could not be picked out; `text` then has the mail. */
  code: string | null
  text: string | null
}

/**
 * GET /verification-codes — codes Greenhouse emailed, for the owner to type.
 *
 * Admin (the mailbox owner) only; anyone else gets 403, which callers treat as
 * "nothing to show" rather than an error.
 */
export async function listVerificationCodes(auth?: Auth): Promise<VerificationCode[]> {
  const response = await trackedFetch(`${BASE_URL}/verification-codes`, {
    method: 'GET',
    headers: authHeaders(auth),
    credentials: 'include'
  })
  const data = await parseWrapped<{ codes: VerificationCode[] }>(response)
  return data.codes
}
