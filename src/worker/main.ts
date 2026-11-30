import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ORDER_QUEUE, OrderQueue } from '../queue/order-queue';
import { OrderProcessor } from './order-processor';
import { WorkerModule } from './worker.module';

// Same image as the API, different entrypoint: no HTTP server, just a queue consumer.
async function bootstrap() {
  const app = await NestFactory.createApplicationContext(WorkerModule);
  app.enableShutdownHooks();
  const processor = app.get(OrderProcessor);
  await app.get<OrderQueue>(ORDER_QUEUE).consume(
    async (orderId) => {
      await processor.process(orderId);
    },
    (orderId) => processor.fail(orderId),
  );
  Logger.log('waiting for messages', 'Worker');
}
void bootstrap();
