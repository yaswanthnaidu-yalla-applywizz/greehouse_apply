/**
 * @fileoverview AWS S3 Storage Adapter for Greenhouse Automation.
 *
 * Implements private S3 uploads, downloads, listing, moving, deleting,
 * and presigned URL generation for gh_-prefixed folders under AWS_S3_PREFIX:
 * - gh_web_proofs: Application submission success screenshots
 * - gh_failed_proofs: Submission failure / DOM error screenshots
 * - gh_email_proofs: Zoho OTP & confirmation email screenshots
 * - gh_dry_run_proofs: Dry-run form fill screenshots
 * - gh_csv_uploads: Ingestion job CSV files
 * - gh_resumes: Cached candidate PDF resumes & operator uploads
 */

import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  CopyObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Readable } from 'stream';
import config from '../config/env.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('S3Storage');

export type S3Folder =
  | 'gh_web_proofs'
  | 'gh_failed_proofs'
  | 'gh_email_proofs'
  | 'gh_dry_run_proofs'
  | 'gh_csv_uploads'
  | 'gh_resumes';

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
 * Normalizes any legacy Supabase bucket name or folder alias to its gh_-prefixed S3 folder.
 */
export function bucketToS3Folder(bucketOrFolder: string): S3Folder {
  const clean = (bucketOrFolder || '').trim().toLowerCase();
  if (clean === 'proofs_failed' || clean === 'gh_proofs_failed' || clean === 'failed_proofs' || clean === 'gh_failed_proofs') {
    return 'gh_failed_proofs';
  }
  if (clean === 'proofs_mail' || clean === 'gh_proofs_mail' || clean === 'email_proofs' || clean === 'gh_email_proofs') {
    return 'gh_email_proofs';
  }
  if (clean === 'proofs_dry_run' || clean === 'gh_proofs_dry_run' || clean === 'dry_run_proofs' || clean === 'gh_dry_run_proofs') {
    return 'gh_dry_run_proofs';
  }
  if (clean === 'csv_uploads' || clean === 'gh_csv_uploads') {
    return 'gh_csv_uploads';
  }
  if (clean === 'resumes' || clean === 'gh_resumes') {
    return 'gh_resumes';
  }
  return 'gh_web_proofs';
}

/**
 * Builds standard prefixed S3 object key: <AWS_S3_PREFIX>/<gh_folder>/<filename>
 */
export function buildS3ObjectKey(folder: string, filename: string): string {
  const prefix = (config.AWS_S3_PREFIX || 'greenhouse').trim().replace(/^\/+|\/+$/g, '');
  const ghFolder = bucketToS3Folder(folder);
  const cleanFilename = filename.replace(/^\/+/, '');
  return `${prefix}/${ghFolder}/${cleanFilename}`.replace(/\/+/g, '/');
}

/**
 * Generates a temporary presigned GET URL for a private S3 object.
 */
export async function getPresignedS3Url(key: string, expiresIn = 3600): Promise<string | null> {
  const client = getS3Client();
  const bucket = config.AWS_S3_BUCKET;
  if (!client || !bucket) return null;

  try {
    return await getSignedUrl(
      client,
      new GetObjectCommand({ Bucket: bucket, Key: key }),
      { expiresIn }
    );
  } catch (err: any) {
    log.warn(`[S3Storage] ⚠️ Presign failed for ${key}: ${err.message}`);
    return null;
  }
}

/**
 * Uploads a buffer to an exact S3 object key.
 */
export async function uploadToS3Key(
  key: string,
  buffer: Buffer,
  contentType = 'application/octet-stream'
): Promise<boolean> {
  const client = getS3Client();
  const bucket = config.AWS_S3_BUCKET;
  if (!client || !bucket) return false;

  try {
    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: buffer,
        ContentType: contentType,
      })
    );
    return true;
  } catch (err: any) {
    log.warn(`[S3Storage] ⚠️ Upload failed for ${key}: ${err.message}`);
    return false;
  }
}

/**
 * Uploads a file buffer directly to private AWS S3 and returns a presigned URL.
 */
