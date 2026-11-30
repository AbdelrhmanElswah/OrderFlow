import { ConflictException, NotFoundException } from '@nestjs/common';

export interface RequestedItem {
  productId: string;
  quantity: number;
}

export interface PricedLine extends RequestedItem {
  unitPriceCents: number;
}

interface Priceable {
  id: string;
  priceCents: number;
  stock: number;
}

// Pure so it can be unit-tested without a database.
export function priceOrder(items: RequestedItem[], products: Priceable[]) {
  const quantities = new Map<string, number>();
  for (const item of items) {
    quantities.set(item.productId, (quantities.get(item.productId) ?? 0) + item.quantity);
  }

  const byId = new Map(products.map((p) => [p.id, p]));
  const lines: PricedLine[] = [];
  let totalCents = 0;
  for (const [productId, quantity] of quantities) {
    const product = byId.get(productId);
    if (!product) throw new NotFoundException(`product ${productId} not found`);
    if (product.stock < quantity) throw new ConflictException(`insufficient stock for product ${productId}`);
    lines.push({ productId, quantity, unitPriceCents: product.priceCents });
    totalCents += product.priceCents * quantity;
  }
  return { totalCents, lines };
}
