# Job Platform — Agent Context

## What This Repo Is

Monorepo with two pnpm workspace packages:

- **@wolffm/jobplatform** — React micro-frontend (root `src/`)
- **@wolffm/jobplatform-worker** — Cloudflare Worker API (`worker/src/`)

## Contracts

- **UI**: exports `mount(el)`, `unmount(el)` from `src/entry.tsx` — consumed by hadoku_site at `/jobplatform/`
- **Worker**: exports `createFetchHandler()`, `createScheduledHandler()` from `worker/src/index.ts` — consumed by `hadoku_site/workers/jobplatform-api/`
- Both publish to GitHub Packages via `.github/workflows/publish.yml`, once CI passes on a push to main
- Dispatch: `packages_updated` event notifies hadoku_site to pull new versions and redeploy

## Roadmap (canonical: `ARCHITECTURE.md`)

| Version                        | Status   | Scope                                                                         |
| ------------------------------ | -------- | ----------------------------------------------------------------------------- |
| **V1 — Scrape & Display**      | Shipped  | Company subscriptions → scrape → ingest → score → browsable UI                |
| **V2 — Triage State**          | Shipped  | Per-user per-job lifecycle (`interested / dismissed / saved / applied / ...`) |
| **V3 — Tailored Applications** | Shipped  | Resume + cover letter via service binding to resume-api                       |
| **V4 — Auto Apply**            | Deferred | Automated apply (LinkedIn Easy Apply first, then Greenhouse/Lever/Ashby)      |
| **V5 — Tracking & Follow-ups** | Shipped  | Timeline per application, Kanban view, follow-up dates                        |
| **V6 — Alerts & Digest**       | Partial  | Shipped: new matches pulled by a polling reader. Deferred: email / push       |

## Worker API

Base path `/jobplatform/api` (`createJobPlatformHandler`). Gates are `requireMinTier`,
and tiers RANK (`public < friend < service < admin`) — "friend" admits service and
admin too.

