# OrderFlow — Study Planner

One project, 5 phases, 24 working days. Tick boxes as you go.
Days assume a full-time developer studying on the side; at ~2 hours/day expect roughly double.

## Rules for every phase

1. Read the "Must understand" list first and explain each item in your own words **before** coding.
2. Type the code yourself. If AI wrote a piece, have it explained, then rewrite it.
3. Break it on purpose (kill the worker, flush the cache, stop the DB) and watch what happens.
4. Answer the self-test questions out loud, without looking. Stuck → go back to the concept.
5. Every decision goes in the README the same day — that is what the interview asks about.

## What you are building

A small order system: client creates an order → API saves it and answers fast → a background worker does the slow part (invoice, stock, notification).

**Stack:** NestJS + TypeScript, PostgreSQL (TypeORM + migrations), Redis, RabbitMQ, Docker Compose, Jest + supertest, GitHub Actions, LocalStack (S3, SQS, IAM).

**Endpoints**

| Method | Path | Notes |
|---|---|---|
| GET | `/health` | checks DB (later Redis, broker) |
| POST | `/auth/register`, `/auth/login` | JWT; login gets rate-limited in Phase 3 |
| GET | `/products`, `/products/:id` | cached in Phase 3 |
| POST / PATCH | `/products`, `/products/:id` | invalidates cache in Phase 3 |
| POST | `/orders` | `Idempotency-Key` header; returns `PENDING` immediately |
| GET | `/orders/:id` | status polling |
| POST | `/orders/:id/pay` | fake payment gateway; `Idempotency-Key` header |
| GET | `/orders/:id/invoice` | Phase 5, served from S3 |

**Tables:** `users`, `products` (price in integer cents, `stock`), `orders` (`status`, `total_cents`, unique `idempotency_key`), `order_items`, `payments`, `processed_messages` (Phase 4).

**Order status:** `PENDING → PAID → COMPLETED`, or `FAILED`.

**Repo layout:** `src/` (api: `auth`, `products`, `orders`, `payments`, `health`), `src/worker/` (second entrypoint, same image), `test/`, `Dockerfile`, `docker-compose.yml`, `.env.example`, `scripts/` (AWS CLI setup), `README.md`.

---

## Phase 1 — Docker & Compose (Days 1–3)

Goal: the whole project starts with one command on any machine.

**Must understand**
- `depends_on` alone does not wait for the DB; you need a healthcheck + `condition: service_healthy`.
- No volume = Postgres data is gone when the container is removed.
- Dockerfile instruction order decides the cache: copy `package*.json` and install before copying source.
- image vs container vs volume vs network; why containers talk by service name, not `localhost`.

**Day 1 — the API skeleton**
- [ ] `git init`, `nest new`, push to a **public** GitHub repo (free Actions).
- [ ] Config from env vars only; `.env.example` committed, `.env` git-ignored.
- [ ] TypeORM + first migration: `users`, `products`, `orders`, `order_items`, `payments`.
- [ ] `/health`, products CRUD, register/login with JWT.

**Day 2 — Dockerfile**
- [ ] Multi-stage: `build` stage (install all deps, compile) → `run` stage (prod deps + `dist` only).
- [ ] Runs as non-root (`USER node`).
- [ ] `.dockerignore` (`node_modules`, `.git`, `.env`, `dist`).
- [ ] No secrets in the image: check with `docker history` and `docker run --rm <img> env`.
- [ ] Change one source line, rebuild, note which layers were cached.

**Day 3 — Compose + orders**
- [ ] `docker-compose.yml`: `app`, `postgres`, `redis`, each with a healthcheck; app waits on `service_healthy`.
- [ ] Named volume for Postgres.
- [ ] `POST /orders` (transaction: check stock, compute total, save), `GET /orders/:id`, `POST /orders/:id/pay` (fake gateway).
- [ ] Break it: remove the healthcheck condition and watch the app crash on boot; `docker compose down -v` and see data vanish.

**Self-test**
1. Why multi-stage build?
2. One line of code changed — what rebuilds, what comes from cache?
3. How do you supply `DATABASE_URL` without baking it into the image?

**Done when:** `docker compose down -v`, then `docker compose up` on a clean machine state, and the API answers.

---

## Phase 2 — Automated tests (Days 4–6)

Goal: tests that let you change code with confidence, not coverage numbers.

**Must understand**
- unit vs integration vs e2e; when to mock and when to use a real DB.
- Every test runs alone with the same result → clean data between tests.
- Test the negative paths: insufficient stock, duplicate order, bad token.
- High coverage ≠ good tests. A test must fail when you break the code.

