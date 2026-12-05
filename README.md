# Clinic Sync — Clinicea → Wafeq integration

Multi-tenant middleware that books each clinic's Clinicea bills, payments, refunds, cancellations, exchanges and deletions into that clinic's Wafeq organisation. Data moves **one way**: Clinicea is only read, and nothing is ever written back to it.

```
Clinicea ──webhook──▶ NestJS receiver ─▶ MySQL (event stored) ─▶ Redis/BullMQ ─▶ worker
   ▲                                                                              │
   └──────────── read latest bill/payment by ID (read-only API key) ◀─────────────┤
                                                                                  ▼
                                                     Wafeq API (contacts, invoices, credit notes, payments)
                                                                                  │
                  React dashboard ◀── REST API ◀── sync history, reconciliation ◀─┘ (read-back only)
```

Design, API research and decisions: see the analysis document (*Clinicea → Wafeq Integration: Technical Analysis & Architecture*).

## What's in the box

| Part | Tech | Where |
| --- | --- | --- |
| API, webhook receiver, workers, schedulers | NestJS 11, TypeScript | `apps/api/src` |
| Database | MySQL 8 (or MariaDB), Prisma 7 with the MariaDB/MySQL driver adapter | `apps/api/prisma` |
| Queue | Redis + BullMQ 5 | `apps/api/src/sync` |
| Dashboard | React 19, Vite, TypeScript | `apps/web/src` |
| Deployment | Docker, docker-compose, nginx | `docker-compose.yml`, `apps/*/Dockerfile` |

## Run locally

Needs Node 22, MySQL 8 or MariaDB, and Redis running locally.

```bash
npm install
cp apps/api/.env.example apps/api/.env          # fill ENCRYPTION_KEY, JWT_SECRET, SEED_ADMIN_PASSWORD
cd apps/api
npx prisma generate
npx prisma migrate deploy
npm run seed                                    # creates the first Super Admin
npm run dev       # terminal 1: API + workers on :3000
npm run dev -w apps/web   # terminal 2 (from repo root): dashboard on http://localhost:5173
```

## Production

```bash
cp apps/api/.env.example .env     # real secrets; add MYSQL_PASSWORD and MYSQL_ROOT_PASSWORD
docker compose up -d --build      # mysql, redis, api, worker, web (nginx on :8080)
docker compose exec api npm run seed:prod
```

- Put TLS in front of `web` (HTTPS is required: tokens and webhooks carry secrets). Set `PUBLIC_BASE_URL` to the public HTTPS address.
- The API runs without workers. The `worker` service runs the BullMQ workers and the schedulers. Scale `worker` for throughput. Per-tenant rate budgets live in Redis, so they hold across workers.
- `ENCRYPTION_KEY` encrypts every tenant's API keys (AES-256-GCM). Keep it in a secret manager. Losing it means re-entering all keys; leaking it exposes them.
- `/health` (DB + Redis) and `/metrics` (Prometheus text: queue depth, jobs by status) are for monitoring. Alert on `cw_sync_jobs{status="DEAD"} > 0` and `{status="FAILED"}` growth.
- Back up MySQL daily. Redis holds only queue wake-ups and rate counters: MySQL is the source of truth, and a sweeper re-queues anything Redis loses.

## Connecting a clinic (credential guide)

