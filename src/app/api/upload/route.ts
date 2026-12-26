/**
 * Image Upload API Route
 *
 * POST /api/upload - Upload images to Vercel Blob Storage
 *
 * Accepts multipart/form-data with image files and returns CDN URLs.
 * Used by RecipeUploadWizard for client-side image uploads.
 *
 * Authentication: Requires a signed-in session
 * File constraints:
 * - Max size: 5MB per image
 * - Allowed types: image/jpeg, image/png, image/webp, checked from the content too
 * Limits per user (jk-T0e): `MEMBER_LIMITS['image-upload']`
 */

import { put } from '@vercel/blob';
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { reserveMemberUsage } from '@/lib/rate-limit/member-limits';
import { refusalResponse } from '@/lib/rate-limit/refusal';
import { getSessionUserId } from '@/lib/session-user';
import {
  IMAGE_EXTENSIONS,
  type ImageType,
  readBodyWithin,
  sniffImageType,
} from '@/lib/uploads/image-body';

// Configuration
const MAX_FILE_SIZE = 5 * 1024 * 1024; // 5MB
/** The file plus room for the multipart boundaries and headers. */
const MAX_BODY_SIZE = MAX_FILE_SIZE + 64 * 1024;
const ALLOWED_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const BLOB_FOLDER = 'recipe-images';

/**
 * Generate unique filename with timestamp and random string
 */
function generateUniqueFilename(type: ImageType): string {
  const timestamp = Date.now();
  const randomString = Math.random().toString(36).substring(2, 8);
  return `${timestamp}-${randomString}.${IMAGE_EXTENSIONS[type]}`;
}

/**
 * Validate file size and type
 */
function validateFile(file: File): { valid: boolean; error?: string } {
  // Check file size
  if (file.size > MAX_FILE_SIZE) {
    return {
      valid: false,
      error: `File size exceeds 5MB limit. File size: ${(file.size / 1024 / 1024).toFixed(2)}MB`,
    };
  }

  // Check file type
  if (!ALLOWED_MIME_TYPES.includes(file.type)) {
    return {
      valid: false,
      error: `Unsupported file type: ${file.type}. Allowed types: ${ALLOWED_MIME_TYPES.join(', ')}`,
    };
  }

  return { valid: true };
}

/**
 * POST /api/upload
 *
 * Upload an image file to Vercel Blob Storage
 *
 * Request: multipart/form-data with 'file' field
 * Response: { success: true, url: string } or { success: false, error: string }
 *
 * Errors:
 * - 401: Not authenticated
 * - 400: No file provided
 * - 413: File too large (>5MB)
 * - 415: Unsupported declared type, or content that is not one of the allowed types
 * - 429: Upload limit reached (Retry-After)
 * - 503: The upload limit could not be checked
 * - 500: Upload failure
 */
export async function POST(request: NextRequest) {
  try {
    // Step 1: Check authentication
    const userId = await getSessionUserId();

    if (!userId) {
      return NextResponse.json(
        { success: false, error: 'Unauthorized. Please sign in to upload images.' },
        { status: 401 }
      );
    }

    // Step 2: Parse multipart form data, reading no more than the size limit
    const body = await readBodyWithin(request, MAX_BODY_SIZE);
    if (!body) {
      return NextResponse.json(
        { success: false, error: 'File size exceeds 5MB limit.' },
        { status: 413 }
      );
    }
    const formData = await new Response(body, {
      headers: { 'Content-Type': request.headers.get('content-type') ?? '' },
    })
      .formData()
      .catch(() => null);
    const file = formData?.get('file');

    if (!file || typeof file === 'string') {
      return NextResponse.json(
        { success: false, error: 'No file provided. Please include a file in the request.' },
        { status: 400 }
      );
    }

    // Step 3: Validate file
    const validation = validateFile(file);
    if (!validation.valid) {
      const statusCode = file.size > MAX_FILE_SIZE ? 413 : 415;
      return NextResponse.json({ success: false, error: validation.error }, { status: statusCode });
    }

    // Step 4: Convert File to Buffer
    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    // The content decides the stored type: browsers take `file.type` from the file name.
    const contentType = sniffImageType(buffer);
    if (!contentType) {
      return NextResponse.json(
        { success: false, error: 'This file is not a JPEG, PNG or WebP image.' },
        { status: 415 }
      );
    }

    // jk-T0e: counted before the store, by the session's user id.
    const usage = await reserveMemberUsage('image-upload', userId, { bytes: buffer.byteLength });
    if (usage.refusal) return refusalResponse(usage.refusal);

    // Step 5: Generate unique filename
    const filename = generateUniqueFilename(contentType);
    const blobPath = `${BLOB_FOLDER}/${filename}`;

    // Step 6: Upload to Vercel Blob
    let blob: Awaited<ReturnType<typeof put>>;
    try {
      blob = await put(blobPath, buffer, { access: 'public', contentType });
    } catch (error) {
      await usage.release(); // nothing was stored
      throw error;
    }

    // Step 7: Return success response
    return NextResponse.json(
      {
        success: true,
        url: blob.url,
      },
      { status: 200 }
    );
  } catch (error: unknown) {
    console.error('Image upload error:', error);

    // Handle specific Vercel Blob errors
    if (error instanceof Error && error.message?.includes('blob')) {
      return NextResponse.json(
        {
          success: false,
          error: 'Failed to upload to storage. Please try again.',
        },
        { status: 500 }
      );
    }

    // Generic error response
    return NextResponse.json(
      {
        success: false,
        error: 'Internal server error. Please try again later.',
      },
      { status: 500 }
    );
  }
}
