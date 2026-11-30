import {
  DeleteMessageCommand,
  Message,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { awsConfig } from '../aws';
import { env } from '../env';
import { OrderHandler, OrderQueue } from './order-queue';

// Must match maxReceiveCount in the queue's redrive policy (scripts/aws-setup.sh).
export const MAX_RECEIVES = 3;

// The same contract as the RabbitMQ driver, in SQS terms:
//   ack            -> DeleteMessage
//   nack / retry   -> do nothing; the message reappears when its visibility timeout ends
//   dead lettering -> the queue's redrive policy moves it to the DLQ after MAX_RECEIVES receives
@Injectable()
export class SqsQueue implements OrderQueue, OnModuleDestroy {
  private readonly logger = new Logger(SqsQueue.name);
  private readonly sqs = new SQSClient(awsConfig());
  private readonly queueUrl = env('SQS_QUEUE_URL');
  private running = true;

  async publish(orderId: string): Promise<void> {
    await this.sqs.send(new SendMessageCommand({ QueueUrl: this.queueUrl, MessageBody: orderId }));
  }

  async consume(handler: OrderHandler, onDead: OrderHandler): Promise<void> {
    void this.poll(handler, onDead);
  }

  private async poll(handler: OrderHandler, onDead: OrderHandler): Promise<void> {
    while (this.running) {
      try {
        // Long polling: the call waits up to 5 seconds for messages instead of returning empty at once.
        const { Messages = [] } = await this.sqs.send(
          new ReceiveMessageCommand({
            QueueUrl: this.queueUrl,
            MaxNumberOfMessages: 10,
            WaitTimeSeconds: 5,
            MessageSystemAttributeNames: ['ApproximateReceiveCount'],
          }),
        );
        await Promise.all(Messages.map((message) => this.handle(message, handler, onDead)));
      } catch (error) {
        if (!this.running) return;
        this.logger.warn(`sqs receive failed: ${(error as Error).message}`);
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
  }

  private async handle(message: Message, handler: OrderHandler, onDead: OrderHandler): Promise<void> {
    const orderId = message.Body ?? '';
    try {
      await handler(orderId);
      // Delete last, only after the work succeeded. Dying before this line means SQS delivers it again.
      await this.sqs.send(new DeleteMessageCommand({ QueueUrl: this.queueUrl, ReceiptHandle: message.ReceiptHandle }));
    } catch (error) {
      const receives = Number(message.Attributes?.ApproximateReceiveCount ?? 1);
      this.logger.warn(`order ${orderId} receive ${receives} failed: ${(error as Error).message}`);
      if (receives >= MAX_RECEIVES) {
        await onDead(orderId).catch((e: Error) => this.logger.error(`could not mark order ${orderId} failed: ${e.message}`));
      }
    }
  }

  onModuleDestroy() {
    this.running = false;
    this.sqs.destroy();
  }
}