**Day 4 — unit**
- [ ] `OrdersService` with mocked repository: total calculation, insufficient stock rejected, unknown product rejected, duplicate `Idempotency-Key` returns the original order.
- [ ] Fake timers for anything time-dependent; fake gateway behind an interface so it can be stubbed.

**Day 5 — integration + e2e**
- [ ] Integration tests against real Postgres in Docker (separate test DB, truncate between tests).
- [ ] E2E with supertest: create order, pay order, 401 on bad/missing token, 409/400 on insufficient stock, double pay does not charge twice.

**Day 6 — CI**
- [ ] GitHub Actions on every push: install → lint → unit → integration/e2e with a `postgres` service container.
- [ ] Break the total calculation on a branch, push, confirm the pipeline goes red, revert.

**Self-test**
1. When does a mock hide a real bug?
2. How do you test code that depends on time or an external API?
3. mock vs stub vs spy?

**Done when:** pipeline is green on GitHub, and you have seen a test fail from a deliberate break.

---

## Phase 3 — Redis (Days 7–10)

Goal: know when a cache helps and when it corrupts your data.

**Must understand**
- Cache-aside: read cache → miss → read DB → write cache.
- Stale data, and how TTL + invalidation deal with it.
- Cache stampede (1000 requests, key just expired) → lock or jittered TTL.
- Eviction policy (e.g. `allkeys-lru`); RDB vs AOF persistence.
- Consistent key names (`product:123`); never store large values.

**Day 7 — cache-aside**
- [ ] Measure `GET /products/:id` **before** caching (e.g. `autocannon`, 30 s) and save the numbers.
- [ ] Cache-aside with TTL + small random jitter on `product:{id}` and the list key.
- [ ] Measure again; put both sets of numbers in the README.

**Day 8 — invalidation + failure**
- [ ] Delete the keys on product update; test that a read after update is fresh.
- [ ] Redis down → app still serves from DB (catch, log, continue). Prove it: `docker compose stop redis`.

**Day 9 — rate limit**
- [ ] Login limiter: `INCR login:{ip}` + `EXPIRE` on first hit, 429 past the limit.
- [ ] E2E test for the 429. Decide and document: fail open or closed when Redis is down.

**Day 10 — lock**
- [ ] Simple lock: `SET lock:order:{id} <token> NX PX <ms>`, release only if the token matches (Lua script).
- [ ] Use it on pay so two concurrent requests for the same order cannot both run.
- [ ] Test: fire 10 parallel pay requests, exactly one payment row.
- [ ] Set `maxmemory` + `allkeys-lru` in Compose; read up on RDB vs AOF and write 3 lines in the README.

**Self-test**
1. What data must never be cached?
2. What happens if Redis goes down? (The app must keep working.)
3. Why is Redis fast while single-threaded?

**Done when:** README shows real before/after response-time numbers.

---

## Phase 4 — Message queues (Days 11–16)

Goal: order creation stays fast; heavy work (email, invoice, stock) runs in a separate worker.

**Must understand**
- At-least-once: a message can arrive twice → consumer must be idempotent (store the message/order id).
- ack/nack: ack only after the work really succeeded; a crash before ack redelivers.
- Poison message: always fails; without a DLQ it blocks the queue.
- Ordering: not guaranteed with several workers; Kafka guarantees it only inside a partition.
- Kafka: offsets, consumer groups, partitions = max parallelism.
- queue vs pub/sub; when RabbitMQ, when Kafka.

**Day 11 — publish**
- [ ] Add `rabbitmq` (management image) to Compose with a healthcheck.
- [ ] `POST /orders/:id/pay` publishes to the `orders.paid` queue after the payment commits (durable queue, persistent message, message id = order id) and returns immediately. Published on payment rather than creation, because the invoice only makes sense for a paid order.

**Day 12 — worker**
- [ ] `src/worker` entrypoint, own Compose service, same image, different command.
- [ ] Consume with manual ack; do the work (stock update, invoice record, "email" log), set `COMPLETED`, then ack.

**Day 13 — idempotency**
- [ ] `processed_messages` table; insert the message id in the **same DB transaction** as the work; unique violation → ack and skip.
- [ ] Test: deliver the same message twice, stock decremented once.

**Day 14 — retry + DLQ**
- [ ] Retry with growing delay (retry queues with TTL + dead-letter back to the work queue; attempt count in a header).
- [ ] After N attempts → Dead Letter Queue; order marked `FAILED`.
- [ ] Publish a poison message and watch it land in the DLQ without blocking others.