1. **Clinicea API key.** Requires the Enterprise plan or the API add-on. In Clinicea go to Tools › Organization › (select organisation) › Preferences › Integrations › Clinicea API › Add New. Name it "Wafeq sync" and choose an **API Role with read-only financial permissions** (bills, payments, patients, address book/insurance, tax, organisation). Don't use Full Access. Paste the key in the dashboard on Clinic › Connections, which tests it immediately.
2. **Clinicea webhooks.** Click *Generate webhook URL* on the same tab. In Clinicea open Integrations › Webhooks › + Add New and add one entry per line shown (Billing add/edit/cancel/delete, Payment add/edit/cancel/delete), each with its URL. The URL contains a secret token, shown once, stored only as a hash, and rotatable.
3. **Wafeq API key.** In Wafeq go to Settings › Developer settings › API keys › Create new key, then press **Enable API**. This needs the Starter plan or above; it also works during a trial. Paste the key, and the dashboard confirms the organisation. If a key can reach several organisations (accounting partner keys), pick the right one.
4. **Wafeq prerequisites.** Set the organisation's **VAT TRN**: without it Wafeq refuses the 5% sales rate (`vat_trn_required`). Create **one cost centre per clinic**.
5. **Mappings.** Clinic › Mappings lists live values from both systems: clinic → cost centre (and an optional branch), Clinicea tax → Wafeq sales tax rate, item type/category → revenue account (a default is required), payment mode → paid-through account.
6. **Sync settings.** Set the start date and switch sync on. The switch stays locked until the readiness checklist is complete.

To test a connection again, use *Test connection*. To rotate a key, paste a new one; the old one is overwritten and never shown.

## How sync behaves

| Clinicea | Wafeq |
| --- | --- |
| New bill | Contact ensured (`cl-pat-<id>` / `cl-corp-<id>`), invoice created as draft, totals compared with Clinicea to the fil, then finalized (or left as a draft if the clinic prefers) |
| Payment (partial, full, several, one across many bills) | Payment with `invoice_payments[]`; waits for any invoice not synced yet |
| Return / refund bill | Credit note with the returned items, applied to the original invoice; a refund payment pays it out (`credit_note_payments`) |
| Cancelled bill | Full credit note applied to the invoice (a draft invoice is simply deleted) |
| Exchanged bill | Credit note for the original, applied first to the original's open balance and then to the new bill's invoice: money is counted once |
| Deleted bill | Draft invoice deleted; finalized invoice reversed with a credit note, **never** deleted |
| Cancelled / deleted payment | Wafeq payment deleted |
| Bill edited after finalizing | Held for review (default) or credit note + re-issued invoice `<InvoiceNo>-R1` (setting) |
| Quotation, proforma, authorisation, Closing | Not synced |

**Duplicates can't happen.** Events are de-duplicated on arrival, there is one live job per record, every create first looks up Wafeq by `external_id`, and every write carries a deterministic `X-Wafeq-Idempotency-Key`.

**Failures are never dropped.** The error class decides what happens next:

| Class | What happens |
| --- | --- |
| Transient | Retried with backoff (30 s → 6 h, 6 tries), then **Dead letter** |
| Rate limits | Wait for `Retry-After`, or for the Clinicea budget to refill |
| Auth | The connection is flagged and the jobs wait until it's fixed |
| Configuration / validation / business | **Failed**, with the exact reason; fix it and click Retry |

A tenant's repeated failures pause only that tenant.

**Fallback polling** runs hourly per clinic (configurable) and picks up anything a webhook missed. The **Wafeq read-back** runs every 2 hours and flags invoices changed or deleted by hand in Wafeq; it never writes anywhere. **Reconciliation** runs nightly per clinic for the previous day. It compares net sales, payments and VAT between Clinicea and Wafeq, and against the Closing figures if typed in.

**Inventory value** (optional, Settings › Inventory value; needs supplier bills on). Stock received from suppliers is booked to the chosen inventory account, and stock returned to suppliers comes off it. The stock-movement feed is polled with everything else. Every hour, each clinic day that has closed (and is on or after the sync start date) becomes one Wafeq manual journal at buying price:

| Clinicea movement | Wafeq journal |
| --- | --- |
| Stock used in treatments or sold on a bill | Dr cost of goods sold, Cr inventory |
| Returned by a patient | Cr cost of goods sold, Dr inventory |
| Expired, disposed, lost; stock-count shortfall | Dr stock adjustment (or cost of goods sold), Cr inventory |
| Stock-count surplus, stock added by hand | Dr inventory, Cr stock adjustment |
| Received from / returned to a supplier, transfers between clinics | Nothing (the supplier bill or debit note already moved the value) |

