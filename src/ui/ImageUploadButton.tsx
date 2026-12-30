/**
 * ImageUploadButton - Upload images to Tiptap editor.
 *
 * Features:
 * - Click to upload or drag-and-drop
 * - Automatic image validation and resizing
 * - Stores images in IndexedDB blob storage
 * - Inserts blob:// URLs into editor
 */

import { useEffect, useRef, useState } from 'react';
import { Image as ImageIcon } from 'lucide-react';
import { Icon } from './icons';
import { useTiptapEditor } from './TiptapEditorContext';
import { formatFileSize } from '../utils/byteSize';
import { willLandIn } from '../services/stillThere';
import { uploadProseImage, IMAGE_FILE_ACCEPT } from './proseImageUpload';
import { registerSlashUiHandler } from '../tiptap/slashCommands';
import { tip } from './TooltipLayer';

export interface ImageUploadButtonProps {
  /** Optional class name */
  className?: string;
  /** One sentence under the name in its tooltip (DSK-217). */
  description?: string | undefined;
  /** This instance opens for the matching "/" command (SlashUiHost's, DSK-219). */
  slashTarget?: boolean;
}

export function ImageUploadButton({ className, description, slashTarget = false }: ImageUploadButtonProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [isUploading, setIsUploading] = useState(false);
  const editor = useTiptapEditor();

  const handleFileSelect = async (file: File) => {
    setIsUploading(true);
    const mustStillFit = willLandIn('prose');

    try {
      // Process (validate, resize) + persist to blob storage.
      const { src, alt, wasResized, originalSize, processedSize } = await uploadProseImage(file);
      mustStillFit(`“${file.name}”`, editor);

      // Insert into editor with blob:// URL
      if (editor) {
        editor.chain().focus().setImage({ src, alt }).run();

        // Log if image was resized
        if (wasResized) {
          console.log(
            `Image resized: ${formatFileSize(originalSize)} → ${formatFileSize(processedSize)}`
          );
        }
      }
    } catch (error) {
      console.error('Failed to upload image:', error);
      alert(
        error instanceof Error
          ? error.message
          : 'Failed to upload image. Please try again.'
      );
    } finally {
      setIsUploading(false);

      // Reset input value to allow re-uploading same file
      if (inputRef.current) {
        inputRef.current.value = '';
      }
    }
  };

  const handleClick = () => {
    inputRef.current?.click();
  };

  // Let the `/image` slash command open this same file picker (the upload flow
  // lives here, not in the editor). No-op headless: nothing registered.
  // Only the slash host's instance answers "/" (DSK-219); the ribbon's button
  // keeps its own input for its own clicks.
  useEffect(
    () => (slashTarget ? registerSlashUiHandler('image', () => inputRef.current?.click()) : undefined),
    [slashTarget],
  );

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      handleFileSelect(file);
    }
  };

  return (
    <>
      <button
        type="button"
        className={`toolbar-button ${className ?? ''}`}
        onClick={handleClick}
        disabled={isUploading}
        {...tip('Upload image', undefined, description)}
        aria-label="Upload image"
      >
        {isUploading ? (
          <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
            {/* Loading spinner */}
            <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="2" opacity="0.3" />
            <path d="M8 2 A6 6 0 0 1 14 8" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <animateTransform
                attributeName="transform"
                type="rotate"
                from="0 8 8"
                to="360 8 8"
                dur="1s"
                repeatCount="indefinite"
              />
            </path>
          </svg>
        ) : (
          <Icon icon={ImageIcon} />
        )}
      </button>

      <input
        ref={inputRef}
        type="file"
        accept={IMAGE_FILE_ACCEPT}
        onChange={handleChange}
        style={{ display: 'none' }}
        aria-hidden="true"
      />
    </>
  );
}
