/**
 * File utility functions for embedded file shapes.
 *
 * Provides MIME type detection, file categorization, size formatting,
 * and icon mapping for the file embedding system.
 */

/**
 * File category for viewer dispatch. Single source of truth — Shape.ts
 * re-exports this type for shape consumers.
 */
export type FileCategory =
  | 'pdf'
  | 'spreadsheet'
  | 'image'
  | 'audio'
  | 'video'
  | 'text'
  | 'generic';

/**
 * Detect the file category from MIME type and filename.
 * Used to determine which viewer to use and which icon to display.
 */
export function detectFileCategory(mimeType: string, fileName: string): FileCategory {
  const mime = mimeType.toLowerCase();
  const ext = fileName.split('.').pop()?.toLowerCase() ?? '';

  // PDF
  if (mime === 'application/pdf' || ext === 'pdf') return 'pdf';

  // Spreadsheets
  if (
    mime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
    mime === 'application/vnd.ms-excel' ||
    mime === 'application/vnd.oasis.opendocument.spreadsheet' ||
    mime === 'text/csv' ||
    ['xlsx', 'xls', 'ods', 'csv', 'tsv'].includes(ext)
  ) return 'spreadsheet';

  // Images
  if (
    mime.startsWith('image/') ||
    ['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'avif', 'bmp', 'ico', 'tiff', 'tif'].includes(ext)
  ) return 'image';

  // Audio / video (playback support depends on platform codecs — the viewers
  // fall back to a download prompt when the media element can't decode)
  if (
    mime.startsWith('audio/') ||
    ['mp3', 'wav', 'ogg', 'oga', 'm4a', 'flac', 'aac', 'opus'].includes(ext)
  ) return 'audio';
  if (
    mime.startsWith('video/') ||
    ['mp4', 'webm', 'mov', 'mkv', 'm4v', 'avi'].includes(ext)
  ) return 'video';

  // Text/code files
  if (
    mime.startsWith('text/') ||
    mime === 'application/json' ||
    mime === 'application/xml' ||
    mime === 'application/javascript' ||
    mime === 'application/typescript' ||
    mime === 'application/x-yaml' ||
    mime === 'application/toml' ||
    [
      'txt', 'md', 'markdown', 'json', 'xml', 'yaml', 'yml', 'toml',
      'js', 'ts', 'jsx', 'tsx', 'css', 'scss', 'less', 'html', 'htm',
      'py', 'rb', 'rs', 'go', 'java', 'kt', 'swift', 'c', 'cpp', 'h', 'hpp',
      'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'cmd',
      'sql', 'graphql', 'gql', 'proto',
      'env', 'ini', 'cfg', 'conf', 'config',
      'log', 'diff', 'patch',
      'dockerfile', 'makefile', 'cmake',
    ].includes(ext)
  ) return 'text';

  return 'generic';
}

/**
 * Category to dispatch a viewer for. Files imported before audio/video became
 * distinct categories are stored as 'generic'; upgrade them at view time from
 * the stored MIME so older documents start playing without a doc migration.
 */
export function resolveViewerCategory(category: FileCategory, mimeType: string): FileCategory {
  if (category !== 'generic') return category;
  const mime = mimeType.toLowerCase();
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('video/')) return 'video';
  return category;
}

/**
 * Guess MIME type from filename extension.
 * Returns 'application/octet-stream' for unknown types.
 */
export function getMimeType(fileName: string): string {
  const ext = fileName.split('.').pop()?.toLowerCase() ?? '';

  const mimeMap: Record<string, string> = {
    // Documents
    pdf: 'application/pdf',
    // Spreadsheets
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    xls: 'application/vnd.ms-excel',
    ods: 'application/vnd.oasis.opendocument.spreadsheet',
    csv: 'text/csv',
    tsv: 'text/tab-separated-values',
    // Images
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    svg: 'image/svg+xml',
    webp: 'image/webp',
    avif: 'image/avif',
    bmp: 'image/bmp',
    ico: 'image/x-icon',
    tiff: 'image/tiff',
    tif: 'image/tiff',
    // Text
    txt: 'text/plain',
    md: 'text/markdown',
    json: 'application/json',
    xml: 'application/xml',
    yaml: 'application/x-yaml',
    yml: 'application/x-yaml',
    toml: 'application/toml',
    html: 'text/html',
    htm: 'text/html',
    css: 'text/css',
    js: 'application/javascript',
    ts: 'application/typescript',
    jsx: 'application/javascript',
    tsx: 'application/typescript',
    py: 'text/x-python',
    rb: 'text/x-ruby',
    rs: 'text/x-rust',
    go: 'text/x-go',
    java: 'text/x-java',
    sh: 'text/x-shellscript',
    sql: 'text/x-sql',
    log: 'text/plain',
    // Archives
    zip: 'application/zip',
    gz: 'application/gzip',
    tar: 'application/x-tar',
    '7z': 'application/x-7z-compressed',
    rar: 'application/x-rar-compressed',
    // Media
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    mp4: 'video/mp4',
    webm: 'video/webm',
  };

  return mimeMap[ext] ?? 'application/octet-stream';
}

