import { OrdersService } from './orders.service';

// Unit tests with a mocked database: they cover the branches that are hard to hit on purpose
// with a real one (lost races). Locking and SQL behaviour are covered by the e2e tests instead.
describe('OrdersService', () => {
  const existing = { id: 'order-1', status: 'PENDING' };
  let orders: { findOne: jest.Mock };
  let dataSource: { transaction: jest.Mock };
  let gateway: { charge: jest.Mock };
  const products = { invalidate: jest.fn() };
  // The lock is exercised against real Redis in the e2e tests; here it just runs the work.
  const redis = { withLock: (_key: string, _ttl: number, work: () => unknown) => work() };
  const queue = { publish: jest.fn() };
  let service: OrdersService;

  beforeEach(() => {
    orders = { findOne: jest.fn() };
    dataSource = { transaction: jest.fn() };
    gateway = { charge: jest.fn() };
    service = new OrdersService(orders as any, dataSource as any, gateway as any, products as any, redis as any, queue as any);
  });

  describe('create', () => {
    it('returns the existing order for a repeated idempotency key without touching stock', async () => {
      orders.findOne.mockResolvedValue(existing);
      await expect(service.create('user', 'key', [{ productId: 'a', quantity: 1 }])).resolves.toBe(existing);
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('returns the winning order when two requests with the same key race', async () => {
      orders.findOne.mockResolvedValueOnce(null).mockResolvedValueOnce(existing);
      dataSource.transaction.mockRejectedValue({ code: '23505' });
      await expect(service.create('user', 'key', [{ productId: 'a', quantity: 1 }])).resolves.toBe(existing);
    });

    it('does not swallow other database errors', async () => {
      orders.findOne.mockResolvedValue(null);
      dataSource.transaction.mockRejectedValue(new Error('connection lost'));
      await expect(service.create('user', 'key', [{ productId: 'a', quantity: 1 }])).rejects.toThrow(
        'connection lost',
      );
    });
  });

  describe('pay', () => {
    const manager = { findOne: jest.fn(), findOneBy: jest.fn(), save: jest.fn(), create: jest.fn() };

    beforeEach(() => {
      jest.resetAllMocks();
      dataSource.transaction.mockImplementation((work) => work(manager));
      manager.create.mockImplementation((_entity, data) => data);
      manager.save.mockImplementation(async (value) => value);
      queue.publish.mockResolvedValue(undefined);
    });

    it('charges a pending order once and records the payment', async () => {
      manager.findOne.mockResolvedValue({ id: 'order-1', status: 'PENDING', totalCents: 2500 });
      await expect(service.pay('user', 'order-1')).resolves.toEqual({ orderId: 'order-1', amountCents: 2500 });
      expect(gateway.charge).toHaveBeenCalledWith('order-1', 2500);
      expect(queue.publish).toHaveBeenCalledWith('order-1');
    });

    it('returns the earlier payment instead of charging an already paid order', async () => {
      const payment = { id: 'payment-1' };
      manager.findOne.mockResolvedValue({ id: 'order-1', status: 'PAID' });
      manager.findOneBy.mockResolvedValue(payment);
      await expect(service.pay('user', 'order-1')).resolves.toBe(payment);
      expect(gateway.charge).not.toHaveBeenCalled();
    });

    it('still returns the payment when publishing the event fails', async () => {
      manager.findOne.mockResolvedValue({ id: 'order-1', status: 'PENDING', totalCents: 2500 });
      queue.publish.mockRejectedValue(new Error('broker down'));
      jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
      await expect(service.pay('user', 'order-1')).resolves.toEqual({ orderId: 'order-1', amountCents: 2500 });
    });

    it('does not publish again once the worker has completed the order', async () => {
      manager.findOne.mockResolvedValue({ id: 'order-1', status: 'COMPLETED' });
      manager.findOneBy.mockResolvedValue({ id: 'payment-1' });
      await service.pay('user', 'order-1');
      expect(queue.publish).not.toHaveBeenCalled();
    });

    it('records nothing when the gateway declines', async () => {
      manager.findOne.mockResolvedValue({ id: 'order-1', status: 'PENDING', totalCents: 2500 });
      gateway.charge.mockRejectedValue(new Error('card declined'));
      await expect(service.pay('user', 'order-1')).rejects.toThrow('card declined');
      expect(manager.save).not.toHaveBeenCalled();
      expect(queue.publish).not.toHaveBeenCalled();
    });
  });
});
