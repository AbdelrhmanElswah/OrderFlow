import { ServiceUnavailableException } from '@nestjs/common';
import { AppService } from './app.service';

describe('health', () => {
  it('is ok when the database answers', async () => {
    const service = new AppService({ query: jest.fn().mockResolvedValue([]) } as any);
    await expect(service.health()).resolves.toEqual({ status: 'ok' });
  });

  it('is 503 when the database is down', async () => {
    const service = new AppService({ query: jest.fn().mockRejectedValue(new Error('down')) } as any);
    await expect(service.health()).rejects.toThrow(ServiceUnavailableException);
  });
});
