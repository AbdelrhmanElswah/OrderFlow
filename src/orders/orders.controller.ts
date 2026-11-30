import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsInt, IsUUID, Max, Min, ValidateNested } from 'class-validator';
import { AuthGuard, UserId } from '../auth/auth.guard';
import { InvoiceStorage } from '../storage/invoice-storage';
import { OrdersService } from './orders.service';

class OrderItemDto {
  @IsUUID()
  productId: string;

  @IsInt()
  @Min(1)
  @Max(1000)
  quantity: number;
}

class CreateOrderDto {
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => OrderItemDto)
  items: OrderItemDto[];
}

@Controller('orders')
@UseGuards(AuthGuard)
export class OrdersController {
  constructor(
    private readonly orders: OrdersService,
    private readonly invoices: InvoiceStorage,
  ) {}

  @Post()
  create(
    @UserId() userId: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: CreateOrderDto,
  ) {
    if (!idempotencyKey || idempotencyKey.length > 200) {
      throw new BadRequestException('Idempotency-Key header is required (max 200 characters)');
    }
    return this.orders.create(userId, idempotencyKey, body.items);
  }

  @Get(':id')
  get(@UserId() userId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.orders.get(userId, id);
  }

  @Post(':id/pay')
  @HttpCode(200)
  pay(@UserId() userId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.orders.pay(userId, id);
  }

  // The bucket is private. The API checks that the order belongs to the caller, then streams the file.
  @Get(':id/invoice')
  async invoice(@UserId() userId: string, @Param('id', ParseUUIDPipe) id: string) {
    await this.orders.get(userId, id); // 404 for orders that are missing or belong to someone else
    const pdf = await this.invoices.get(id);
    if (!pdf) throw new NotFoundException('invoice is not ready yet');
    return new StreamableFile(pdf, {
      type: 'application/pdf',
      disposition: `attachment; filename="invoice-${id}.pdf"`,
    });
  }
}