So the inventory account always holds the closing stock value. A movement that changes after its day was posted (edited, deleted, re-dated) produces a correcting journal for the difference only (`cl-inv-<day>-<n>`). Movements with no buying price, or of a type that isn't recognised, are kept, left out of the journal and listed on the Settings tab for review. Stock held before the sync start date is not posted: enter the opening stock value once by hand in Wafeq.

## Roles

| Role | Can |
| --- | --- |
| Super Admin | Everything, all clinics; create clinics and users |
| Tenant Admin | Configure their own clinic: credentials, mappings, settings, users; see its audit log |
| Support | View and monitor their clinics, retry jobs, run polls and reconciliation; no configuration |

A user can't see another clinic's data at all (it answers 404), and API keys never reach the browser or the logs.

## Tests

```bash
cd apps/api
npm test            # unit: money/VAT rounding, classification, mapping rules, security helpers
```

**Never point the tests at live accounts.**

## Troubleshooting in production

See **[docs/RUNBOOK.md](docs/RUNBOOK.md)** for incident playbooks, the error-code table and suggested alerts. In short:

- **Trace a record** (Monitor screen, or `GET /api/trace?tenantId=…&q=…`): give it an invoice number, receipt number, Clinicea ID or Wafeq ID. It returns one timeline of the webhooks received, each job attempt with its error, and the Wafeq documents created.
- **Structured logs**: one JSON object per line (`LOG_FORMAT=json`). Every line written for a job or request carries `requestId`, `tenantId`, `jobId` and `cliniceaId`. Failed jobs and unexpected errors are logged at error level, with the stack for bugs. Each Clinicea and Wafeq call is logged with its status and duration (failures at warn level; every call at `LOG_LEVEL=debug`). Secrets and the webhook token are redacted; patient data in bodies is not logged.
- **Request IDs**: every response has an `X-Request-Id` header. A server error shows the user that ID instead of internals, and the matching log line holds the stack.
- **Metrics** (`/metrics` with the bearer token): jobs needing attention per clinic, age of the oldest due job, time since the last poll, webhooks in the last hour, connection errors, and paused clinics.

## Security & reliability hardening (review of 2 Dec 2026)

| Area | Issue found | Fix |
|---|---|---|
| Reliability | Two bills for the same new patient processed at once could create two Wafeq contacts; two credits applied to one invoice at once could overwrite each other | Redis lock (`RedisService.withLock`) around contact creation and invoice credit; test: 5 simultaneous bills → 1 contact |
| Scalability | The every-minute sweeper re-queued stale jobs with random IDs, so a backlog grew the queue each minute | Queue IDs derived from job row + run time; duplicates ignored by BullMQ |
| Reliability | A failed queue add (Redis down) made the webhook return an error | Job row is saved first; queue add failure is logged and the sweeper re-queues later |
| Reliability | A long catch-up poll that hit the Clinicea budget restarted from page 1 forever | Polling saves its page after each page and resumes; bookmark only moves when a window is fully read |
| Scalability | Nightly reconciliation loaded every link the tenant ever had | Loads only that day's records |
| Privacy | Webhook payloads (patient names, phones) kept forever | Daily retention job: payloads erased after `DATA_RETENTION_DAYS` (90), finished job history after `JOB_RETENTION_DAYS` (180); failures, links and audit kept |
| Security | Rate limits were per process; webhook endpoint unlimited | Throttle counters in Redis (shared by all instances); webhook capped at 600/min per IP |
| Security | Password guessing spread across IPs wasn't stopped | Per-account lock after `LOGIN_MAX_FAILURES` (5) failures for 15 min, same response for unknown e-mails |
| Security | `/metrics` was public; `/health` returned error internals | `/metrics` needs `Authorization: Bearer $METRICS_TOKEN` (404 otherwise); `/health` returns only `{ok}` |
| Security | Wafeq pagination `next` links were followed blindly with the API key attached | Links to any other host are refused |
| Security | No way to rotate the encryption key | `ENCRYPTION_KEY_PREVIOUS` + `npm run rotate-keys -w apps/api` |
| Security | Webhook token visible in nginx access logs | Access log masks the token as `***` |