**Day 15 — break it**
- [ ] `docker kill` the worker mid-processing (add a sleep to hit the window); confirm redelivery and that the order ran exactly once.
- [ ] Kill it after the DB commit but before the ack; confirm the dedupe table saves you.
- [ ] Write down the remaining gap: DB commit and publish in the API are not atomic (the outbox pattern solves it — understand it, building it is optional).

**Day 16 — Kafka, small**
- [ ] Separate throwaway Compose file: one broker, a topic with 3 partitions, two consumers in one group.
- [ ] Observe: partition assignment, ordering per key, offsets after a restart.
- [ ] README: RabbitMQ vs Kafka in your own words.

**Self-test**
1. Worker finished the job but died before the ack — what happens, and how do you protect against it?
2. Why is double payment a problem here, and how does an idempotency key fix it?
3. RabbitMQ vs Kafka, in your own words?

**Done when:** you kill the worker mid-processing and prove the order was processed exactly once.

---

## Phase 5 — AWS, local first (Days 17–24)

Goal: understand the core AWS services and run the project on them without paying.

**Before you start:** LocalStack needs a free account + auth token (since March 2026). Check at signup whether a card is asked for. Fallback: pin an old version (e.g. 4.12) without a token — it drifts from real AWS over time.

**Must understand**
- IAM least privilege; access keys never in code or Git; prefer roles. Fake keys on LocalStack.
- Security groups: DB and Redis on a private network, reachable by the app only (imitated with a Docker network; not truly testable without a real account).
- LocalStack is not AWS — verify anything that worked locally against the official docs.
- Cost: if you open a real account, stay on the Free plan, watch credits, delete everything afterwards.
- Regions and availability zones; managed service vs running it yourself.
- Health checks and logs: how you know a service is down, and why.

**Day 17 — LocalStack**
- [ ] LocalStack service in Compose; AWS CLI configured with a local endpoint and fake keys.
- [ ] `scripts/aws-setup.sh`: create the bucket and queue by CLI, not console.

**Day 18–19 — S3**
- [ ] Worker generates the invoice PDF and uploads to S3 via the AWS SDK; endpoint comes from env.
- [ ] `GET /orders/:id/invoice` returns the file or a presigned URL; owner-only.
- [ ] Integration test against LocalStack.

**Day 20–21 — SQS**
- [ ] Put the queue behind a small interface; second worker variant consuming SQS, selected by env var.
- [ ] Map the concepts: visibility timeout ↔ ack, redrive policy ↔ DLQ. Configure the redrive policy by CLI.
- [ ] Re-run the Phase 4 kill-the-worker experiment on SQS.

**Day 22 — IAM**
- [ ] Policy: read/write on the one invoices bucket + send/receive/delete on the one queue, nothing else.
- [ ] Try it on LocalStack: allowed action passes, another bucket is denied. (IAM enforcement may need to be switched on, or may be limited on the free plan — if it cannot be enforced, validate with the policy simulator docs and say so in the README.)

**Day 23 — the real-AWS mapping (written)**
- [ ] README table: Postgres → RDS, Redis → ElastiCache, RabbitMQ → SQS (or Amazon MQ), app/worker → ECS or EC2, logs → CloudWatch.
- [ ] For each swap: what changes (connection string, security group, subnet) and what stays.
- [ ] Private Docker network for `postgres`/`redis` with no published ports, as the security-group stand-in.
- [ ] List exactly what changes in code moving LocalStack → AWS (ideally: endpoint + credentials source only).

**Day 24 — optional real deploy, or buffer**
- [ ] Only with a new account on the Free plan: deploy a minimal version, screenshot it, delete everything, check billing.
- [ ] Otherwise: catch up on anything unticked above.

**Self-test**
1. Why should the database not have a public IP?
2. IAM user vs role?
3. What changes in the code when moving from LocalStack to real AWS?

**Done when:** the API writes and reads S3 and SQS on LocalStack, the IAM policy is written and tried, and the README has an architecture diagram mapping each service to its AWS equivalent.

---

## Wrap-up

- [ ] README: architecture diagram, design decisions per phase, before/after cache numbers, how to run in one command.
- [ ] Clean, descriptive commit history on GitHub; CI badge green.
- [ ] Explain the project in English in 5 minutes, recorded once and listened back.
- [ ] Answer all 15 self-test questions out loud in English without notes.

## Progress

| Phase | Days | Done criterion met | Date finished |
|---|---|---|---|
| 1 Docker | 1–3 | [ ] | |
| 2 Tests | 4–6 | [ ] | |
| 3 Redis | 7–10 | [ ] | |
| 4 Queues | 11–16 | [ ] | |
| 5 AWS | 17–24 | [ ] | |