export async function uploadToS3(
  folder: S3Folder | 'web_proofs' | 'failed_proofs' | 'email_proofs' | 'dry_run_proofs' | 'csv_uploads' | 'resumes',
  filename: string,
  buffer: Buffer,
  contentType = 'image/png',
  expiresIn = 86400
): Promise<string | null> {
  const key = buildS3ObjectKey(folder, filename);
  const ok = await uploadToS3Key(key, buffer, contentType);
  if (!ok) return null;

  const presignedUrl = await getPresignedS3Url(key, expiresIn);
  log.info(`[S3Storage] ✅ Uploaded ${key} to private bucket ${config.AWS_S3_BUCKET}`);
  return presignedUrl;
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

/**
 * Checks whether an object exists in S3 (used for idempotent migrations).
 */
export async function headS3Object(key: string): Promise<boolean> {
  const client = getS3Client();
  const bucket = config.AWS_S3_BUCKET;
  if (!client || !bucket) return false;
  try {
    await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return true;
  } catch {
    return false;
  }
}

/**
 * Checks whether the configured S3 bucket is reachable.
 */
export async function headS3Bucket(): Promise<boolean> {
  const client = getS3Client();
  const bucket = config.AWS_S3_BUCKET;
  if (!client || !bucket) return false;
  try {
    await client.send(new HeadBucketCommand({ Bucket: bucket }));
    return true;
  } catch (err: any) {
    log.warn(`[S3Storage] ⚠️ Bucket health check failed for ${bucket}: ${err.message}`);
    return false;
  }
}

export interface S3ListedObject {
  key: string;
  name: string;
  size: number;
  lastModified?: Date;
}

/**
 * Lists objects under a prefix (e.g. buildS3ObjectKey('gh_csv_uploads', '')).
 */
export async function listS3Objects(
  prefix: string,
  maxKeys = 1000
): Promise<S3ListedObject[]> {
  const client = getS3Client();
  const bucket = config.AWS_S3_BUCKET;
  if (!client || !bucket) return [];

  const cleanPrefix = prefix.replace(/^\/+/, '');
  const results: S3ListedObject[] = [];
  let continuationToken: string | undefined;

  try {
    do {
      const res = await client.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: cleanPrefix,
          MaxKeys: Math.min(maxKeys - results.length, 1000),
          ContinuationToken: continuationToken,
        })
      );
      for (const item of res.Contents || []) {
        if (!item.Key) continue;
        const name = item.Key.slice(cleanPrefix.length).replace(/^\/+/, '');
        if (!name || name.endsWith('/')) continue;
        results.push({
          key: item.Key,
          name,
          size: item.Size || 0,
          lastModified: item.LastModified,
        });
      }
      continuationToken = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (continuationToken && results.length < maxKeys);
  } catch (err: any) {
    log.warn(`[S3Storage] ⚠️ List failed for prefix ${cleanPrefix}: ${err.message}`);
  }

  return results;
}

/**
 * Moves an S3 object from sourceKey to destKey (CopyObject + DeleteObject).
 */
export async function moveS3Object(sourceKey: string, destKey: string): Promise<boolean> {
  const client = getS3Client();
  const bucket = config.AWS_S3_BUCKET;
  if (!client || !bucket) return false;

  try {
    await client.send(
      new CopyObjectCommand({
        Bucket: bucket,
        CopySource: `${bucket}/${sourceKey}`,
        Key: destKey,
      })
    );
    await client.send(
      new DeleteObjectCommand({
        Bucket: bucket,
        Key: sourceKey,
      })
    );
    return true;
  } catch (err: any) {
    log.warn(`[S3Storage] ⚠️ Move failed ${sourceKey} -> ${destKey}: ${err.message}`);
    return false;
  }
}

/**
 * Deletes up to N objects from S3 in batches of 1000.
 */
export async function deleteS3Objects(keys: string[]): Promise<number> {
  const client = getS3Client();
  const bucket = config.AWS_S3_BUCKET;
  if (!client || !bucket || keys.length === 0) return 0;

  let deleted = 0;
  for (let i = 0; i < keys.length; i += 1000) {
    const batch = keys.slice(i, i + 1000);
    try {
      await client.send(
        new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: { Objects: batch.map((Key) => ({ Key })) },
        })
      );
      deleted += batch.length;
    } catch (err: any) {
      log.warn(`[S3Storage] ⚠️ Delete batch failed: ${err.message}`);
    }
  }
  return deleted;
}
