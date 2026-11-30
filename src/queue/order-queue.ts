export const ORDER_QUEUE = Symbol('ORDER_QUEUE');

export type OrderHandler = (orderId: string) => Promise<void>;

// The one event in the system: "this order was paid, do the slow work".
// Delivery is at-least-once, so whatever consumes it must be idempotent.
export interface OrderQueue {
  publish(orderId: string): Promise<void>;

  // If handler throws, the message is retried with a growing delay. When the retries
  // run out it is parked in a dead letter queue and onDead is called.
  consume(handler: OrderHandler, onDead: OrderHandler): Promise<void>;
}
