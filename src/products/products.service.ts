import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Product } from './product.entity';

export type ProductInput = Pick<Product, 'name' | 'priceCents' | 'stock'>;

@Injectable()
export class ProductsService {
  constructor(@InjectRepository(Product) private readonly products: Repository<Product>) {}

  list(): Promise<Product[]> {
    return this.products.find({ order: { name: 'ASC' } });
  }

  async get(id: string): Promise<Product> {
    const product = await this.products.findOneBy({ id });
    if (!product) throw new NotFoundException('product not found');
    return product;
  }

  create(input: ProductInput): Promise<Product> {
    return this.products.save(this.products.create(input));
  }

  async update(id: string, input: Partial<ProductInput>): Promise<Product> {
    const product = await this.get(id);
    return this.products.save(Object.assign(product, input));
  }
}
