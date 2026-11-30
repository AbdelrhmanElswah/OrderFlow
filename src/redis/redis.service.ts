import { ConflictException, Global, Injectable, Logger, Module, OnModuleDestroy } from '@nestjs/common';
import Redis from 'ioredis';
import { randomUUID } from 'node:crypto';
import { env } from '../env';

// Delete the lock only if we still own it; a plain DEL could remove a lock another request took after ours expired.
const RELEASE_LOCK = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;

@Injectable()
export class RedisService implements OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);

  readonly client = new Redis(env('REDIS_URL'), {
    // Fail fast when Redis is down instead of hanging requests.
    maxRetriesPerRequest: 1,
    connectTimeout: 1000,
    retryStrategy: (attempt) => Math.min(attempt * 200, 2000),
  });

  constructor() {
    this.client.on('error', (error) => this.logger.warn(`redis: ${error.message}`));
  }

  // Redis is an optimisation here, never the source of truth: if it is down, callers get the fallback and carry on.
  async safe<T>(command: (client: Redis) => Promise<T>, fallback: T): Promise<T> {
    try {
      return await command(this.client);
    } catch {
      return fallback;
    }
  }

  async isUp(): Promise<boolean> {
    return (await this.safe((c) => c.ping(), null)) === 'PONG';
  }

  // Runs work only if nobody else holds the lock. The TTL frees the lock if this process dies mid-work.
  async withLock<T>(key: string, ttlMs: number, work: () => Promise<T>): Promise<T> {
    const token = randomUUID();
    // Redis down counts as acquired: the database row lock still guarantees correctness.
    const acquired = await this.safe((c) => c.set(key, token, 'PX', ttlMs, 'NX'), 'OK' as 'OK' | null);
    if (!acquired) throw new ConflictException('this operation is already in progress');
    try {
      return await work();
    } finally {
      await this.safe((c) => c.eval(RELEASE_LOCK, 1, key, token), null);
    }
  }

  onModuleDestroy() {
    this.client.disconnect();
  }
}

@Global()
@Module({ providers: [RedisService], exports: [RedisService] })
export class RedisModule {}
