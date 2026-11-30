import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { dbOptions } from '../db';
import { QueueModule } from '../queue/queue.module';
import { StorageModule } from '../storage/invoice-storage';
import { OrderProcessor } from './order-processor';

@Module({
  imports: [
    // The API owns the schema. Two processes running migrations at once would race.
    TypeOrmModule.forRootAsync({ useFactory: () => ({ ...dbOptions(), migrationsRun: false }) }),
    QueueModule,
    StorageModule,
  ],
  providers: [OrderProcessor],
})
export class WorkerModule {}
