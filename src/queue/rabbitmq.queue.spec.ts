import { DEAD_LETTER_QUEUE, RabbitMqQueue, RETRY_DELAYS_MS, retryQueue } from './rabbitmq.queue';

// Tests the retry routing against a fake channel; the real broker is covered by the Compose smoke test in CI.
describe('RabbitMqQueue message handling', () => {
  let channel: { sendToQueue: jest.Mock; ack: jest.Mock; nack: jest.Mock };
  let queue: RabbitMqQueue;
  const onDead = jest.fn();

  const message = (attempt?: number) =>
    ({
      content: Buffer.from('order-1'),
      properties: { headers: attempt === undefined ? {} : { 'x-attempt': attempt } },
    }) as any;
  const handle = (msg: unknown, handler: () => Promise<void>) => (queue as any).handle(msg, handler, onDead);
  const failing = () => Promise.reject(new Error('boom'));

  beforeEach(() => {
    jest.resetAllMocks();
    channel = {
      sendToQueue: jest.fn((_queue, _content, _options, confirm) => confirm(null)),
      ack: jest.fn(),
      nack: jest.fn(),
    };
    queue = new RabbitMqQueue();
    (queue as any).channel = channel;
    jest.spyOn((queue as any).logger, 'warn').mockImplementation(() => undefined);
  });

  it('acks after the handler succeeds and sends nothing', async () => {
    await handle(message(1), async () => undefined);
    expect(channel.ack).toHaveBeenCalledTimes(1);
    expect(channel.sendToQueue).not.toHaveBeenCalled();
  });

  it('does not ack before the handler finishes', async () => {
    let finish!: () => void;
    const pending = handle(message(1), () => new Promise<void>((resolve) => (finish = resolve)));
    await new Promise(setImmediate);
    expect(channel.ack).not.toHaveBeenCalled();
    finish();
    await pending;
    expect(channel.ack).toHaveBeenCalledTimes(1);
  });

  it('moves a failed message to the next retry queue with the attempt count raised', async () => {
    await handle(message(), failing);
    expect(channel.sendToQueue).toHaveBeenCalledWith(
      retryQueue(0),
      expect.any(Buffer),
      expect.objectContaining({ persistent: true, headers: { 'x-attempt': 2 } }),
      expect.any(Function),
    );
    expect(channel.ack).toHaveBeenCalledTimes(1);
    expect(onDead).not.toHaveBeenCalled();
  });

  it('uses a longer delay for each further failure', async () => {
    await handle(message(RETRY_DELAYS_MS.length), failing);
    expect(channel.sendToQueue.mock.calls[0][0]).toBe(retryQueue(RETRY_DELAYS_MS.length - 1));
  });

  it('dead-letters the message once the retries run out', async () => {
    await handle(message(RETRY_DELAYS_MS.length + 1), failing);
    expect(channel.sendToQueue.mock.calls[0][0]).toBe(DEAD_LETTER_QUEUE);
    expect(onDead).toHaveBeenCalledWith('order-1');
    expect(channel.ack).toHaveBeenCalledTimes(1);
  });

  it('requeues instead of acking when the message cannot be parked', async () => {
    channel.sendToQueue.mockImplementation((_queue, _content, _options, confirm) => confirm(new Error('broker full')));
    await handle(message(1), failing);
    expect(channel.nack).toHaveBeenCalledWith(expect.anything(), false, true);
    expect(channel.ack).not.toHaveBeenCalled();
  });
});
