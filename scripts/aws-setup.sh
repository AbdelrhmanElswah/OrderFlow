#!/bin/sh
# Creates the AWS resources with CLI commands instead of the console.
# LocalStack runs this file by itself once it is ready (it is mounted into /etc/localstack/init/ready.d).
# The same commands work against real AWS: use `aws` instead of `awslocal` and your own account id.
set -eu

BUCKET=orderflow-invoices
ACCOUNT=000000000000
REGION=us-east-1

awslocal s3api create-bucket --bucket "$BUCKET"
# Invoices are private. The API reads them with its own credentials and streams them to the owner.
awslocal s3api put-public-access-block --bucket "$BUCKET" \
  --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true

awslocal sqs create-queue --queue-name orders-paid-dlq

# VisibilityTimeout: how long a received message stays hidden before SQS hands it out again (the retry delay).
#   5 seconds keeps the demo quick; in production it must be longer than the slowest job.
# RedrivePolicy: after 3 failed receives the message moves to the dead letter queue.
awslocal sqs create-queue --queue-name orders-paid --attributes '{
  "VisibilityTimeout": "5",
  "RedrivePolicy": "{\"deadLetterTargetArn\":\"arn:aws:sqs:'"$REGION"':'"$ACCOUNT"':orders-paid-dlq\",\"maxReceiveCount\":\"3\"}"
}'

# Least privilege: the app may touch invoice objects in one bucket and one queue, nothing else.
awslocal iam create-policy --policy-name orderflow-app --policy-document file:///infra/iam-policy.json

echo "aws-setup: done"
