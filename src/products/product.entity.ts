import { Column, Entity, PrimaryGeneratedColumn } from 'typeorm';

@Entity('products')
export class Product {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'text' })
  name: string;

  // Money is stored as integer cents; floats lose pennies.
  @Column({ type: 'integer', name: 'price_cents' })
  priceCents: number;

  @Column({ type: 'integer' })
  stock: number;
}
