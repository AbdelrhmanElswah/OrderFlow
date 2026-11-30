import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { env } from '../env';
import { RedisService } from '../redis/redis.service';
import { Product } from './product.entity';

export type ProductInput = Pick<Product, 'name' | 'priceCents' | 'stock'>;

const LIST_KEY = 'products:all';
const productKey = (id: string) => `product:${id}`;

@Injectable()
export class ProductsService {
  // 0 turns the cache off, which is how the before/after benchmark is taken.
  private readonly ttlSeconds = Number(env('CACHE_TTL_SECONDS', '60'));

  constructor(
    @InjectRepository(Product) private readonly products: Repository<Product>,
    private readonly redis: RedisService,
  ) {}

  // Cache-aside: read the cache, on a miss read the database and fill the cache.
  private async cached<T>(key: string, load: () => Promise<T>): Promise<T> {
    if (this.ttlSeconds <= 0) return load();
    const hit = await this.redis.safe((c) => c.get(key), null);
    if (hit) return JSON.parse(hit) as T;
    const value = await load();
    // Random jitter so keys written together do not all expire in the same instant (cache stampede).
    const ttl = this.ttlSeconds + Math.floor(Math.random() * this.ttlSeconds * 0.1);
    await this.redis.safe((c) => c.set(key, JSON.stringify(value), 'EX', ttl), null);
    return value;
  }

  // Called after anything that changes a product, including orders that change stock.
  async invalidate(ids: string[]): Promise<void> {
    await this.redis.safe((c) => c.del(LIST_KEY, ...ids.map(productKey)), 0);
  }

  private async load(id: string): Promise<Product> {
    const product = await this.products.findOneBy({ id });
    if (!product) throw new NotFoundException('product not found');
    return product;
  }

  list(): Promise<Product[]> {
    return this.cached(LIST_KEY, () => this.products.find({ order: { name: 'ASC' } }));
  }

  get(id: string): Promise<Product> {
    return this.cached(productKey(id), () => this.load(id));
  }

  async create(input: ProductInput): Promise<Product> {
    const product = await this.products.save(this.products.create(input));
    await this.invalidate([]);
    return product;
  }

  async update(id: string, input: Partial<ProductInput>): Promise<Product> {
    // Writes always start from the database, never from a cached copy.
    const product = await this.products.save(Object.assign(await this.load(id), input));
    await this.invalidate([id]);
    return product;
  }
}
