// End-to-end check against a running stack: node scripts/smoke.mjs
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const base = process.env.BASE_URL ?? 'http://localhost:3000';

async function call(method, path, { body, token, headers } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token && { authorization: `Bearer ${token}` }),
      ...headers,
    },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();
  assert.ok(res.ok, `${method} ${path} -> ${res.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

assert.equal((await call('GET', '/health')).status, 'ok');

const credentials = { email: `smoke-${randomUUID()}@example.com`, password: 'smoke-password' };
await call('POST', '/auth/register', { body: credentials });
const { accessToken: token } = await call('POST', '/auth/login', { body: credentials });

const product = await call('POST', '/products', { token, body: { name: 'Smoke widget', priceCents: 1250, stock: 5 } });
const order = await call('POST', '/orders', {
  token,
  headers: { 'idempotency-key': randomUUID() },
  body: { items: [{ productId: product.id, quantity: 2 }] },
});
assert.equal(order.status, 'PENDING');
assert.equal(order.totalCents, 2500);

const payment = await call('POST', `/orders/${order.id}/pay`, { token });
assert.equal(payment.amountCents, 2500);
assert.equal((await call('POST', `/orders/${order.id}/pay`, { token })).id, payment.id, 'second pay must not charge again');
assert.equal((await call('GET', `/products/${product.id}`)).stock, 3);

// The worker picks the paid order up from the queue and completes it in the background.
const deadline = Date.now() + 30_000;
for (;;) {
  const { status } = await call('GET', `/orders/${order.id}`, { token });
  if (status === 'COMPLETED') break;
  assert.ok(Date.now() < deadline, `order still ${status} after 30s, is the worker running?`);
  await new Promise((resolve) => setTimeout(resolve, 500));
}

// The worker stored the invoice in S3 before completing the order.
const invoice = await fetch(`${base}/orders/${order.id}/invoice`, { headers: { authorization: `Bearer ${token}` } });
assert.equal(invoice.status, 200);
assert.equal(invoice.headers.get('content-type'), 'application/pdf');
assert.ok((await invoice.text()).startsWith('%PDF-'), 'invoice is not a PDF');

console.log('smoke test passed');
