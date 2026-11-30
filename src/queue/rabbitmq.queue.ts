import { Global, Injectable, Logger, Module, OnModuleDestroy } from '@nestjs/common';
import { ConfirmChannel, connect, ConsumeMessage } from 'amqplib';
import { env } from '../env';
import { ORDER_QUEUE, OrderHandler, OrderQueue } from './order-queue';

export const QUEUE = 'orders.paid';
export const DEAD_LETTER_QUEUE = 'orders.paid.dlq';
// One retry queue per delay. A message waits there until its TTL expires, then RabbitMQ
// dead-letters it back onto the work queue. (One queue with per-message TTLs would not work:
// RabbitMQ only expires messages at the head of a queue, so a long delay would block short ones.)
export const RETRY_DELAYS_MS = [1_000, 5_000, 25_000];
export const retryQueue = (index: number) => `orders.paid.retry.${index + 1}`;

type Connection = Awaited<ReturnType<typeof connect>>;

@Injectable()
export class RabbitMqQueue implements OrderQueue, OnModuleDestroy {
  private readonly logger = new Logger(RabbitMqQueue.name);
  private connection?: Connection;
  private channel?: ConfirmChannel;

  // Connects on first use and again after the connection drops.
  private async ready(): Promise<ConfirmChannel> {
    if (this.channel) return this.channel;
    const connection = await connect(env('RABBITMQ_URL'));
    connection.on('error', (error) => this.logger.warn(`rabbitmq: ${error.message}`));
    connection.on('close', () => {
      this.connection = undefined;
      this.channel = undefined;
    });
    // Confirm channel: publish resolves only after the broker has taken responsibility for the message.
    const channel = await connection.createConfirmChannel();
    // Durable queues + persistent messages survive a broker restart.
    await channel.assertQueue(QUEUE, { durable: true });
    await channel.assertQueue(DEAD_LETTER_QUEUE, { durable: true });
    for (const [index, delay] of RETRY_DELAYS_MS.entries()) {
      await channel.assertQueue(retryQueue(index), {
        durable: true,
        messageTtl: delay,
        deadLetterExchange: '',
        deadLetterRoutingKey: QUEUE,
      });
    }
    this.connection = connection;
    this.channel = channel;
    return channel;
  }

  private async send(queue: string, orderId: string, attempt: number): Promise<void> {
    const channel = await this.ready();
    await new Promise<void>((resolve, reject) =>
      channel.sendToQueue(
        queue,
        Buffer.from(orderId),
        { persistent: true, messageId: orderId, headers: { 'x-attempt': attempt } },
        (error) => (error ? reject(error) : resolve()),
      ),
    );
  }

  publish(orderId: string): Promise<void> {
    return this.send(QUEUE, orderId, 1);
  }

  async consume(handler: OrderHandler, onDead: OrderHandler): Promise<void> {
    const channel = await this.ready();
    // A consumer cannot survive a dropped connection, so exit and let the container restart policy bring it back.
    this.connection?.on('close', () => {
      this.logger.error('rabbitmq connection closed, exiting');
      process.exit(1);
    });
    await channel.prefetch(10);
    await channel.consume(QUEUE, (message) => {
      if (message) void this.handle(message, handler, onDead);
    });
  }

  private async handle(message: ConsumeMessage, handler: OrderHandler, onDead: OrderHandler): Promise<void> {
    const channel = await this.ready();
    const orderId = message.content.toString();
    const attempt = Number(message.properties.headers?.['x-attempt'] ?? 1);
    try {
      await handler(orderId);
    } catch (error) {
      this.logger.warn(`order ${orderId} attempt ${attempt} failed: ${(error as Error).message}`);
      try {
        if (attempt <= RETRY_DELAYS_MS.length) {
          await this.send(retryQueue(attempt - 1), orderId, attempt + 1);
        } else {
          // Poison message: park it so it stops blocking the queue, and keep it for inspection.
          await this.send(DEAD_LETTER_QUEUE, orderId, attempt);
          await onDead(orderId);
        }
      } catch {
        // Could not park it anywhere, so hand it back to the broker rather than lose it.
        channel.nack(message, false, true);
        return;
      }
    }
    // Ack last: only after the work succeeded or the message is safely parked.
    // If this process dies before this line, RabbitMQ redelivers the message.
    channel.ack(message);
  }

  async onModuleDestroy() {
    await this.connection?.close().catch(() => undefined);
  }
}

@Global()
@Module({
  providers: [{ provide: ORDER_QUEUE, useClass: RabbitMqQueue }],
  exports: [ORDER_QUEUE],
})
export class QueueModule {}
