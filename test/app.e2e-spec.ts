import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { LOGIN_LIMIT } from '../src/auth/login-rate-limit.guard';
import { ORDER_QUEUE } from '../src/queue/order-queue';
import { PaymentGateway } from '../src/orders/payment-gateway';
import { RedisService } from '../src/redis/redis.service';
import { InvoiceStorage } from '../src/storage/invoice-storage';
import { setupApp } from '../src/setup-app';

process.env.JWT_SECRET ??= 'test-secret';
// Redis database 1, so flushing between tests cannot touch the dev cache in database 0.
process.env.REDIS_URL ??= 'redis://localhost:6379/1';
process.env.DATABASE_URL ??= 'postgres://orderflow:change-me@localhost:5432/orderflow_test';
// These tests TRUNCATE every table, so refuse to run against anything but a test database.
if (!new URL(process.env.DATABASE_URL).pathname.endsWith('_test')) {
  throw new Error('e2e tests need a DATABASE_URL whose database name ends with _test');
}

describe('OrderFlow API (e2e, real Postgres)', () => {
  let app: INestApplication;
  let db: DataSource;
  let redis: RedisService;
  // The broker is replaced: these tests check that the API publishes, the worker tests check what happens next.
  const queue = { publish: jest.fn() };
  // Stands in for the S3 bucket.
  const invoices = new Map<string, Buffer>();
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ORDER_QUEUE)
      .useValue(queue)
      .overrideProvider(InvoiceStorage)
      .useValue({ get: async (orderId: string) => invoices.get(orderId) ?? null })
      .compile();
    app = moduleRef.createNestApplication();
    setupApp(app);
    await app.init();
    db = app.get(DataSource);
    redis = app.get(RedisService);
  });

  // Every test starts from an empty database, so tests pass alone and in any order.
  beforeEach(async () => {
    jest.restoreAllMocks();
    queue.publish.mockReset().mockResolvedValue(undefined);
    await redis.client.flushdb();
    await db.query('TRUNCATE processed_messages, payments, order_items, orders, products, users CASCADE');
  });

  afterAll(async () => {
    await app.close();
  });

  async function login(email = `${randomUUID()}@example.com`) {
    const credentials = { email, password: 'correct-horse' };
    await http().post('/auth/register').send(credentials).expect(201);
    const res = await http().post('/auth/login').send(credentials).expect(200);
    return res.body.accessToken as string;
  }

  async function createProduct(token: string, stock = 5, priceCents = 1000) {
    const res = await http()
      .post('/products')
      .auth(token, { type: 'bearer' })
      .send({ name: 'Widget', priceCents, stock })
      .expect(201);
    return res.body.id as string;
  }

  function order(token: string, productId: string, quantity: number, key: string = randomUUID()) {
    return http()
      .post('/orders')
      .auth(token, { type: 'bearer' })
      .set('Idempotency-Key', key)
      .send({ items: [{ productId, quantity }] });
  }

  const stockOf = async (id: string) => (await http().get(`/products/${id}`).expect(200)).body.stock;

  it('reports healthy', () => http().get('/health').expect(200, { status: 'ok', redis: 'up' }));

  describe('auth', () => {
    it('rejects a duplicate email', async () => {
      await login('dup@example.com');
      await http().post('/auth/register').send({ email: 'dup@example.com', password: 'correct-horse' }).expect(409);
    });

    it('rejects a wrong password', async () => {
      await login('a@example.com');
      await http().post('/auth/login').send({ email: 'a@example.com', password: 'wrong-password' }).expect(401);
    });

    it('rejects missing and invalid tokens', async () => {
      await http().post('/orders').send({}).expect(401);
      await http().post('/orders').auth('not-a-jwt', { type: 'bearer' }).send({}).expect(401);
    });
  });

  describe('products', () => {
    it('needs a token to create and validates input', async () => {
      await http().post('/products').send({ name: 'x', priceCents: 1, stock: 1 }).expect(401);
      const token = await login();
      await http()
        .post('/products')
        .auth(token, { type: 'bearer' })
        .send({ name: 'x', priceCents: -1, stock: 1 })
        .expect(400);
    });
  });

  describe('redis', () => {
    it('limits login attempts per IP', async () => {
      const attempt = () => http().post('/auth/login').send({ email: 'nobody@example.com', password: 'wrong-password' });
      for (let i = 0; i < LOGIN_LIMIT; i++) await attempt().expect(401);
      await attempt().expect(429);
    });

    it('caches a product and drops the cache when it is updated', async () => {
      const token = await login();
      const id = await createProduct(token);
      await http().get(`/products/${id}`).expect(200);
      expect(await redis.client.exists(`product:${id}`)).toBe(1);

      await http().patch(`/products/${id}`).auth(token, { type: 'bearer' }).send({ name: 'Renamed' }).expect(200);
      const res = await http().get(`/products/${id}`).expect(200);
      expect(res.body.name).toBe('Renamed');
    });

    it('does not serve stale stock after an order', async () => {
      const token = await login();
      const id = await createProduct(token, 5);
      expect(await stockOf(id)).toBe(5); // warms the cache
      await order(token, id, 2).expect(201);
      expect(await stockOf(id)).toBe(3);
    });

    it('keeps serving products when Redis fails', async () => {
      const token = await login();
      const id = await createProduct(token);
      jest.spyOn(redis.client, 'get').mockRejectedValue(new Error('redis down'));
      jest.spyOn(redis.client, 'set').mockRejectedValue(new Error('redis down'));
      await http().get(`/products/${id}`).expect(200);
      await http().get('/products').expect(200);
    });
  });

  describe('creating an order', () => {
    it('saves the order, prices it and reserves stock', async () => {
      const token = await login();
      const productId = await createProduct(token, 5, 1250);
      const res = await order(token, productId, 2).expect(201);
      expect(res.body).toMatchObject({ status: 'PENDING', totalCents: 2500 });
      expect(await stockOf(productId)).toBe(3);
    });

    it('requires an Idempotency-Key', async () => {
      const token = await login();
      const productId = await createProduct(token);
      await http()
        .post('/orders')
        .auth(token, { type: 'bearer' })
        .send({ items: [{ productId, quantity: 1 }] })
        .expect(400);
    });

    it('returns the same order when the request is repeated with the same key', async () => {
      const token = await login();
      const productId = await createProduct(token, 5);
      const key = randomUUID();
      const first = await order(token, productId, 1, key).expect(201);
      const second = await order(token, productId, 1, key).expect(201);
      expect(second.body.id).toBe(first.body.id);
      expect(await stockOf(productId)).toBe(4);
    });

    it('rejects an order larger than the stock and leaves stock untouched', async () => {
      const token = await login();
      const productId = await createProduct(token, 2);
      await order(token, productId, 3).expect(409);
      expect(await stockOf(productId)).toBe(2);
    });

    it('rejects an unknown product', async () => {
      const token = await login();
      await order(token, randomUUID(), 1).expect(404);
    });

    it('never oversells under concurrent orders', async () => {
      const token = await login();
      const productId = await createProduct(token, 5);
      const results = await Promise.all(Array.from({ length: 10 }, () => order(token, productId, 1)));
      const statuses = results.map((r) => r.status).sort();
      expect(statuses).toEqual([201, 201, 201, 201, 201, 409, 409, 409, 409, 409]);
      expect(await stockOf(productId)).toBe(0);
    });
  });

  describe('paying an order', () => {
    async function pendingOrder() {
      const token = await login();
      const productId = await createProduct(token);
      const res = await order(token, productId, 2).expect(201);
      return { token, orderId: res.body.id as string };
    }
    const pay = (token: string, orderId: string) =>
      http().post(`/orders/${orderId}/pay`).auth(token, { type: 'bearer' });
    const paymentCount = async () => Number((await db.query('SELECT count(*) FROM payments'))[0].count);

    it('marks the order paid', async () => {
      const { token, orderId } = await pendingOrder();
      const res = await pay(token, orderId).expect(200);
      expect(res.body.amountCents).toBe(2000);
      const fetched = await http().get(`/orders/${orderId}`).auth(token, { type: 'bearer' }).expect(200);
      expect(fetched.body.status).toBe('PAID');
      expect(queue.publish).toHaveBeenCalledWith(orderId);
    });

    it('still succeeds when the broker is down', async () => {
      const { token, orderId } = await pendingOrder();
      queue.publish.mockRejectedValue(new Error('broker down'));
      await pay(token, orderId).expect(200);
    });

    it('does not charge twice when pay is repeated', async () => {
      const { token, orderId } = await pendingOrder();
      const first = await pay(token, orderId).expect(200);
      const second = await pay(token, orderId).expect(200);
      expect(second.body.id).toBe(first.body.id);
      expect(await paymentCount()).toBe(1);
    });

    it('does not charge twice when pay requests race', async () => {
      const { token, orderId } = await pendingOrder();
      const charge = jest.spyOn(app.get(PaymentGateway), 'charge');
      const results = await Promise.all(Array.from({ length: 5 }, () => pay(token, orderId)));
      // Losers are either turned away by the Redis lock (409) or get the winner's payment (200).
      expect(results.every((r) => r.status === 200 || r.status === 409)).toBe(true);
      expect(results.some((r) => r.status === 200)).toBe(true);
      expect(charge).toHaveBeenCalledTimes(1);
      expect(await paymentCount()).toBe(1);
    });

    it('leaves the order pending when the gateway declines', async () => {
      const { token, orderId } = await pendingOrder();
      jest.spyOn(app.get(PaymentGateway), 'charge').mockRejectedValueOnce(new Error('card declined'));
      await pay(token, orderId).expect(500);
      const fetched = await http().get(`/orders/${orderId}`).auth(token, { type: 'bearer' }).expect(200);
      expect(fetched.body.status).toBe('PENDING');
      expect(queue.publish).not.toHaveBeenCalled();
      expect(await paymentCount()).toBe(0);
    });

    it('serves the invoice to its owner only, once it exists', async () => {
      const { token, orderId } = await pendingOrder();
      const invoice = (who: string) => http().get(`/orders/${orderId}/invoice`).auth(who, { type: 'bearer' });
      await invoice(token).expect(404); // the worker has not produced it yet

      invoices.set(orderId, Buffer.from('%PDF-fake'));
      const res = await invoice(token).responseType('blob').expect(200).expect('content-type', 'application/pdf');
      expect(res.body.toString()).toBe('%PDF-fake');
      await invoice(await login()).expect(404);
    });

    it('hides orders that belong to another user', async () => {
      const { orderId } = await pendingOrder();
      const stranger = await login();
      await pay(stranger, orderId).expect(404);
      await http().get(`/orders/${orderId}`).auth(stranger, { type: 'bearer' }).expect(404);
    });
  });
});
