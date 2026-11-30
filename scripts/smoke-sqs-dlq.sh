#!/bin/sh
# Sends a poison message (an order id that does not exist) to SQS on LocalStack and waits for the
# redrive policy to move it to the dead letter queue. Needs the stack running with QUEUE_DRIVER=sqs.
set -eu

sqs() { docker compose exec -T localstack awslocal sqs "$@"; }
url=http://localhost:4566/000000000000

sqs send-message --queue-url "$url/orders-paid" --message-body 00000000-0000-4000-8000-000000000000 >/dev/null

for _ in $(seq 1 30); do
  depth=$(sqs get-queue-attributes --queue-url "$url/orders-paid-dlq" \
    --attribute-names ApproximateNumberOfMessages --query Attributes.ApproximateNumberOfMessages --output text)
  if [ "$depth" -ge 1 ]; then
    echo "poison message reached the SQS dead letter queue"
    exit 0
  fi
  sleep 2
done
echo "poison message never reached the SQS dead letter queue" >&2
exit 1
