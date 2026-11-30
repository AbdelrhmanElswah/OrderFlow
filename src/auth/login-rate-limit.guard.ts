import { CanActivate, ExecutionContext, HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { RedisService } from '../redis/redis.service';

export const LOGIN_LIMIT = 5;
const WINDOW_SECONDS = 60;

// Fixed-window counter: at most LOGIN_LIMIT login attempts per IP per minute.
@Injectable()
export class LoginRateLimitGuard implements CanActivate {
  constructor(private readonly redis: RedisService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    // shortcut: req.ip is the proxy's address behind a load balancer, set Express "trust proxy" when deploying behind one.
    const key = `ratelimit:login:${context.switchToHttp().getRequest().ip}`;
    // SET NX + INCR in one transaction, so the counter can never exist without an expiry.
    // Fails open (count 0) when Redis is down: logins keep working, without the limit.
    const count = await this.redis.safe(async (c) => {
      const replies = await c.multi().set(key, 0, 'EX', WINDOW_SECONDS, 'NX').incr(key).exec();
      return Number(replies?.[1]?.[1] ?? 0);
    }, 0);
    if (count > LOGIN_LIMIT) {
      throw new HttpException('too many login attempts, try again in a minute', HttpStatus.TOO_MANY_REQUESTS);
    }
    return true;
  }
}
