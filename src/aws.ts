import { env } from './env';

// The only thing that differs between LocalStack and real AWS is configuration:
//   AWS_ENDPOINT_URL  set for LocalStack, unset on AWS
//   credentials       fake keys in env for LocalStack; on AWS an IAM role supplies them and no keys exist anywhere
// The SDK finds credentials by itself (env vars, then the instance/task role), so none are passed here.
export const awsConfig = () => ({
  region: env('AWS_REGION', 'us-east-1'),
  endpoint: process.env.AWS_ENDPOINT_URL || undefined,
});