/**
 * Check whether a specialized viewer exists for this MIME type.
 */
export function isPreviewableFile(mimeType: string): boolean {
  const category = detectFileCategory(mimeType, '');
  return category !== 'generic';
}

/** Maximum file size for embedded files (50MB) */
export const MAX_EMBEDDED_FILE_SIZE = 50 * 1024 * 1024;

/**
 * Validate a file for embedding. Returns an error message string, or null if valid.
 */
export function validateFileForEmbed(file: File): string | null {
  if (file.size === 0) {
    return 'File is empty (0 bytes)';
  }
  if (file.size > MAX_EMBEDDED_FILE_SIZE) {
    const sizeMB = (file.size / (1024 * 1024)).toFixed(1);
    return `File too large: ${sizeMB} MB. Maximum size is ${MAX_EMBEDDED_FILE_SIZE / (1024 * 1024)} MB`;
  }
  return null;
}

/**
 * Sanitize a filename for safe display and storage.
 * Removes path separators, trims whitespace, limits length.
 */
export function sanitizeFileName(name: string): string {
  let sanitized = name
    .replace(/[\\/]/g, '') // Remove path separators
    .replace(/[<>:"|?*\x00-\x1f]/g, '') // Remove invalid filename chars
    .trim();

  if (sanitized.length > 200) {
    const ext = sanitized.lastIndexOf('.');
    if (ext > 0 && sanitized.length - ext <= 10) {
      // Preserve extension
      const extension = sanitized.slice(ext);
      sanitized = sanitized.slice(0, 200 - extension.length) + extension;
    } else {
      sanitized = sanitized.slice(0, 200);
    }
  }

  return sanitized || 'Untitled';
}

/**
 * Shorten a filename for a tight display slot, keeping the **extension**.
 *
 * Plain CSS ellipsis truncates the tail, which throws away the single most
 * informative part of a filename — `quarterly-report-final-v3.pdf` becomes
 * `quarterly-repo…`, and the reader can no longer tell a PDF from a ZIP. This
 * truncates the stem instead: `quarterly-report-final-….pdf`.
 *
 * Uses the same "is that really an extension" heuristic as `sanitizeFileName`
 * (a dot that isn't leading, within 10 chars of the end) so the two agree about
 * what a filename's parts are.
 */
export function truncateFileNameForDisplay(name: string, maxLength = 28): string {
  if (name.length <= maxLength) return name;

  const dot = name.lastIndexOf('.');
  const hasExt = dot > 0 && name.length - dot <= 10;
  const ext = hasExt ? name.slice(dot) : '';

  // No room for a stem worth reading — fall back to a tail cut rather than
  // returning something that is almost entirely extension.
  if (ext.length + 2 >= maxLength) return `${name.slice(0, maxLength - 1)}…`;

  const stem = hasExt ? name.slice(0, dot) : name;
  const keep = maxLength - ext.length - 1; // -1 for the ellipsis
  return `${stem.slice(0, keep)}…${ext}`;
}

/**
 * Best-effort MIME sniff from leading magic bytes for the asset types the
 * editor handles. Returns `undefined` when unknown (the blob is then stored
 * untyped; `<img>` object URLs still decode by content). Kept tiny on
 * purpose — full content-type round-tripping is out of scope for JP-118.
 */
export function sniffMimeType(data: Uint8Array): string | undefined {
  if (data.length >= 8 &&
      data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) {
    return 'image/png';
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return 'image/jpeg';
  }
  if (data.length >= 6 && data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46) {
    return 'image/gif';
  }
  if (data.length >= 12 &&
      data[0] === 0x52 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x46 &&
      data[8] === 0x57 && data[9] === 0x45 && data[10] === 0x42 && data[11] === 0x50) {
    return 'image/webp';
  }
  if (data.length >= 5 &&
      data[0] === 0x25 && data[1] === 0x50 && data[2] === 0x44 && data[3] === 0x46) {
    return 'application/pdf';
  }
  return undefined;
}
