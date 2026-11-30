import { Global, Module } from '@nestjs/common';
import { ORDER_QUEUE } from './order-queue';
import { RabbitMqQueue } from './rabbitmq.queue';
import { SqsQueue } from './sqs.queue';

// QUEUE_DRIVER picks the broker. The API and the worker only know the OrderQueue interface,
// so swapping RabbitMQ for SQS is configuration, not a code change.
@Global()
@Module({
  providers: [{ provide: ORDER_QUEUE, useClass: process.env.QUEUE_DRIVER === 'sqs' ? SqsQueue : RabbitMqQueue }],
  exports: [ORDER_QUEUE],
})
export class QueueModule {}
