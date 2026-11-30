import { DeleteMessageCommand } from '@aws-sdk/client-sqs';
import { MAX_RECEIVES, SqsQueue } from './sqs.queue';

// Tests the ack/retry/dead-letter decisions against a fake client; real SQS behaviour is covered on LocalStack in CI.
describe('SqsQueue message handling', () => {
  let send: jest.Mock;
  let queue: SqsQueue;
  const onDead = jest.fn();
  const message = (receives: number) => ({
    Body: 'order-1',
    ReceiptHandle: 'receipt-1',
    Attributes: { ApproximateReceiveCount: String(receives) },
  });
  const handle = (msg: unknown, handler: () => Promise<void>) => (queue as any).handle(msg, handler, onDead);
  const failing = () => Promise.reject(new Error('boom'));

  beforeEach(() => {
    jest.resetAllMocks();
    onDead.mockResolvedValue(undefined);
    process.env.SQS_QUEUE_URL = 'http://localhost:4566/000000000000/orders-paid';
    queue = new SqsQueue();
    send = jest.fn().mockResolvedValue({});
    (queue as any).sqs = { send, destroy: jest.fn() };
    jest.spyOn((queue as any).logger, 'warn').mockImplementation(() => undefined);
  });

  it('deletes the message after the handler succeeds', async () => {
    await handle(message(1), async () => undefined);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toBeInstanceOf(DeleteMessageCommand);
    expect(send.mock.calls[0][0].input.ReceiptHandle).toBe('receipt-1');
  });

  it('leaves a failed message in the queue so SQS redelivers it', async () => {
    await handle(message(1), failing);
    expect(send).not.toHaveBeenCalled();
    expect(onDead).not.toHaveBeenCalled();
  });

  it('reports the order dead on its last allowed receive', async () => {
    await handle(message(MAX_RECEIVES), failing);
    expect(send).not.toHaveBeenCalled();
    expect(onDead).toHaveBeenCalledWith('order-1');
  });
});
