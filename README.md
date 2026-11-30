# OrderFlow

![CI](https://github.com/AbdelrhmanElswah/OrderFlow/actions/workflows/ci.yml/badge.svg)

A small order system: a client places an order, the API saves it and answers fast, and a background worker does the slow part (the invoice). Built to practise Docker, automated testing, Redis, message queues and AWS. The study plan behind it is in [PLAN.md](PLAN.md).

## Architecture

```mermaid
flowchart LR
  client([Client]) -->|HTTP| api[API<br/>NestJS]
  api -->|orders, payments| pg[(PostgreSQL)]
  api -->|cache, rate limit, lock| redis[(Redis)]
  api -->|orders.paid| queue{{RabbitMQ<br/>or SQS}}
  queue --> worker[Worker<br/>same image]
  worker -->|complete order| pg
  worker -->|invoice PDF| s3[(S3)]
  api -->|read invoice| s3
  queue -.->|after retries| dlq{{Dead letter queue}}
```

1. `POST /orders` prices the order and reserves stock in one database transaction. Status `PENDING`.
2. `POST /orders/:id/pay` charges the (fake) gateway, marks the order `PAID`, and publishes the order id to the queue.
3. The worker takes the message, stores a PDF invoice in S3 and marks the order `COMPLETED`.
4. A message that keeps failing is retried with a growing delay, then parked in a dead letter queue and the order is marked `FAILED`.

## Run it

Needs Docker only.

```sh
cp .env.example .env        # then change the passwords and JWT_SECRET
docker compose up --build   # API on http://localhost:3000
node scripts/smoke.mjs      # registers, orders, pays, waits for the worker, downloads the invoice
```

To use SQS (on LocalStack) instead of RabbitMQ: `QUEUE_DRIVER=sqs docker compose up -d`.

| Method | Path | Notes |
|---|---|---|
| GET | `/health` | 503 if the database is down; reports Redis as `up` or `down` |
| POST | `/auth/register`, `/auth/login` | login returns a JWT; 5 attempts per IP per minute |
| GET | `/products`, `/products/:id` | cached in Redis |
| POST, PATCH | `/products`, `/products/:id` | needs a token |
| POST | `/orders` | needs a token and an `Idempotency-Key` header |
| GET | `/orders/:id` | owner only |
| POST | `/orders/:id/pay` | owner only; safe to repeat |
| GET | `/orders/:id/invoice` | owner only; 404 until the worker has produced it |

## Tests

```sh
npm test                    # unit tests, no services needed
docker compose up -d postgres redis
docker compose exec postgres createdb -U orderflow orderflow_test
npm run test:e2e            # real Postgres and Redis
```

The e2e tests empty every table between tests, so they refuse to run unless the database name ends in `_test`.

| Level | What it covers | Why at this level |
|---|---|---|
| Unit | pricing, retry routing for both brokers, PDF structure, lost-race branches of the order service | Pure logic, or branches that cannot be forced with a real database |
| E2E (supertest, real Postgres + Redis) | overselling under concurrent orders, double payment, idempotency, rate limit, cache invalidation, auth | A mock would hide exactly the bugs these are about: locks, constraints, transactions |
| Worker (real Postgres) | same message twice, same message concurrently, failure rolls back | Idempotency lives in a database transaction |
| Smoke (CI, full Compose stack) | the built image, RabbitMQ and SQS end to end, a poison message reaching each dead letter queue | Proves the pieces work together on a clean machine |

CI (`.github/workflows/ci.yml`) runs all four on every push.

## Design decisions

### Docker
- **Two-stage build.** The build stage has the compiler and dev dependencies; the final image has only compiled code and production dependencies, and runs as the non-root `node` user.
- **Layer order.** `package*.json` is copied and installed before the source, so changing code does not reinstall dependencies.
- **No secrets in the image.** Everything comes from environment variables at run time; `.env` is in `.dockerignore` and `.gitignore`.
- **Healthchecks, not just `depends_on`.** The API waits for Postgres, Redis, RabbitMQ and LocalStack to be healthy. The worker waits for the API, because the API runs the migrations.
- **Named volume** for Postgres, so data survives `docker compose down` (but not `down -v`).

### Orders and payments
- **No overselling.** Order creation locks the product rows (`SELECT ... FOR UPDATE`, in id order to avoid deadlocks) and a `CHECK (stock >= 0)` backs it up.
- **Idempotent order creation.** `(user_id, idempotency_key)` is unique. A repeated request returns the first order; if two race, the loser catches the unique violation and returns the winner's order.
- **No double charge.** `payments.order_id` is unique and pay takes a row lock on the order. Paying again returns the first payment.
- **Money is integer cents.**

### Redis
- **Cache-aside** on product reads with a 60 second TTL plus up to 10% random jitter, so keys written together do not expire together (cache stampede).
- **Invalidation** on product updates and on every order, because an order changes stock.
- **Never cached:** the price and stock used to create an order. Those are read from the database under a lock. Orders, payments and anything per-user are not cached either.
- **Known limit:** a reader can load a product, lose the CPU while an order commits and invalidates, then write the old value into the cache. The TTL bounds how long that lasts.
- **Rate limit:** a fixed-window counter per IP. `SET NX EX` and `INCR` run in one `MULTI`, so a counter can never exist without an expiry.
- **Lock on pay:** `SET key token NX PX`, released by a Lua script only if the token still matches. It turns concurrent attempts away early; correctness still comes from the database, because a Redis lock can expire mid-work.
- **Redis down:** every Redis call goes through one wrapper with a fallback. The cache is skipped, the rate limit fails open, the lock is treated as acquired. The API keeps working, slower and without the limit.
- **Memory:** `maxmemory 64mb` with `allkeys-lru`. No persistence is needed, since everything in Redis can be rebuilt.

### Queue and worker
- **Publish after commit.** The event is sent only after the payment transaction commits, on a confirm channel with a durable queue and persistent messages.
- **At-least-once delivery, idempotent consumer.** The worker inserts the order id into `processed_messages` in the same transaction as the work. A redelivery finds the row and does nothing.
- **Ack last.** The worker acks only after the work is committed. If it dies before the ack, the broker redelivers and the dedupe row makes that harmless.
- **Retries:** 1s, 5s, 25s, using one retry queue per delay (message TTL, then dead-lettered back to the work queue). After that the message goes to `orders.paid.dlq`.
- **Known gap:** the database commit and the publish are not atomic. If the API dies between them, the order is paid and no event exists. A transactional outbox fixes that. Until then, calling pay again on a paid order republishes the event.
- **Ordering** is not guaranteed with more than one worker, and nothing here depends on it.

### RabbitMQ or Kafka
RabbitMQ fits this job: each message is a task for exactly one worker, and per-message ack, retry and dead-lettering are built in. Kafka is a log that many consumer groups read independently and can replay, with ordering per partition; it fits event streams and high throughput, and makes per-message retry harder.

## AWS

Everything runs on LocalStack. `scripts/aws-setup.sh` creates the resources with CLI commands when LocalStack starts.

| Here | On AWS | What changes |
|---|---|---|
| LocalStack S3 | S3 | Remove `AWS_ENDPOINT_URL` |
| LocalStack SQS | SQS | Remove `AWS_ENDPOINT_URL`, real `SQS_QUEUE_URL`, longer visibility timeout |
| Fake keys in env | IAM role on the task or instance | No keys anywhere; attach `infra/iam-policy.json` to the role |
| Postgres container | RDS | `DATABASE_URL`; private subnet; security group allows 5432 from the app only |
| Redis container | ElastiCache | `REDIS_URL`; same network rules on 6379 |
| RabbitMQ container | SQS (or Amazon MQ) | `QUEUE_DRIVER=sqs` |
| `app` and `worker` containers | ECS services (or EC2) from the same image | Two services, different command |
| `docker compose logs`, `/health` | CloudWatch Logs, load balancer health check | Log driver and target group settings |

**What changes in the code when moving to real AWS: nothing.** The endpoint, region, bucket and queue come from environment variables, and the SDK picks up role credentials by itself.

**IAM.** `infra/iam-policy.json` allows reading and writing objects under `invoices/` in one bucket, and send, receive and delete on one queue. Nothing else.

**Network.** Postgres, Redis and RabbitMQ publish their ports on `127.0.0.1` only, so nothing outside this machine reaches them. On AWS the same rule is a security group: no public IP on the database, and inbound only from the app's security group.

**LocalStack is not AWS.** Two differences that matter here: the free LocalStack image does not enforce IAM policies, so the policy above is validated for syntax but not for effect; and SQS timing is approximate. Check anything that works here against the AWS documentation before relying on it.

**LocalStack version.** The Compose file pins `localstack/localstack:4.12`, which needs no account. Newer images need a free account and auth token; set `LOCALSTACK_IMAGE` and `LOCALSTACK_AUTH_TOKEN` in `.env` to use one.

## Things to try

- **Cache benchmark.** `npx autocannon -d 20 http://localhost:3000/products`, then `CACHE_TTL_SECONDS=0 docker compose up -d app` and run it again. Not measured yet; record both numbers here.
- **Redis down.** `docker compose stop redis`, then call the API. `/health` shows `redis: down` and everything still answers.
- **Kill the worker mid-message.** `WORKER_DELAY_MS=10000 docker compose up -d worker`, pay an order, `docker compose kill worker` within 10 seconds, then `docker compose up -d worker`. The order completes once.
- **Poison message.** `node scripts/smoke-dlq.mjs`, and watch the queues at http://localhost:15672.
- **Scale the worker.** `docker compose up -d --scale worker=3`.

## Branches

Each feature was built on its own branch, on top of the previous one, and merged into `main`.

| Branch | Adds |
|---|---|
| `feature/api-core` | NestJS API: auth, products, orders, payments, migrations |
| `feature/docker` | Dockerfile, Compose stack, smoke script |
| `feature/tests-ci` | Jest unit and e2e tests, GitHub Actions |
| `feature/redis` | Cache, rate limit, lock |
| `feature/queue-worker` | RabbitMQ, worker, retries, dead letter queue |
| `feature/aws-localstack` | S3 invoices, SQS driver, IAM policy |

## Not built

- Product management has no admin role: any logged-in user can create and edit products.
- The transactional outbox described above.
- A real payment provider and real email.
- A deployment to real AWS.
