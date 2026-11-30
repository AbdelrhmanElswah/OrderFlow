import { ConflictException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import { Product } from '../products/product.entity';
import { ORDER_QUEUE, OrderQueue } from '../queue/order-queue';
import { ProductsService } from '../products/products.service';
import { RedisService } from '../redis/redis.service';
import { Order } from './order.entity';
import { PaymentGateway } from './payment-gateway';
import { Payment } from './payment.entity';
import { priceOrder, RequestedItem } from './pricing';

const UNIQUE_VIOLATION = '23505';
const PAY_LOCK_TTL_MS = 10_000;

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    @InjectRepository(Order) private readonly orders: Repository<Order>,
    private readonly dataSource: DataSource,
    private readonly gateway: PaymentGateway,
    private readonly products: ProductsService,
    private readonly redis: RedisService,
    @Inject(ORDER_QUEUE) private readonly queue: OrderQueue,
  ) {}

  private findByKey(userId: string, idempotencyKey: string) {
    return this.orders.findOne({ where: { userId, idempotencyKey }, relations: { items: true } });
  }

  // Same user + same Idempotency-Key always returns the first order, so a client retry cannot order twice.
  async create(userId: string, idempotencyKey: string, items: RequestedItem[]): Promise<Order> {
    const existing = await this.findByKey(userId, idempotencyKey);
    if (existing) return existing;

    const ids = [...new Set(items.map((i) => i.productId))].sort();
    try {
      const order = await this.dataSource.transaction(async (manager) => {
        // Prices and stock come from the database under a row lock, never from the cache.
        // Rows are locked in id order so two orders for the same products cannot deadlock or oversell.
        const products = await manager.find(Product, {
          where: { id: In(ids) },
          order: { id: 'ASC' },
          lock: { mode: 'pessimistic_write' },
        });
        const { totalCents, lines } = priceOrder(items, products);
        for (const line of lines) {
          await manager.decrement(Product, { id: line.productId }, 'stock', line.quantity);
        }
        return manager.save(
          manager.create(Order, { userId, idempotencyKey, status: 'PENDING', totalCents, items: lines }),
        );
      });
      // Stock changed, so the cached copies are stale.
      await this.products.invalidate(ids);
      return order;
    } catch (error) {
      // Two requests with the same key raced; the loser returns the winner's order.
      if ((error as { code?: string }).code === UNIQUE_VIOLATION) {
        const winner = await this.findByKey(userId, idempotencyKey);
        if (winner) return winner;
      }
      throw error;
    }
  }

  async get(userId: string, id: string): Promise<Order> {
    const order = await this.orders.findOne({ where: { id, userId }, relations: { items: true } });
    if (!order) throw new NotFoundException('order not found');
    return order;
  }

  // Paying twice returns the first payment instead of charging again.
  // The Redis lock turns away concurrent attempts early; the row lock and the unique
  // payments.order_id constraint are what actually guarantee a single charge.
  async pay(userId: string, id: string): Promise<Payment> {
    const { payment, status } = await this.redis.withLock(`lock:pay:${id}`, PAY_LOCK_TTL_MS, () =>
      this.dataSource.transaction(async (manager) => {
        const order = await manager.findOne(Order, { where: { id, userId }, lock: { mode: 'pessimistic_write' } });
        if (!order) throw new NotFoundException('order not found');
        if (order.status !== 'PENDING') {
          const payment = await manager.findOneBy(Payment, { orderId: id });
          if (payment) return { payment, status: order.status };
          throw new ConflictException(`order is ${order.status}`);
        }
        // shortcut: the gateway is called while holding the row lock, move it out of the transaction when it is a real slow provider.
        await this.gateway.charge(order.id, order.totalCents);
        order.status = 'PAID';
        await manager.save(order);
        const payment = await manager.save(manager.create(Payment, { orderId: id, amountCents: order.totalCents }));
        return { payment, status: order.status };
      }),
    );

    // Published after the commit, so the worker can never see an order that is not paid yet.
    // The gap: if the process dies right here, the order is paid and no event exists. A transactional
    // outbox closes that gap. Until then, calling pay again on a still-PAID order republishes,
    // which is harmless because the worker ignores duplicates.
    if (status === 'PAID') {
      await this.queue
        .publish(id)
        .catch((error: Error) => this.logger.error(`order ${id} is paid but its event was not published: ${error.message}`));
    }
    return payment;
  }
}