| Method | Path                               | Auth   | Purpose                                                                                                                                                                                                                                      |
| ------ | ---------------------------------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | /health                            | open   | Health check                                                                                                                                                                                                                                 |
| GET    | /jobs                              | open\* | List jobs (profile_id, min_score, min_salary, sort, state, hide_dismissed, hide_queued, near/radius_miles/include_remote, q (title/company/location words, AND-ed), source, track, ownerName†)                                               |
| GET    | /jobs/:id                          | open   | Job detail + score breakdown; the caller's V5 `tracking` when they have a state; `last_seen_at` and `closed` (freshness.ts)                                                                                                                  |
| GET    | /jobs/preflight                    | open   | "Does this connect to something real?" — registered before /jobs/:id on purpose                                                                                                                                                              |
| GET    | /locations?q=                      | open   | Places the near= filter knows (geo.ts), prefix matches first, as {key, label}                                                                                                                                                                |
| PUT    | /jobs/:id/state                    | friend | Set the caller's triage state for one job                                                                                                                                                                                                    |
| DELETE | /jobs/:id/state                    | friend | Clear it, and that posting's V5 timeline                                                                                                                                                                                                     |
| GET    | /pipeline                          | friend | V5: every posting the caller has a state for, with tracking, timeline facts, `last_seen_at` and `closed` †                                                                                                                                   |
| PATCH  | /jobs/:id/tracking                 | friend | V5: notes, priority, follow-up date, contact; 409 without a state †                                                                                                                                                                          |
| GET    | /jobs/:id/events                   | friend | V5: the posting's timeline (state changes + person-logged events) †                                                                                                                                                                          |
| POST   | /jobs/:id/events                   | friend | V5: log a note / interview / contact / follow-up †                                                                                                                                                                                           |
| DELETE | /jobs/:id/events/:eventId          | friend | V5: remove a person-logged event; state rows are permanent †                                                                                                                                                                                 |
| GET    | /blocked-companies                 | friend | Employers the caller hid from their feed †                                                                                                                                                                                                   |
| PUT    | /blocked-companies                 | friend | Block one (`{company}`), matched on LOWER(TRIM()); GET /jobs drops it unless `state=` is given †                                                                                                                                             |
| DELETE | /blocked-companies?company=        | friend | Unblock it †                                                                                                                                                                                                                                 |
| GET    | /alerts/config                     | friend | V6: a profile's (`profile_id=`) alert settings and what it watches: its own companies, keywords, track, location †                                                                                                                           |
| PUT    | /alerts/config                     | friend | V6: enabled, min_score (keyword matches only, never a company match), include_remote; omitted fields keep their value †                                                                                                                      |
| GET    | /alerts/jobs                       | friend | V6: matches since the acknowledged point, oldest first, untriaged only (cursor, limit); changes nothing; loop while `has_more` †                                                                                                             |
| POST   | /alerts/ack                        | friend | V6: confirm up to `{cursor}`; forward only, safe to repeat †                                                                                                                                                                                 |
| POST   | /jobs/import                       | friend | Import a posting from its URL (scraper `/extract`) via ingest's own write, or typed by hand (`manual`, URL optional: shown only to people tracking it; no URL = `url: null` everywhere, and /apply refuses it), then the caller's pipeline † |
| GET    | /insights                          | friend | Funnel, response/interview/offer rates, weekly pace, workplace mix, skill demand vs stack †                                                                                                                                                  |
| GET    | /skills                            | friend | The caller's skills list (id, name, category, proficiency), by name †                                                                                                                                                                        |
| POST   | /skills                            | friend | Add one ({name, category?, proficiency?}); 409 when its canonical name is listed †                                                                                                                                                           |
| DELETE | /skills/:id                        | friend | Remove one of the caller's own †                                                                                                                                                                                                             |
| GET    | /jobs/:id/match                    | friend | The posting's skills (skills.ts) vs the caller's list, else their profiles' stack: matched / missing / score †                                                                                                                               |
| POST   | /jobs/:id/resume                   | friend | Tailored resume from resume-api, through the edge as this worker's service identity, built from the caller's own résumé (see Per-user résumés below)                                                                                         |
| POST   | /jobs/:id/cover-letter             | friend | Cover letter via the same binding                                                                                                                                                                                                            |
| POST   | /jobs/:id/application-extras       | friend | The non-résumé half of the apply kit (intro email, screening answers, …); `questions` (a form's own free-text labels) adds `form_answers`, one per label                                                                                     |
| POST   | /jobs/:id/packet-link              | friend | Mint the shareable packet link; its slug is stashed on `job_states.variant_slug`                                                                                                                                                             |
| GET    | /profiles                          | friend | List scoring profiles; materializes the Default profile on first call                                                                                                                                                                        |
| POST   | /profiles                          | friend | Create profile (+ view defaults: location, radius_miles, min_salary, include_undisclosed_salary, us_only — never scored)                                                                                                                     |
| PUT    | /profiles/:id                      | friend | Update profile; omitted fields keep their value; ranking rebuilt only when a scored field changed                                                                                                                                            |
| DELETE | /profiles/:id                      | friend | Delete profile                                                                                                                                                                                                                               |
| GET    | /profiles/:id/companies            | friend | The companies in this profile's slice                                                                                                                                                                                                        |
| POST   | /profiles/:id/companies            | friend | Add a confirmed `(ats, slug)` to the slice                                                                                                                                                                                                   |
| DELETE | /profiles/:id/companies/:companyId | friend | Remove one                                                                                                                                                                                                                                   |
| POST   | /companies/match                   | friend | Read-only proxy to scraper `/match` — name → best board                                                                                                                                                                                      |
| POST   | /companies/probe                   | friend | Read-only proxy to scraper `/probe` — verify explicit slugs                                                                                                                                                                                  |
| POST   | /ingest                            | friend | Scraper webhook (posts as service) — jobs inline, scored, stored in D1; known ATS test boards (testBoards.ts) are skipped                                                                                                                    |
| POST   | /ingest/backfill-slugs             | friend | One-off: parse `(ats, slug)` from `job.url` for NULL rows                                                                                                                                                                                    |
| POST   | /ingest/backfill-roles             | friend | Classify `(role_track, role_level)` for pre-0009 rows; `?reclassify=true` redoes all                                                                                                                                                         |
| POST   | /ingest/backfill-geo               | friend | Fill jobs.geo_keys (0030) for NULL rows; `reread=true&after=` re-reads all after geo.ts changes                                                                                                                                              |
| GET    | /applicant-profile                 | friend | The applicant's own facts (contact, links, education, work history), for in-browser filling                                                                                                                                                  |
| PUT    | /applicant-profile                 | friend | Replace them (work_authorization, desired_salary, notice_period, master_resume_text checked for type and length); the runner writes the owner's via ownerName                                                                                |
| GET    | /jobs/:id/fill-packet              | friend | Profile + the approved fill's answers + résumé PDF link, for the Fill extension                                                                                                                                                              |
| GET    | /verification-codes                | admin  | Recent ATS security codes from the hadoku.me mail feed; the mailbox OWNER only, never service/ownerName                                                                                                                                      |
| GET    | /directives                        | friend | The scrape directive the scraper PULLS each run (union of profiles' companies)                                                                                                                                                               |
| POST   | /ingest/backfill-salary            | friend | Populate `salary_min/max` from description prose where NULL                                                                                                                                                                                  |
| POST   | /ingest/cull                       | friend | One batch: delete expired listings (500 postings), blank descriptions unseen 14d (1,500); `culled` counts postings; mgmt-api's daily jobplatform:sweep loops it while `has_more`                                                             |
| POST   | /ingest/rebuild-rank               | friend | Rebuild the precomputed feed ranking — needed when the SCORER changes                                                                                                                                                                        |
| POST   | /ingest/reconcile-mail             | friend | Walk ATS mail into the queue; mailbox owner only (`?reset=true` = backfill) †                                                                                                                                                                |
| GET    | /ingest/reconcile-mail             | friend | Read the reconciliation; mailbox owner only (`MAILFEED_OWNER_USER_ID`) †                                                                                                                                                                     |
| PUT    | /jobs/:id/feedback                 | friend | Up/downvote a posting with an axis-aligned reason (per-user upsert)                                                                                                                                                                          |
| DELETE | /jobs/:id/feedback                 | friend | Clear that vote                                                                                                                                                                                                                              |
| GET    | /jobs/packets                      | friend | The caller's application packets (job states with a minted variant)                                                                                                                                                                          |
| POST   | /jobs/:id/apply                    | friend | Queue a posting for the form runner; the packet is minted at fill, not here †                                                                                                                                                                |
| GET    | /applications                      | friend | The caller's queue, newest first, reconciled against standing answers †                                                                                                                                                                      |
| POST   | /applications/:id/status           | friend | Record a transition — the runner's endpoint †                                                                                                                                                                                                |
| POST   | /applications/:id/approve          | friend | Approve a filled application; binds the approval to its fingerprint                                                                                                                                                                          |
| POST   | /applications/:id/owner            | friend | Hand your application to another user by display name (admin: anyone's)                                                                                                                                                                      |
| GET    | /application-answers               | friend | The caller's standing answers to form questions †                                                                                                                                                                                            |
| PUT    | /application-answers               | friend | Save or replace one answer †                                                                                                                                                                                                                 |
| DELETE | /application-answers/:key          | friend | Forget one answer †                                                                                                                                                                                                                          |
| GET    | /unanswered-questions              | friend | Questions the runner could not answer, most costly first †                                                                                                                                                                                   |
| POST   | /telemetry                         | open   | The UI's event relay (`src/telemetry.ts`): ≤25 events a batch, forwarded one row each to `service_events` as `source=browser`; identity from the edge, never the body                                                                        |
| POST   | /\_account/erase                   | member | Account-erase hook, edge-router only (it 404s `_account` paths from outside); deletes the X-User-Id's own rows                                                                                                                               |

\*`GET /jobs` is open, but `state=` requires friend. `hide_dismissed=` is a no-op
when unauthed rather than an error, so the UI can default it on without a
pre-flight auth check.

†Accepts `ownerName=<display name>` to act **for** a person, and only from admin
or a service caller whose registry userId is in `ON_BEHALF_CALLER_USER_IDS`
(hadoku_site's wrangler `[vars]`: the scraper's apply runner). Any other caller,
another service key included, gets 403. This is how the PC-side runner, which
authenticates as a service, reaches the owner's rows. The name is resolved
against the key registry, never trusted, and never stored. A route that silently
ignores it is a bug and the dangerous kind — it answers for the SERVICE identity,
which owns nothing, so every per-user filter evaluates against nobody and nothing
errors. `GET /jobs` was that bug until 2026-10-01: a service-key read of an
owner's feed listed 23 of their own applications as fresh postings.

## Per-user résumés

resume-api keeps résumé content per user. Every tailoring call
(`/jobs/:id/{resume,cover-letter,application-extras,packet-link}`) names the
person it is for as `on_behalf_of_user_id`: the caller, or the owner the runner
names with `ownerName`. resume-api honours that field only from this worker's
service identity, which must be listed in its `ON_BEHALF_CALLER_USER_IDS`.

A person resume-api has no content for answers 409 (`NO_RESUME_BLOCKS` /
`NO_CONTACT_PROFILE`). The route then seeds them once from their applicant
profile (`worker/src/resumeSeed.ts`: `master_resume_text`, else the structured
fields) and retries; with nothing to seed from, the UI gets a 409 with
`code` and a message pointing at the Profile page's Résumé box. A profile
save that changes the résumé (the pasted text, or the work history it is
composed from) or the contact details re-imports it behind the response
(`worker/src/clients/resume.ts` `resumeNeedsReseed`, `reseedResume`). A 404
from resume-api (per-user résumés not deployed yet) is logged, not reported.

## Key Decisions

- Ingest auth uses standard hadoku auth (`requireMinTier('friend')` via `X-User-Key`), not a custom secret
- Salary does not score at all. It's a **view filter + sort** on the feed
  (`min_salary=` / `sort=salary`), never a profile criterion — `salary_min` is
  NULL on most postings, so the old 0.05 factor returned a neutral 0.5 for
  nearly everything. Jobs with no listed salary survive the filter; hiding them
  would empty the feed rather than narrow it.
- **Role = two orthogonal axes, not one list** (migration 0009). `track`
  (`ic | manager | either`) answers "direct reports?" and is a HARD SQL filter
  on `jobs.role_track`; `levels` are rungs on that track's ladder and score by
  distance (exact 1.0 / one rung off 0.7 / else 0.2 / unclassified 0.5). They
  replaced `role_types`, a flat OR-list that mixed the two so that `senior` and
  `manager` were alternatives to each other. `min_salary` and the never-read
  `experience_levels` were dropped in the same migration.
- **No ATS publishes track or level** — not Greenhouse, Ashby, or Lever. Both
  are inferred at ingest by `worker/src/roleClassify.ts` from the title (its
  _head_, before the first comma — "Software Engineer, Ads Manager" is an IC)
  falling back to a description probe for the ambiguous `lead` family only.
  Regression cases: `worker/tests/roleClassify.test.ts`, `pnpm test` in
  `worker/` (node:test, no framework dependency).
- Scraper writes raw jobs to KV (`jobplatform:raw:{source}_{job_id}`) for archival/prune, but POSTs **full jobs inline** in the webhook body (not ID-only). Worker scores the inline payload against all profiles and stores matches in D1.
- **The feed's shortlist is precomputed; its visible score is not** (migration
  0020). `sort=score` orders by `scoreJobLightAxes().bound`, which lived only in
  JS — so SQL could not `ORDER BY` it and the worker read the WHOLE corpus
  (31,748 rows, 14.77MB) to return 25. `job_profile_rank` stores that bound so
  the feed orders and caps in SQL: 386ms/31,748 rows -> 18ms/3,479 rows. The
  description-dependent half of the score is still computed live per request
  over the shortlist, so what the feed DISPLAYS still reflects the profile now.
  Two O(1) markers in `job_profile_rank_state` (a criteria hash, and the highest
  `jobs.rowid` covered) decide whether the stored ranking is trustworthy; when
  it is not, the feed ranks live exactly as before. Absent or stale rank data
  therefore costs latency, never correctness. The ranking is **self-installing
  and lazy**: the first feed request that finds none is served live and builds
  one behind itself, and a profile edit rebuilds behind the response. Building
  on USE rather than on existence is deliberate — `ensureDefaultProfile`
  materialises a Default for every identity that so much as calls
  `GET /profiles`, so ranking on creation would spend ~32k rows on every service
  key and one-off probe. `POST /ingest/rebuild-rank` remains as the operator's
  override, for when the SCORER changes (the criteria hash covers the profile,
  not the code).
- **Companies are a scrape DIRECTIVE, never a feed filter** (changed
  2026-09-10). Subscribing to `(ats, slug)` is what puts a board's jobs in the
  corpus at all; from there every job competes on the profile's criteria alone.
  It was an `INNER JOIN profile_companies` until then, which made a
  subscription a hard scope: three companies subscribed meant three companies
  visible and 33,000 of 34,135 jobs discarded before scoring, while the owner
  reasonably read it as "my companies PLUS things that match me". Ranked on
  merit their own three landed around positions 79, 197 and 744 corpus-wide,
  and they chose that over any thumb on the scale. The CROSS JOIN pinning that
  used to be required here went with the filter — `job_profile_rank` covered
  every job while a subscription covered ~3% of them, so SQLite led with the
  rank index and walked 61,673 rows before `LIMIT 800` filled. With no company
  join there is no join order left to get wrong.
- **Location is the places a posting NAMES, not a parse** (migration 0030).
  `location` is free text in every shape there is ("San Francisco, CA | New
  York City, NY", "US-CA-Menlo Park", "Sao Paulo, Sao Paulo, Brasil"), so
  `worker/src/geo.ts` finds every known place in it and ingest stores their
  keys pipe-delimited in `jobs.geo_keys`. The feed's `near=` filter is then one
  LIKE per place within the radius. A posting naming no known place (about a
  third of a 2026-11-06 sample: mostly "Remote", countries and states) passes
  only as remote. The place table is JobPulse's US city list plus the
  corpus's international metros; after adding places, re-read with
  `POST /ingest/backfill-geo?reread=true`.
- **Nothing walks the `jobs` table; `idx_jobs_light` is what it reads instead**
  (migration 0035, issue #79). `jobs` is ~495 MB for ~49k rows. A walk of it
  is 150 ms warm and 4.5-8.7 s cold, and D1 allows a database about ten
  seconds of query time per ten-second window, so one cold walk got the NEXT
  statement refused with `D1 DB is overloaded`: the unscored feed's `COUNT(*)`,
  a never-ranked profile's live candidate pass, the cull's second round. The
  index carries every column the feed, the cull and the rank build filter,
  sort or score on, so a new such column goes INTO it, or the statement walks
  the table again. `worker/tests/routes/coldScans.test.ts` records the SQL the
  worker really prepares and fails on a plan that does. `last_seen_at` is in
  the index, which costs one written index row per liveness bump: the cost
  0025 dropped an index to avoid, taken back on purpose now that the scans it
  saves are most of the corpus. A low-cardinality index on `jobs` is a trap,
  not a help: `idx_jobs_role_track` made `role_track = ?` a row-by-row walk
  and was dropped with it. Still a walk: `GET /jobs/preflight?keyword=`, which
  reads descriptions and cannot be indexed this way.
- **Company saturation is a LIVE multiplier, never a stored one.** A company
  the caller already has applications out to is discounted on the feed —
  ×0.85 from one application, ×0.6 from five, ×0.3 from twenty
  (`COMPANY_SATURATION` in `feed.ts`). It sits beside `applyVote`,
  `staleFactor` and `postedAgeFactor` rather than in `job_profile_rank`,
  because that bound is per-PROFILE and trusted while its criteria hash holds,
  whereas this is per-USER and moves on every queue — storing it would either
  go stale silently or invalidate the whole ranking on every click. Only
  applications that are actually out count (`queued`/`filled`/`approved`/
  `submitted`/`needs_manual`); a `failed` or `job_closed` row usually reflects
  our own runner, not the employer, and must not suppress their board.
- **Companies are a scrape DIRECTIVE the scraper pulls, not targets we push**
  (migration 0007). The flow is: add `(ats, slug)` to a profile → the scraper
  reads `GET /directives` (the union of every profile's companies + keywords)
  on its next run and registers them itself → webhook fires → jobs land. The old
  push model (`POST /companies` → scraper `/targets`) is retired; its client
  helpers were deleted 2026-08-13. Per-profile `profile_companies` replaced the
  user-global `user_companies`, dropped in 0026.
- `(ats, slug)` is derived at ingest time from `job.url` via `worker/src/slugParse.ts` and stored on the `jobs` table (migration 0003). It scopes a profile's feed to its companies' jobs.
- V1 user identity is `sha256(credential).slice(0, 16)` — opaque, stable, raw credentials never enter D1.
- V2 triage state lives in the `job_states (job_id, user_id, state, notes, updated_at)` table with `UNIQUE(job_id, user_id)` (migration 0005). See ARCHITECTURE.md §"Worker API V2" and §"Data Model — Job States".
- **An alert's cursor is `jobs.rowid`, not `scraped_at`** (migration 0036). Rowids
  follow commit order; `scraped_at` is stamped when a batch starts, so a slow batch
  can land behind a cursor. Reads never move it, only `POST /alerts/ack` does. An
  alert watches the profile's own fields, and a watched company skips `min_score`.
- V3 resume-bot integration (shipped 2026-07-14) uses a Cloudflare **service binding** from `hadoku_site/workers/jobplatform-api/` to `resume-api`. Both `/tailored-resume` and `/cover-letter` are live; blocks are seeded. The binding call stamps `X-Edge-Auth` + `X-Hadoku-Tier: service` to satisfy resume-bot's in-worker gate (added 2026-07-13 — the old "zero-trust binding, no key" assumption is dead).
- Scheduling is owned upstream: hadoku_site's `mgmt-api` cron dispatches `/api/v1/jobboards/search` on the daily 2am UTC cadence. `createScheduledHandler` in this worker stays a stub.
- Canonical roadmap (V1–V6), full data model, scoring algorithm, and open questions all live in `ARCHITECTURE.md`. Treat it as the north star for any planning work.

## Colors

All colors come from `@wolffm/themes` (consumed here as raw CSS `var(--color-*)` in `src/styles/index.css`).
Read `node_modules/@wolffm/themes/THEME_USAGE_GUIDE.md` before writing styles.

- **A token names a semantic role, not a hue.** Light/dark is automatic — never branch on theme mode or `[data-theme]`.
- `<f>` ∈ `primary | success | warning | danger | neutral`. Every family has exactly six tokens: `--color-<f>`, `-dark`, `-bg`, `-hover`, `--color-on-<f>`, `--color-on-<f>-bg`. If a name isn't in that shape, it doesn't exist.
- **Filled surface** → `background: var(--color-<f>)` + `color: var(--color-on-<f>)`. **Tint badge/banner** → `background: var(--color-<f>-bg)` + `color: var(--color-on-<f>-bg)` (NOT `var(--color-<f>)` as text — it fails AA in most themes). **Body text** → `var(--color-text)`. **Card** → `var(--color-bg-card)`. **Border** → `var(--color-border)`.
- **Never** `var(--color-x, #hex)` fallbacks (they hide broken tokens) or hex/`white` literals on a filled background.
- `--color-text-tertiary` / `--color-text-muted` are decorative-only (fail AA on most backgrounds); any text a user must read takes `--color-text` or `--color-text-secondary`.
- Verify with `pnpm run lint:css` (runs stylelint + `check-usage` from the package). A reference to a token the theme doesn't define renders as nothing — the gate is the only thing that catches it.

## Fill extension (`extension/`)

A Chrome MV3 extension that fills Greenhouse/Ashby/Lever forms in the owner's own
browser from `GET /jobs/:id/fill-packet`; the owner submits and types any
verification code. It exists because every board refuses the runner at submit
(Greenhouse's emailed code, Ashby's spam flag). Shares `src/components/matchOption.ts`
with the dashboard. Build `pnpm build:extension`, test `pnpm test:extension`,
install per `extension/README.md` — the Applications view offers it as a zip, carried in the
dashboard bundle (`src/fillExtension/`), so `pnpm build` builds the extension first. It never submits and never types a code.

## Does NOT

- Bundle react, react-dom, @wolffm/themes (externalized — see `vite.config.ts`)
- Run its own Cloudflare Worker directly (host is in `hadoku_site/workers/jobplatform-api/`)
- Handle scraping (that's hadoku-scrape)
- Generate resumes itself (that's resume-bot; jobplatform calls it through the edge as its own service identity)

## External Dependencies

| Dependency                 | What                                          | Path / Location     |
| -------------------------- | --------------------------------------------- | ------------------- |
| hadoku_site                | Parent site — hosts worker + mounts UI        | `../hadoku_site/`   |
| hadoku-scrape              | Python scraper — writes job data to shared KV | `../hadoku-scrape/` |
| @wolffm/worker-utils       | Auth middleware, response helpers             | npm package         |
| @wolffm/themes             | CSS variables for theming                     | npm package         |
| @wolffm/task-ui-components | UI components and logger                      | npm package         |

## CI/CD

- Push to main -> CI passes -> `publish.yml` builds both packages -> publishes -> dispatches to hadoku_site
- Versions are CI's, never a commit's: `publish.yml` sets each package to the registry's newest + 1 patch (`hadoku-actions/next-version`), never committed back. Do not edit a version number
- Required secret: `HADOKU_SITE_TOKEN` (GitHub Packages auth + dispatch)

## Auth & secrets (hadoku ecosystem)

- **Browser fetches** must hit `hadoku.me/{prefix}/*` via edge-router — NEVER `*.hadoku.me` direct subdomains. The `hadoku_session` cookie (`Domain=.hadoku.me`, 30d sliding) is set on `/auth` and resolved server-side by edge-router into `X-User-Key` for the backend.
- **Secrets**: vault-broker model, NO `.env` files. Local dev fetches via `.devvault.json` + `pnpm exec dev-vault -- <cmd>` (`@wolffm/dev-vault` is a dev dependency; `pnpm test:e2e` already uses it). `pnpm dev` reads no secret and does not go through it, so a contributor needs no grant to run the dev server. If `pnpm test:e2e` fails on auth, run `pnpm exec dev-vault --check` for diagnostics. **Tutorial: `../hadoku_site/docs/child-apps/USING_VAULT.md`**. Operational reference: `../hadoku_site/docs/operations/SECRETS.md`.
- **Auth model**: 1:1 named user-keys. `/auth` accepts key + name; whoami returns the name. Admin endpoints `GET/POST/DELETE /session/admin/keys` manage the registry. See `../hadoku_site/docs/planning/next-work.md`.

## Vault — how this repo gets its dev secrets

This repo's vault key lives in `.devvault.local.json` at the repo root (gitignored,
mode 0600); `dev-vault.mjs` reads it automatically. The key is **service tier and
scoped to this repo** — it can read the values declared in `.devvault.json` and
nothing else. Reads of another repo's secrets, and every write/admin operation,
return 403 by design; those are operator-only and there is no self-service path to
them.

There are no shared service keys any more (all released 2026-11-03). Each person
holds their own 7-day credential: the operator issues a service grant for
`jobplatform-service-key` (friend tier or above), and `npx @hadoku/dev-vault login`
writes it here after a passkey + authenticator approval at hadoku.me. Expired → log in
again. Step by step, for someone outside the fleet: https://hadoku.me/docs/contributing/#jobplatform
(one page for every hadoku repo).

Adding a new `process.env.X`: declare the mapping in `.devvault.json` (commit-safe,
names only — no values), then ask the operator to grant it. Diagnose with
`pnpm exec dev-vault --check`.

Full broker API, ACL commands, and key rotation live in the hadoku_site operational
docs (`docs/child-apps/USING_VAULT.md`, `docs/operations/SECRETS.md`) — deliberately
not mirrored here, since this repo is public.

## Telemetry: where your app's data lives

What a visitor did is in monitoring-api's D1, readable with this repo's own
service key. Query it. Don't use Cloudflare Workers Logs (a normal
`wrangler login` can't read them), and don't ask the operator what a visitor
saw. If the log can't answer, add telemetry.

```sh
K=$(node -p "require('./.devvault.local.json').key")
curl -s -A "Mozilla/5.0 hadoku-agent" -H "X-User-Key: $K" -H "X-Hadoku-Install: $(cat ~/.config/hadoku/install-id 2>/dev/null)" \
  "https://hadoku.me/health/api/logs/query?path=/jobplatform&since=2026-10-27T00:00:00Z&limit=200"
```

- Events your code posts go to `service_events`: `POST /health/api/telemetry`
  with `context.service: "jobplatform"`, read back with
  `GET /health/api/service-events?service=jobplatform`. Not `console.log`.
  Browser events: POST to your own `/jobplatform/api/*` route and relay from
  the backend, which holds the key.
- Only finished requests that reach the edge are logged. A UI app's page
  is served by GitHub Pages, so only its `/jobplatform/api/*` calls show up; a
  tunnel app's whole prefix does.
- **What is in `service_events` for this app** (`service=jobplatform`):
  - From the browser (`source=browser`, `context.app` = `jobplatform` or
    `jobpulse`, `context.session` = one page load): `ui.click` (every
    control, by one delegated listener in `src/telemetry.ts`; name an unclear
    one with `data-telemetry="..."`), `ui.change` (selects), `ui.submit`,
    `api.error` (a failed call, including one that never reached the edge),
    `ui.error` (a render crash, from `CrashBoundary`), `app.mounted` /
    `app.unmounted`. Typed text is never recorded.
  - From the worker (`source=worker`): `ingest.batch` (only a batch that
    added, dropped, re-URLed or restored a posting; an all-known batch is
    just its request row), `ingest.cull`,
    `rank.rebuild`, `job.import`, `job.state`, `job.state_cleared`,
    `application.queued` / `queue_refused` / `status` / `status_unknown` /
    `approved` / `approve_refused` / `handed_off`, `tailoring.generated` /
    `tailoring.failed`, `companies.match` / `companies.probe` (warn when
    the scraper could not ask a provider) and their `_failed`, `mail.reconciled` / `mail.reconcile_failed`,
    `account.erased`, `background_failed`, `unhandled_error`, and `api.change`
    for every other POST/PUT/PATCH/DELETE (`worker/src/opEvents.ts`: route,
    status, user, body field names, and values only for short structural
    fields). A new mutating route is covered by `api.change` with no wiring;
    give it its own event when its outcome needs more than that.
  - Query one visit: `&source=browser`, then filter `context.session`.
- `user_id c8c59a87-f8af-4da7-9c99-d9e536b3fca8` is the daily automated tour
  (~09:2x UTC), not a visitor.

Params, write format, caveats: `../hadoku_site/docs/child-apps/TELEMETRY.md`.
