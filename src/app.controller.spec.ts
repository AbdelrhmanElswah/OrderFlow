import { ServiceUnavailableException } from '@nestjs/common';
import { AppService } from './app.service';

describe('health', () => {
  const db = (query: jest.Mock) => ({ query }) as any;
  const redis = (up: boolean) => ({ isUp: jest.fn().mockResolvedValue(up) }) as any;

  it('is ok when the database answers', async () => {
    const service = new AppService(db(jest.fn().mockResolvedValue([])), redis(true));
    await expect(service.health()).resolves.toEqual({ status: 'ok', redis: 'up' });
  });

  it('stays ok when only Redis is down', async () => {
    const service = new AppService(db(jest.fn().mockResolvedValue([])), redis(false));
    await expect(service.health()).resolves.toEqual({ status: 'ok', redis: 'down' });
  });

  it('is 503 when the database is down', async () => {
    const service = new AppService(db(jest.fn().mockRejectedValue(new Error('down'))), redis(true));
    await expect(service.health()).rejects.toThrow(ServiceUnavailableException);
  });
});