Known limits: BullMQ has no per-tenant fairness without BullMQ Pro groups (one tenant's backlog can delay others; per-tenant rate limits and the circuit breaker keep it bounded). Tenant scoping is explicit in each query, not automatic; the cross-tenant tests guard it. The webhook throttle is per IP, so if Clinicea sends every clinic's webhooks from one IP, raise it for large installations.

## Checked in the Wafeq sandbox (2 Dec 2026)

Done by hand in the Wafeq trial organisation, on test records only:

| Check | Result |
| --- | --- |
| VAT TRN set (test number, flagged "Not on the FTA register") | Organisation becomes VAT-registered and the **5% VAT on Sales** rate becomes selectable |
| Tax-inclusive invoice, 315.00 at 5% | 300.00 taxable + 15.00 VAT, the same split the middleware computes |
| Credit note, 105.00 at 5% | 100.00 + 5.00 VAT |
| Credit note applied to a **finalized** invoice (amount + date) | Accepted; invoice balance 315.00 → 210.00 |
| Place of supply | Required on UAE VAT invoices. Sent from a per-clinic setting (`PlaceOfSupplyEnum`, e.g. `DUBAI`) when the clinic group's country is `AE`; omitted for other countries |
| Contact type | Wafeq separates individuals and businesses. Patients are now sent as `party_type: individual` and corporates/insurers as `business`, both with country `AE` |

## Still to verify with real data before go-live

These parts were built from the published API schemas. Each sits in one place so it's quick to adjust:

1. **`BillType` / `BillStatus` values** for returns, cancellations and exchanges. `src/sync/classify.ts` matches on keywords; confirm them on real Clinicea bills.
2. **Webhook payloads and headers** for billing and payment events. `src/webhooks/webhooks.service.ts` accepts either the `?event=` hint or the payload shape.
3. **The API call that applies a credit note** (`PATCH /invoices/{id}/` with `credit_notes[]`). The behaviour is confirmed in the Wafeq app; the exact API call still needs one run with a real API key.
4. **Where Clinicea keeps a corporate's TRN** (`getAddressBookByID`).
5. **Insurance / co-pay split bills** are currently invoiced to the bill-to party and flagged `INSURANCE_SPLIT`.
6. **Inventory movement types and journal sign.** Clinicea doesn't document `StockDirection` / `TransactionType` values; `src/sync/inventory.ts` matches on keywords, and anything else is held as "not recognised" for review. Check the Settings › Inventory value list after the first poll. Wafeq doesn't document whether a positive manual-journal amount is a debit; `JOURNAL_DEBIT_SIGN` assumes it is. Post one day in the sandbox and confirm cost of goods sold went **up** and inventory **down**.
7. **Clinicea API quota**: about 3,000 calls a month per practitioner licence. Budget about 2 calls per bill, plus polling.

### First live run (needs a machine that can reach both APIs, with a public HTTPS URL)

1. Wafeq › Settings › API keys › **Create key** (and Enable API if asked). Paste it into Clinic › Connections.
2. Clinicea › Integrations › Clinicea API › Add New (read-only financial role). Paste it into Clinic › Connections.
3. Generate the webhook URLs and add them in Clinicea › Integrations › Webhooks.
4. Map the clinic to the **Clinicea Test Clinic** cost centre (already created in the sandbox), choose its emirate, map taxes, income account and payment modes, set the start date to today, and switch sync on.
5. In Clinicea, create one bill, take a partial payment, then return one item. Check the sync monitor, then run reconciliation for today.
