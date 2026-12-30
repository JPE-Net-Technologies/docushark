/**
 * FileReplaceService — handles replacing the content of an existing FileShape
 * while preserving its geometry (position, size, rotation).
 */

import type { FileShape, FileCategory } from '../shapes/Shape';
import { isFile } from '../shapes/Shape';
import { blobStorage } from '../storage/BlobStorage';
import { evictBlob } from '../storage/blobResolver';
import { uploadRejectionReason } from '../storage/uploadLimits';
import { mustStillBeEditable } from '../store/documentRegistry';
import { useDocumentStore } from '../store/documentStore';
import { useHistoryStore } from '../store/historyStore';
import { useNotificationStore } from '../store/notificationStore';
import {
  detectFileCategory,
  getMimeType,
  sanitizeFileName,
  validateFileForEmbed,
} from '../utils/fileUtils';
import { generateThumbnail, type ThumbnailResult } from './ThumbnailGenerator';
import { validateFileIntegrity } from './FileIntegrityValidator';
import { canImportIntoDocument } from './FileImportService';
import { MOVED_ON, samePage } from './stillThere';

export interface ReplaceResult {
  success: boolean;
  error?: string | undefined;
  /** The new blob reference if successful */
  newBlobRef?: string | undefined;
}

/**
 * Replace the file content of a FileShape while preserving its geometry.
 *
 * This function:
 * 1. Validates the new file
 * 2. Stores the new blob
 * 3. Generates a thumbnail (best-effort)
 * 4. Updates the shape with new file metadata
 * 5. The old blob will be garbage collected if orphaned
 *
 * @param shapeId - The ID of the FileShape to update
 * @param newFile - The replacement file
 * @returns Result indicating success or failure
 */
export async function replaceFileContents(
  shapeId: string,
  newFile: File
): Promise<ReplaceResult> {
  // The read-only gate, here for every surface that replaces or re-uploads (the
  // file viewer, the canvas menu, the Properties panel), including one that was
  // open before the document turned read-only. It says why.
  if (!canImportIntoDocument()) return { success: false, error: 'The document is read-only' };
  const shapes = useDocumentStore.getState().shapes;
  const shape = shapes[shapeId];

  // Validate shape exists and is a FileShape
  if (!shape) {
    return { success: false, error: 'Shape not found' };
  }
  if (!isFile(shape)) {
    return { success: false, error: 'Shape is not a file shape' };
  }
  const oldBlobRef = shape.blobRef;
  // Storing the file and drawing its preview take a while.
  const isHere = samePage('canvas');

  const sanitizedName = sanitizeFileName(newFile.name);

  // Validate file
  const validationError = validateFileForEmbed(newFile);
  if (validationError !== null) {
    return { success: false, error: validationError };
  }

  // Size ceiling + quota, the same gate every user-pick path uses (JP-496).
  const rejection = await uploadRejectionReason(newFile);
  if (rejection !== null) {
    return { success: false, error: rejection };
  }

  try {
    // Determine MIME type
    const extensionMime = getMimeType(newFile.name);
    const mimeType =
      extensionMime !== 'application/octet-stream'
        ? extensionMime
        : newFile.type || extensionMime;
    const fileCategory: FileCategory = detectFileCategory(mimeType, sanitizedName);

    // Validate file integrity (detect corrupt files early)
    const integrityResult = await validateFileIntegrity(
      new Blob([newFile], { type: mimeType }),
      fileCategory,
      mimeType
    );
    if (!integrityResult.valid) {
      return {
        success: false,
        error: integrityResult.error ?? 'File appears to be corrupt',
      };
    }

    // Store the new blob
    const newBlobRef = await blobStorage.saveBlob(
      new Blob([newFile], { type: mimeType }),
      sanitizedName
    );

    // Generate thumbnail (best-effort)
    let thumbnail: ThumbnailResult | null = null;
    try {
      thumbnail = await generateThumbnail(
        new Blob([newFile], { type: mimeType }),
        mimeType,
        sanitizedName
      );
    } catch {
      // Thumbnail failure is non-fatal
    }

    // Prepare update payload — preserve geometry
    const update: Partial<FileShape> = {
      blobRef: newBlobRef,
      fileName: sanitizedName,
      mimeType,
      fileSize: newFile.size,
      fileCategory,
    };

    // Update preview if thumbnail was generated
    if (thumbnail) {
      update.preview = {
        thumbnail: thumbnail.thumbnail,
        ...(thumbnail.pageCount !== undefined && { pageCount: thumbnail.pageCount }),
        ...(thumbnail.dimensions !== undefined && { dimensions: thumbnail.dimensions }),
      };
    }

    if (!isHere()) throw new Error(MOVED_ON);
    mustStillBeEditable();
    if (!useDocumentStore.getState().shapes[shapeId]) throw new Error('it was deleted meanwhile');

    // Update the shape
    useHistoryStore.getState().push('Replace file');
    useDocumentStore.getState().updateShape(shapeId, update);

    // Drop the replaced content's cached object URL so nothing keeps serving
    // stale bytes. IndexedDB lifecycle stays with BlobGarbageCollector (the
    // old blob may still be referenced by other shapes).
    if (oldBlobRef && oldBlobRef !== newBlobRef) {
      evictBlob(oldBlobRef);
    }

    useNotificationStore.getState().success(`Replaced file with ${sanitizedName}`);

    return { success: true, newBlobRef };
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    useNotificationStore.getState().error(`Failed to replace file: ${errorMessage}`);
    return { success: false, error: errorMessage };
  }
}

/**
 * Re-upload a file to recover a missing blob reference.
 *
 * Similar to replace, but specifically for recovery scenarios where
 * the original blob was lost (e.g., storage corruption, sync issues).
 *
 * @param shapeId - The ID of the FileShape to recover
 * @param file - The file to upload
 * @returns Result indicating success or failure
 */
export async function reuploadMissingBlob(
  shapeId: string,
  file: File
): Promise<ReplaceResult> {
  // Reuse the replace logic - it handles all the validation and updates
  const result = await replaceFileContents(shapeId, file);

  if (result.success) {
    useNotificationStore.getState().success('File recovered successfully');
  }

  return result;
}
