/**
 * @fileoverview AWS S3 Storage Adapter for Greenhouse Automation.
 *
 * Implements S3 uploads and URL generation for:
 * - web_proofs: Application submission success screenshots
 * - failed_proofs: Submission failure / DOM error screenshots
 * - email_proofs: Zoho OTP & confirmation email screenshots
 * - csv_uploads: Ingestion job CSV files
 * - resumes: Cached candidate PDF resumes
 */

import { S3Client, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { Readable } from 'stream';
import config from '../config/env.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('S3Storage');

let s3ClientInstance: S3Client | null = null;

export function isS3Configured(): boolean {
  return Boolean(config.AWS_S3_BUCKET && config.AWS_S3_BUCKET.trim().length > 0);
}

export function getS3Client(): S3Client | null {
  if (!isS3Configured()) return null;
  if (!s3ClientInstance) {
    s3ClientInstance = new S3Client({
      region: config.AWS_REGION || 'us-east-1',
      ...(config.AWS_ACCESS_KEY_ID && config.AWS_SECRET_ACCESS_KEY
        ? {
            credentials: {
              accessKeyId: config.AWS_ACCESS_KEY_ID,
              secretAccessKey: config.AWS_SECRET_ACCESS_KEY,
            },
          }
        : {}),
    });
  }
  return s3ClientInstance;
}

/**
 * Builds standard prefixed S3 object key: greenhouse/<folder>/<filename>
 */
export function buildS3ObjectKey(folder: string, filename: string): string {
  const prefix = (config.AWS_S3_PREFIX || 'greenhouse').trim();
  const cleanFolder = folder.replace(/^\/+|\/+$/g, '');
  const cleanFilename = filename.replace(/^\/+/, '');
  return `${prefix}/${cleanFolder}/${cleanFilename}`.replace(/\/+/g, '/');
}

/**
 * Generates public S3 URL for a given key.
 */
export function getPublicS3Url(key: string): string {
  const bucket = config.AWS_S3_BUCKET || '';
  const region = config.AWS_REGION || 'us-east-1';
  return `https://${bucket}.s3.${region}.amazonaws.com/${key}`;
}

/**
 * Uploads a file buffer directly to AWS S3.
 */
export async function uploadToS3(
  folder: 'web_proofs' | 'failed_proofs' | 'email_proofs' | 'csv_uploads' | 'resumes',
  filename: string,
  buffer: Buffer,
  contentType = 'image/png'
): Promise<string | null> {
  const client = getS3Client();
  const bucket = config.AWS_S3_BUCKET;
  if (!client || !bucket) return null;

  const key = buildS3ObjectKey(folder, filename);

  try {
    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: buffer,
        ContentType: contentType,
      })
    );

    const publicUrl = getPublicS3Url(key);
    log.info(`[S3Storage] ✅ Uploaded ${key} to bucket ${bucket}`);
    return publicUrl;
  } catch (err: any) {
    log.warn(`[S3Storage] ⚠️ Upload failed for ${key}: ${err.message}`);
    return null;
  }
}

/**
 * Downloads an object buffer from AWS S3.
 */
export async function downloadFromS3(key: string): Promise<Buffer | null> {
  const client = getS3Client();
  const bucket = config.AWS_S3_BUCKET;
  if (!client || !bucket) return null;

  try {
    const res = await client.send(
      new GetObjectCommand({
        Bucket: bucket,
        Key: key,
      })
    );

    if (!res.Body) return null;

    const stream = res.Body as Readable;
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  } catch (err: any) {
    log.warn(`[S3Storage] ⚠️ Download failed for ${key}: ${err.message}`);
    return null;
  }
}
