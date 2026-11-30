import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Order } from '../orders/order.entity';
import { InvoiceStorage } from '../storage/invoice-storage';
import { invoicePdf } from './invoice-pdf';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const money = (cents: number) => (cents / 100).toFixed(2);

@Injectable()
export class OrderProcessor {
  private readonly logger = new Logger(OrderProcessor.name);
  // Artificial slowness, so you can kill the worker mid-message and watch the redelivery.
  private readonly delayMs = Number(process.env.WORKER_DELAY_MS ?? 0);

  constructor(
    private readonly dataSource: DataSource,
    private readonly storage: InvoiceStorage,
  ) {}

  // Safe to call any number of times for the same order: the first call does the work,
  // later calls (redeliveries) see the processed_messages row and do nothing.
  async process(orderId: string): Promise<'done' | 'duplicate'> {
    return this.dataSource.transaction(async (manager) => {
      // The dedupe row is written in the same transaction as the work. Either both commit or neither does,
      // so a crash at any point leaves the order either untouched (and redelivered) or fully done.
      const [{ inserted }] = await manager.query(
        `WITH ins AS (
           INSERT INTO processed_messages (message_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING 1
         ) SELECT count(*)::int AS inserted FROM ins`,
        [orderId],
      );
      if (inserted === 0) return 'duplicate';

      const order = await manager.findOne(Order, { where: { id: orderId }, relations: { items: true } });
      if (!order) throw new Error(`order ${orderId} does not exist`);

      await this.fulfil(order);
      await manager.update(Order, { id: orderId }, { status: 'COMPLETED' });
      return 'done';
    });
  }

  // The slow part the API no longer waits for.
  // S3 is outside the database transaction, so a crash after the upload leaves a file without a completed order.
  // That is fine: the redelivery uploads the same key again and then completes the order.
  protected async fulfil(order: Order): Promise<void> {
    await sleep(this.delayMs);
    const pdf = invoicePdf([
      `Invoice for order ${order.id}`,
      `Date: ${order.createdAt.toISOString().slice(0, 10)}`,
      ...order.items.map((i) => `${i.quantity} x ${i.productId} @ ${money(i.unitPriceCents)}`),
      `Total: ${money(order.totalCents)}`,
    ]);
    await this.storage.put(order.id, pdf);
    this.logger.log(`order ${order.id}: invoice stored`);
  }

  // Called when a message is dead-lettered. Only a still-unprocessed order is marked failed.
  async fail(orderId: string): Promise<void> {
    await this.dataSource.getRepository(Order).update({ id: orderId, status: 'PAID' }, { status: 'FAILED' });
    this.logger.error(`order ${orderId} moved to the dead letter queue`);
  }
}
