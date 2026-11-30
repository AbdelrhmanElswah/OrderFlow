import { INestApplicationContext } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { ORDER_QUEUE } from '../src/queue/order-queue';
import { InvoiceStorage } from '../src/storage/invoice-storage';
import { OrderProcessor } from '../src/worker/order-processor';
import { WorkerModule } from '../src/worker/worker.module';

process.env.DATABASE_URL ??= 'postgres://orderflow:change-me@localhost:5432/orderflow_test';
if (!new URL(process.env.DATABASE_URL).pathname.endsWith('_test')) {
  throw new Error('e2e tests need a DATABASE_URL whose database name ends with _test');
}

// The worker's message handler against real Postgres. The broker is left out on purpose:
// what matters here is that handling the same message twice changes nothing.
describe('OrderProcessor (real Postgres)', () => {
  let app: INestApplicationContext;
  let db: DataSource;
  let processor: OrderProcessor;
  const storage = { put: jest.fn() };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [WorkerModule] })
      .overrideProvider(ORDER_QUEUE)
      .useValue({})
      .overrideProvider(InvoiceStorage)
      .useValue(storage)
      .compile();
    app = await moduleRef.init();
    db = app.get(DataSource);
    await db.runMigrations(); // the worker does not migrate on its own
    processor = app.get(OrderProcessor);
  });

  beforeEach(async () => {
    jest.restoreAllMocks();
    storage.put.mockReset().mockResolvedValue(undefined);
    await db.query('TRUNCATE processed_messages, payments, order_items, orders, products, users CASCADE');
  });

  afterAll(async () => {
    await app.close();
  });

  async function paidOrder() {
    const [{ id: userId }] = await db.query(
      `INSERT INTO users (email, password_hash) VALUES ($1, 'x') RETURNING id`,
      [`${randomUUID()}@example.com`],
    );
    const [{ id }] = await db.query(
      `INSERT INTO orders (user_id, status, total_cents, idempotency_key) VALUES ($1, 'PAID', 2500, $2) RETURNING id`,
      [userId, randomUUID()],
    );
    return id as string;
  }
  const statusOf = async (id: string) => (await db.query('SELECT status FROM orders WHERE id = $1', [id]))[0].status;
  const processedCount = async () => (await db.query('SELECT count(*)::int AS n FROM processed_messages'))[0].n;

  it('completes a paid order', async () => {
    const id = await paidOrder();
    await expect(processor.process(id)).resolves.toBe('done');
    expect(await statusOf(id)).toBe('COMPLETED');
    expect(storage.put).toHaveBeenCalledTimes(1);
    const [orderId, pdf] = storage.put.mock.calls[0];
    expect(orderId).toBe(id);
    expect(pdf.toString('ascii')).toContain('Total: 25.00');
  });

  it('leaves the order paid when the invoice upload fails, so the retry can finish it', async () => {
    const id = await paidOrder();
    storage.put.mockRejectedValueOnce(new Error('s3 unavailable'));
    await expect(processor.process(id)).rejects.toThrow('s3 unavailable');
    expect(await statusOf(id)).toBe('PAID');
    await expect(processor.process(id)).resolves.toBe('done');
  });

  it('does the work once when the same message is delivered twice', async () => {
    const id = await paidOrder();
    const fulfil = jest.spyOn(processor as any, 'fulfil');
    await expect(processor.process(id)).resolves.toBe('done');
    await expect(processor.process(id)).resolves.toBe('duplicate');
    expect(fulfil).toHaveBeenCalledTimes(1);
  });

  it('does the work once when duplicates are handled at the same time', async () => {
    const id = await paidOrder();
    const results = await Promise.all(Array.from({ length: 5 }, () => processor.process(id)));
    expect(results.filter((r) => r === 'done')).toHaveLength(1);
    expect(results.filter((r) => r === 'duplicate')).toHaveLength(4);
  });

  it('rolls everything back when the work fails, so the retry starts clean', async () => {
    const id = await paidOrder();
    jest.spyOn(processor as any, 'fulfil').mockRejectedValueOnce(new Error('invoice service down'));
    await expect(processor.process(id)).rejects.toThrow('invoice service down');
    expect(await statusOf(id)).toBe('PAID');
    expect(await processedCount()).toBe(0);

    await expect(processor.process(id)).resolves.toBe('done');
    expect(await statusOf(id)).toBe('COMPLETED');
  });

  it('rejects a message for an order that does not exist (a poison message)', async () => {
    await expect(processor.process(randomUUID())).rejects.toThrow('does not exist');
    expect(await processedCount()).toBe(0);
  });

  it('marks a dead-lettered order failed, but never one that already completed', async () => {
    const dead = await paidOrder();
    await processor.fail(dead);
    expect(await statusOf(dead)).toBe('FAILED');

    const completed = await paidOrder();
    await processor.process(completed);
    await processor.fail(completed);
    expect(await statusOf(completed)).toBe('COMPLETED');
  });
});
