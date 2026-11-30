import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import { Product } from '../products/product.entity';
import { Order } from './order.entity';
import { PaymentGateway } from './payment-gateway';
import { Payment } from './payment.entity';
import { priceOrder, RequestedItem } from './pricing';

const UNIQUE_VIOLATION = '23505';

@Injectable()
export class OrdersService {
  constructor(
    @InjectRepository(Order) private readonly orders: Repository<Order>,
    private readonly dataSource: DataSource,
    private readonly gateway: PaymentGateway,
  ) {}

  private findByKey(userId: string, idempotencyKey: string) {
    return this.orders.findOne({ where: { userId, idempotencyKey }, relations: { items: true } });
  }

  // Same user + same Idempotency-Key always returns the first order, so a client retry cannot order twice.
  async create(userId: string, idempotencyKey: string, items: RequestedItem[]): Promise<Order> {
    const existing = await this.findByKey(userId, idempotencyKey);
    if (existing) return existing;

    try {
      return await this.dataSource.transaction(async (manager) => {
        // Lock rows in id order so two orders for the same products cannot deadlock or oversell.
        const ids = [...new Set(items.map((i) => i.productId))].sort();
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
  async pay(userId: string, id: string): Promise<Payment> {
    return this.dataSource.transaction(async (manager) => {
      const order = await manager.findOne(Order, { where: { id, userId }, lock: { mode: 'pessimistic_write' } });
      if (!order) throw new NotFoundException('order not found');
      if (order.status !== 'PENDING') {
        const payment = await manager.findOneBy(Payment, { orderId: id });
        if (payment) return payment;
        throw new ConflictException(`order is ${order.status}`);
      }
      // shortcut: the gateway is called while holding the row lock, move it out of the transaction when it is a real slow provider.
      await this.gateway.charge(order.id, order.totalCents);
      order.status = 'PAID';
      await manager.save(order);
      return manager.save(manager.create(Payment, { orderId: id, amountCents: order.totalCents }));
    });
  }
}
