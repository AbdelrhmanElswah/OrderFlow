import { Column, Entity, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from 'typeorm';
import { Order } from './order.entity';

@Entity('order_items')
export class OrderItem {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @ManyToOne(() => Order, (order) => order.items)
  @JoinColumn({ name: 'order_id' })
  order: Order;

  @Column({ type: 'uuid', name: 'product_id' })
  productId: string;

  @Column({ type: 'integer' })
  quantity: number;

  // Price is copied at order time so later price changes do not rewrite history.
  @Column({ type: 'integer', name: 'unit_price_cents' })
  unitPriceCents: number;
}
