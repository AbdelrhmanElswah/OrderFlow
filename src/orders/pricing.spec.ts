import { ConflictException, NotFoundException } from '@nestjs/common';
import { priceOrder } from './pricing';

const products = [
  { id: 'a', priceCents: 1000, stock: 5 },
  { id: 'b', priceCents: 250, stock: 1 },
];

describe('priceOrder', () => {
  it('totals price times quantity across products', () => {
    const result = priceOrder(
      [
        { productId: 'a', quantity: 2 },
        { productId: 'b', quantity: 1 },
      ],
      products,
    );
    expect(result.totalCents).toBe(2250);
    expect(result.lines).toEqual([
      { productId: 'a', quantity: 2, unitPriceCents: 1000 },
      { productId: 'b', quantity: 1, unitPriceCents: 250 },
    ]);
  });

  it('merges repeated lines for the same product', () => {
    const result = priceOrder(
      [
        { productId: 'a', quantity: 2 },
        { productId: 'a', quantity: 3 },
      ],
      products,
    );
    expect(result.lines).toEqual([{ productId: 'a', quantity: 5, unitPriceCents: 1000 }]);
    expect(result.totalCents).toBe(5000);
  });

  it('rejects an unknown product', () => {
    expect(() => priceOrder([{ productId: 'missing', quantity: 1 }], products)).toThrow(NotFoundException);
  });

  it('rejects a quantity above stock', () => {
    expect(() => priceOrder([{ productId: 'b', quantity: 2 }], products)).toThrow(ConflictException);
  });

  it('checks stock against the merged quantity, not each line', () => {
    const items = [
      { productId: 'a', quantity: 3 },
      { productId: 'a', quantity: 3 },
    ];
    expect(() => priceOrder(items, products)).toThrow(ConflictException);
  });
});
