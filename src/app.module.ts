import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AuthModule } from './auth/auth.module';
import { dbOptions } from './db';
import { OrdersModule } from './orders/orders.module';
import { ProductsModule } from './products/products.module';
import { QueueModule } from './queue/queue.module';
import { RedisModule } from './redis/redis.service';
import { StorageModule } from './storage/invoice-storage';

@Module({
  imports: [
    TypeOrmModule.forRootAsync({ useFactory: dbOptions }),
    RedisModule,
    QueueModule,
    StorageModule,
    AuthModule,
    ProductsModule,
    OrdersModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
