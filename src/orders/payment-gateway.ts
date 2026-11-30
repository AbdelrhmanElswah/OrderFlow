import { Injectable } from '@nestjs/common';

// Stand-in for a real payment provider. Tests replace it to simulate declines.
@Injectable()
export class PaymentGateway {
  async charge(_orderId: string, _amountCents: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
