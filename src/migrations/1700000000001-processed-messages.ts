import { MigrationInterface, QueryRunner } from 'typeorm';

export class ProcessedMessages1700000000001 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    // Which queue messages have already been handled, so a redelivery is a no-op.
    await q.query(`
      CREATE TABLE processed_messages (
        message_id text PRIMARY KEY,
        processed_at timestamptz NOT NULL DEFAULT now()
      )`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query('DROP TABLE processed_messages');
  }
}
