import { TypeOrmModuleOptions } from '@nestjs/typeorm';
import { User } from './auth/user.entity';
import { env } from './env';
import { Init1700000000000 } from './migrations/1700000000000-init';
import { ProcessedMessages1700000000001 } from './migrations/1700000000001-processed-messages';
import { OrderItem } from './orders/order-item.entity';
import { Order } from './orders/order.entity';
import { Payment } from './orders/payment.entity';
import { Product } from './products/product.entity';

export const dbOptions = (): TypeOrmModuleOptions => ({
  type: 'postgres',
  url: env('DATABASE_URL'),
  entities: [User, Product, Order, OrderItem, Payment],
  migrations: [Init1700000000000, ProcessedMessages1700000000001],
  migrationsRun: true,
});
