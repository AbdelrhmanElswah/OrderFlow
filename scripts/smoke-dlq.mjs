// Publishes a poison message (an order id that does not exist) through the RabbitMQ management API
// and waits for it to travel through every retry queue into the dead letter queue (about 31 seconds).
//   node scripts/smoke-dlq.mjs
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const api = process.env.RABBITMQ_API ?? 'http://localhost:15672/api';
const user = process.env.RABBITMQ_USER ?? 'orderflow';
const password = process.env.RABBITMQ_PASSWORD ?? 'change-me';
const headers = {
  authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`,
  'content-type': 'application/json',
};

const publish = await fetch(`${api}/exchanges/%2F/amq.default/publish`, {
  method: 'POST',
  headers,
  body: JSON.stringify({
    properties: {},
    routing_key: 'orders.paid',
    payload: randomUUID(),
    payload_encoding: 'string',
  }),
});
assert.ok(publish.ok, `publish failed: ${publish.status} ${await publish.text()}`);

const deadline = Date.now() + 90_000;
for (;;) {
  const res = await fetch(`${api}/queues/%2F/orders.paid.dlq`, { headers });
  const depth = res.ok ? ((await res.json()).messages ?? 0) : 0;
  if (depth >= 1) break;
  assert.ok(Date.now() < deadline, 'poison message never reached the dead letter queue');
  await new Promise((resolve) => setTimeout(resolve, 2000));
}
console.log('poison message reached the dead letter queue');
