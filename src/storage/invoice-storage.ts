import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Global, Injectable, Module } from '@nestjs/common';
import { awsConfig } from '../aws';
import { env } from '../env';

@Injectable()
export class InvoiceStorage {
  private readonly bucket = env('INVOICE_BUCKET', 'orderflow-invoices');
  // Path-style URLs (host/bucket/key) for LocalStack; real S3 uses bucket.host, which needs DNS LocalStack lacks in Compose.
  private readonly s3 = new S3Client({ ...awsConfig(), forcePathStyle: Boolean(process.env.AWS_ENDPOINT_URL) });

  private key(orderId: string) {
    return `invoices/${orderId}.pdf`;
  }

  // Same key every time, so uploading twice for a redelivered message just overwrites the same file.
  async put(orderId: string, pdf: Buffer): Promise<void> {
    await this.s3.send(
      new PutObjectCommand({ Bucket: this.bucket, Key: this.key(orderId), Body: pdf, ContentType: 'application/pdf' }),
    );
  }

  async get(orderId: string): Promise<Buffer | null> {
    try {
      const object = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: this.key(orderId) }));
      return Buffer.from(await object.Body!.transformToByteArray());
    } catch (error) {
      if ((error as Error).name === 'NoSuchKey') return null;
      throw error;
    }
  }
}

@Global()
@Module({ providers: [InvoiceStorage], exports: [InvoiceStorage] })
export class StorageModule {}
