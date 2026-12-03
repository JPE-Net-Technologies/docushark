/**
 * PDF Export Dialog for configuring and exporting rich text documents to PDF.
 */

import { useState, useCallback, useEffect } from 'react';
import { useBackdropDismiss } from './components/useBackdropDismiss';
import { exportToPdfWithLayout, leftOutNotice, warnUnhandledNodes } from '../utils/pdfExportUtils';
import type { PDFRichTextPage, PDFCanvasPage } from '../utils/pdfExportUtils';
import { downloadBlob } from '../utils/downloadUtils';
import {
  usePersistenceStore,
  loadDocumentPdfSettings,
  saveDocumentPdfSettings,
  clearDocumentPdfSettings,
} from '../store/persistenceStore';
import type { PDFSettings } from '../types/PDFExport';
import { useRichTextStore } from '../store/richTextStore';
import { useRichTextPagesStore } from '../store/richTextPagesStore';
import { flushPendingPageDeletes } from '../store/pendingPageDeleteStore';
import { usePageStore } from '../store/pageStore';
import { createInitialPDFOptions } from '../store/pdfExportStore';
import { isRichTextEmpty } from '../types/RichText';
import { LogoPicker } from './LogoPicker';
import { BlobStorage } from '../storage/BlobStorage';
import type { BlobMetadata } from '../storage/BlobTypes';
import { formatFileSize } from '../utils/byteSize';
import { extensions as tiptapExtensions } from './TiptapEditor';
import { getTiptapEditor } from './TiptapEditor';
import type {
  PDFPageSize,
  PDFOrientation,
  PDFQuality,
  PDFPageNumberFormat,
  PDFExportOptions,
  PDFMargins,
  PDFDiagramPosition,
} from '../types/PDFExport';
import { PDF_QUALITY_DPI } from '../types/PDFExport';
import { useThemeStore } from '../store/themeStore';
import { useNotificationStore } from '../store/notificationStore';
import './PDFExportDialog.css';
import { documentFont } from '../fonts/documentFont';
import { collectPdfPages } from '../paper/collectPdfPages';
import { PAGE_SETTING, resolvePageSetup, setPageSetup } from '../paper/pageSetup';
import { openInPaperMode } from '../paper/openInPaperMode';
import { usePaperModeAvailable } from '../paper/usePaperMode';
import { PdfPresetPicker } from './PdfPresetPicker';
import { matchingPreset, type PdfPreset } from './pdfExportPresets';
import { useDocumentSettingsStore } from '../store/documentSettingsStore';
import { RichSelect, type RichSelectItem } from './components/RichSelect';

const PAGE_SIZE_ITEMS: RichSelectItem<PDFPageSize>[] = [
  { value: 'a4', label: 'A4 (210 × 297 mm)' },
  { value: 'letter', label: 'Letter (8.5 × 11 in)' },
  { value: 'a3', label: 'A3 (297 × 420 mm)' },
  { value: 'tabloid', label: 'Tabloid (11 × 17 in)' },
];

// The DPI the export really draws pictures at (DSK-42), from one table.
const QUALITY_ITEMS: RichSelectItem<PDFQuality>[] = [
  { value: 'standard', label: `Standard (${PDF_QUALITY_DPI.standard} DPI)` },
  { value: 'high', label: `High (${PDF_QUALITY_DPI.high} DPI)` },
  { value: 'print', label: `Print (${PDF_QUALITY_DPI.print} DPI)` },
];

const PAGE_NUMBER_FORMAT_ITEMS: RichSelectItem<PDFPageNumberFormat>[] = [
  { value: 'x-of-y', label: 'Page X of Y' },
  { value: 'numeric', label: 'X' },
];

const DIAGRAM_POSITION_ITEMS: RichSelectItem<PDFDiagramPosition>[] = [
  { value: 'after-cover', label: 'After Cover Page' },
  { value: 'before-content', label: 'Before Content' },
  { value: 'after-content', label: 'After Content' },
];

const DIAGRAM_SCALE_ITEMS: RichSelectItem<'1' | '2' | '3'>[] = [
  { value: '1', label: '1x Standard' },
  { value: '2', label: '2x High' },
  { value: '3', label: '3x Print' },
];

export interface PDFExportDialogProps {
  isOpen: boolean;
  onClose: () => void;
}

export function PDFExportDialog({ isOpen, onClose }: PDFExportDialogProps) {
  // Get document and content
  const currentDocumentName = usePersistenceStore((s) => s.currentDocumentName);
  const currentDocumentId = usePersistenceStore((s) => s.currentDocumentId);
  const richTextContent = useRichTextStore((s) => s.content);

  // App-level defaults are no longer writable from this dialog — all
  // writes target the active document via `saveDocumentPdfSettings`.
  // `createInitialPDFOptions` still reads from `usePDFExportStore` to
  // seed brand-new documents.

  // Local state for form
  const [filename, setFilename] = useState('');
  const [pageSize, setPageSize] = useState<PDFPageSize>('a4');
  const [orientation, setOrientation] = useState<PDFOrientation>('portrait');
  const [quality, setQuality] = useState<PDFQuality>('high');
  const [margins, setMargins] = useState<PDFMargins>({ top: 20, right: 20, bottom: 20, left: 20 });
  const [showPageNumbers, setShowPageNumbers] = useState(true);
  const [pageNumberFormat, setPageNumberFormat] = useState<PDFPageNumberFormat>('x-of-y');
  const [includeTableOfContents, setIncludeTableOfContents] = useState(true);
  const [includePdfOutline, setIncludePdfOutline] = useState(true);

  // Cover page state
  const [coverPageEnabled, setCoverPageEnabled] = useState(false);
  const [coverPageExpanded, setCoverPageExpanded] = useState(false);
  const [coverTitle, setCoverTitle] = useState('');
  const [coverVersion, setCoverVersion] = useState('');
  const [coverAuthor, setCoverAuthor] = useState('');
  const [coverDate, setCoverDate] = useState('');
  const [coverLogoBlobId, setCoverLogoBlobId] = useState<string | null>(null);
  const [coverLogoMaxWidth, setCoverLogoMaxWidth] = useState(60);
  const [coverDescription, setCoverDescription] = useState('');

  // Diagram embed state
  const [diagramEmbedEnabled, setDiagramEmbedEnabled] = useState(false);
  const [diagramEmbedExpanded, setDiagramEmbedExpanded] = useState(false);
  const [diagramPosition, setDiagramPosition] = useState<PDFDiagramPosition>('after-cover');
  const [diagramScale, setDiagramScale] = useState<1 | 2 | 3>(2);
  const [diagramUseThemeBackground, setDiagramUseThemeBackground] = useState(true);
  const [diagramFramesAsPages, setDiagramFramesAsPages] = useState(false);

  // Get theme for diagram background
  const themeColors = useThemeStore((s) => s.colors);

  // UI state
  const [isExporting, setIsExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [logoPickerOpen, setLogoPickerOpen] = useState(false);

  // Metadata for the currently-selected cover logo. `null` means "fetched but
  // missing" (orphaned blob reference); `undefined` means "not yet fetched".
  // We keep both states so the UI can distinguish "loading" from "broken".
  const [coverLogoMeta, setCoverLogoMeta] = useState<BlobMetadata | null | undefined>(undefined);

  // Resolve the selected logo's name + size whenever the blob id changes.
  // Cancellation flag avoids racing back over a newer fetch.
  useEffect(() => {
    if (!coverLogoBlobId) {
      setCoverLogoMeta(undefined);
      return;
    }
    let cancelled = false;
    setCoverLogoMeta(undefined);
    BlobStorage.getInstance()
      .getBlobMetadata(coverLogoBlobId)
      .then((meta) => {
        if (!cancelled) setCoverLogoMeta(meta);
      })
      .catch(() => {
        if (!cancelled) setCoverLogoMeta(null);
      });
    return () => {
      cancelled = true;
    };
  }, [coverLogoBlobId]);

  // Initialize form when dialog opens. Per-document overrides win over
  // app-level defaults — see `createInitialPDFOptions` for the merge order.
  useEffect(() => {
    if (isOpen) {
      const perDoc = currentDocumentId
        ? loadDocumentPdfSettings(currentDocumentId)
        : null;
      const initialOptions = createInitialPDFOptions(
        currentDocumentName || 'document',
        perDoc,
      );
      setFilename(initialOptions.filename);
      // The page setup is the document's, shared with Paper Mode (DSK-48): its
      // page setting, else these saved export settings, else the locale's paper.
      const page = resolvePageSetup(useDocumentSettingsStore.getState().settings[PAGE_SETTING], perDoc);
      setPageSize(page.size);
      setOrientation(page.orientation);
      setQuality(initialOptions.quality);
      setMargins(page.margins);
      setShowPageNumbers(initialOptions.showPageNumbers);
      setPageNumberFormat(initialOptions.pageNumberFormat);
      setIncludeTableOfContents(initialOptions.includeTableOfContents ?? true);
      setIncludePdfOutline(initialOptions.includePdfOutline ?? true);
      setCoverPageEnabled(initialOptions.coverPage.enabled);
      setCoverTitle(initialOptions.coverPage.title);
      setCoverVersion(initialOptions.coverPage.version);
      setCoverAuthor(initialOptions.coverPage.author);
      setCoverDate(initialOptions.coverPage.date);
      setCoverLogoBlobId(initialOptions.coverPage.logoBlobId);
      setCoverLogoMaxWidth(initialOptions.coverPage.logoMaxWidth);
      setCoverDescription(initialOptions.coverPage.description);
      setDiagramEmbedEnabled(initialOptions.diagramEmbed.enabled);
      setDiagramPosition(initialOptions.diagramEmbed.position);
      setDiagramScale(initialOptions.diagramEmbed.scale);
      setDiagramUseThemeBackground(initialOptions.diagramEmbed.useThemeBackground);
      setDiagramFramesAsPages(initialOptions.diagramEmbed.framesAsPages ?? false);
      setError(null);
    }
  }, [isOpen, currentDocumentName, currentDocumentId]);

  const handleExport = useCallback(async () => {
    setError(null);
    setIsExporting(true);

    try {
      const options: PDFExportOptions = {
        filename,
        pageSize,
        orientation,
        quality,
        margins,
        showPageNumbers,
        pageNumberFormat,
        includeTableOfContents,
        includePdfOutline,
        coverPage: {
          enabled: coverPageEnabled,
          title: coverTitle,
          version: coverVersion,
          author: coverAuthor,
          date: coverDate,
          logoBlobId: coverLogoBlobId,
          logoMaxWidth: coverLogoMaxWidth,
          description: coverDescription,
        },
        diagramEmbed: {
          enabled: diagramEmbedEnabled,
          position: diagramPosition,
          scale: diagramScale,
          useThemeBackground: diagramUseThemeBackground,
          framesAsPages: diagramFramesAsPages,
        },
      };

      // Persist settings to the current document. App-level state is never
      // touched from this dialog — exporting one document must not change
      // what another document sees on next open.
      if (currentDocumentId) {
        saveDocumentPdfSettings(currentDocumentId, buildPdfSettingsSnapshot());
      }
      // The page setup goes back to the document, so Paper Mode shows these pages.
      setPageSetup({ size: pageSize, orientation, margins });

      // A page deleted moments ago is still waiting out its Undo; delete it now,
      // so the PDF doesn't print it (DSK-260).
      flushPendingPageDeletes();

      // Gather all rich text pages in order
      const rtPagesState = useRichTextPagesStore.getState();
      const editor = getTiptapEditor();

      // Save current editor content to the pages store before export
      if (editor && rtPagesState.activePageId) {
        rtPagesState.updatePageContent(rtPagesState.activePageId, editor.getHTML());
      }

      const richTextPages: PDFRichTextPage[] = collectPdfPages(editor ?? null);

      // Check if all pages are empty
      const hasContent = richTextPages.some((p) => !isRichTextEmpty(p.content));
      if (!hasContent && !diagramEmbedEnabled) {
        setError('All document pages are empty. Add some content before exporting.');
        setIsExporting(false);
        return;
      }

      // Gather all canvas pages in order
      const pageStoreState = usePageStore.getState();
      // Sync current page's shapes from documentStore before reading
      pageStoreState.syncCurrentPageFromDocument();
      const freshPageState = usePageStore.getState();

      const canvasPages: PDFCanvasPage[] = [];
      for (const pageId of freshPageState.pageOrder) {
        const page = freshPageState.pages[pageId];
        if (!page) continue;
        canvasPages.push({
          name: page.name,
          shapes: page.shapes,
          shapeOrder: page.shapeOrder,
        });
      }

      // Warn about any Tiptap extension types without PDF renderers
      const extensionNodeNames = tiptapExtensions
        .map((ext) => (ext as { name?: string }).name)
        .filter((n): n is string => typeof n === 'string');
      warnUnhandledNodes(extensionNodeNames);

      // Pass theme background for diagram rendering
      // The document's font reaches the PDF too (DSK-246).
      const { blob: pdfBlob, leftOut } = await exportToPdfWithLayout(
        { ...options, fontFamily: documentFont() },
        richTextContent,
        themeColors.exportBackgroundColor,
        richTextPages,
        canvasPages
      );
      downloadBlob(pdfBlob, `${filename}.pdf`);

      // Show success notification
      const fileSizeMB = (pdfBlob.size / 1024 / 1024).toFixed(1);
      useNotificationStore.getState().success(
        `PDF exported: ${filename}.pdf (${fileSizeMB} MB)`
      );
      // Text the PDF's fonts couldn't draw, such as emoji (DSK-247)
      const notice = leftOutNotice(leftOut);
      if (notice) {
        useNotificationStore.getState().warning(notice.message, {
          category: notice.temporary ? 'transient' : 'permanent',
        });
      }

      onClose();
    } catch (err) {
      console.error('PDF export failed:', err);
      setError(err instanceof Error ? err.message : 'Export failed');
    } finally {
      setIsExporting(false);
    }
  }, [
    filename,
    pageSize,
    orientation,
    quality,
    margins,
    showPageNumbers,
    pageNumberFormat,
    includeTableOfContents,
    includePdfOutline,
    coverPageEnabled,
    coverTitle,
    coverVersion,
    coverAuthor,
    coverDate,
    coverLogoBlobId,
    coverLogoMaxWidth,
    coverDescription,
    diagramEmbedEnabled,
    diagramPosition,
    diagramScale,
    diagramUseThemeBackground,
    diagramFramesAsPages,
    themeColors.exportBackgroundColor,
    richTextContent,
    currentDocumentId,
    onClose,
  ]);

  const handleMarginChange = useCallback((key: keyof PDFMargins, value: string) => {
    const numValue = Math.max(0, Math.min(100, parseInt(value) || 0));
    setMargins((prev) => ({ ...prev, [key]: numValue }));
  }, []);

  const [savedFeedback, setSavedFeedback] = useState<'saved' | 'cleared' | null>(null);

  /**
   * Build a full PDFSettings snapshot from current form state. Used by
   * both the explicit "Save for this document" button and the export
   * path, which share the same persistence target.
   */
  const buildPdfSettingsSnapshot = useCallback((): PDFSettings => ({
    pageSize,
    orientation,
    quality,
    margins: { ...margins },
    showPageNumbers,
    pageNumberFormat,
    includeTableOfContents,
    includePdfOutline,
    coverPage: {
      enabled: coverPageEnabled,
      logoMaxWidth: coverLogoMaxWidth,
      logoBlobId: coverLogoBlobId,
      author: coverAuthor,
      version: coverVersion,
      description: coverDescription,
    },
    diagramEmbed: {
      enabled: diagramEmbedEnabled,
      position: diagramPosition,
      scale: diagramScale,
      useThemeBackground: diagramUseThemeBackground,
      framesAsPages: diagramFramesAsPages,
    },
  }), [
    pageSize,
    orientation,
    quality,
    margins,
    showPageNumbers,
    pageNumberFormat,
    includeTableOfContents,
    includePdfOutline,
    coverPageEnabled,
    coverLogoMaxWidth,
    coverLogoBlobId,
    coverAuthor,
    coverVersion,
    coverDescription,
    diagramEmbedEnabled,
    diagramPosition,
    diagramScale,
    diagramUseThemeBackground,
    diagramFramesAsPages,
  ]);

  // Persist current form values to the active document without exporting.
  // No-op when the document hasn't been saved yet (no id to target) —
  // the user has to give the doc an identity first via save-as.
  const handleSaveForDocument = useCallback(() => {
    if (!currentDocumentId) return;
    saveDocumentPdfSettings(currentDocumentId, buildPdfSettingsSnapshot());
    setPageSetup({ size: pageSize, orientation, margins });
    setSavedFeedback('saved');
    setTimeout(() => setSavedFeedback(null), 2000);
  }, [currentDocumentId, buildPdfSettingsSnapshot, pageSize, orientation, margins]);

  // Drop the document's PDF settings entirely so the next open reseeds
  // from factory defaults. Useful when the user wants to start over.
  // Form state is not reset live — the user is told to reopen the
  // dialog to see the cleared values, keeping the in-flight form
  // available in case they want to redo a change.
  const handleResetSettings = useCallback(() => {
    if (!currentDocumentId) return;
    clearDocumentPdfSettings(currentDocumentId);
    setSavedFeedback('cleared');
    setTimeout(() => setSavedFeedback(null), 2000);
  }, [currentDocumentId]);

  // Presets (DSK-245): the one the settings match, and applying one.
  const currentPreset = matchingPreset({
    margins,
    quality,
    showPageNumbers,
    pageNumberFormat,
    includeTableOfContents,
    includePdfOutline,
    coverPageEnabled,
  });
  const applyPreset = useCallback((preset: PdfPreset) => {
    const v = preset.values;
    setMargins(v.margins);
    setQuality(v.quality);
    setShowPageNumbers(v.showPageNumbers);
    setPageNumberFormat(v.pageNumberFormat);
    setIncludeTableOfContents(v.includeTableOfContents);
    setIncludePdfOutline(v.includePdfOutline);
    setCoverPageEnabled(v.coverPageEnabled);
  }, []);
  // Paper Mode shows these pages before exporting them, where it can show.
  const paperModeAvailable = usePaperModeAvailable();

  // A press that only dismisses an open list keeps the settings (DSK-93).
  const backdrop = useBackdropDismiss(onClose);

  if (!isOpen) return null;

  return (
    <div className="pdf-export-overlay" {...backdrop}>
      <div className="pdf-export-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="pdf-export-header">
          <h2>Export to PDF</h2>
          <button className="pdf-export-close" onClick={onClose} aria-label="Close">
            ×
          </button>
        </div>

        <div className="pdf-export-content">
          {/* Basic Settings */}
          <div className="pdf-export-section">
            <h3 className="pdf-export-section-title">Basic Settings</h3>

            {/* Filename */}
            <div className="pdf-export-field">
              <label>Filename</label>
              <div className="pdf-export-filename-group">
                <input
                  type="text"
                  value={filename}
                  onChange={(e) => setFilename(e.target.value)}
                  placeholder="document"
                />
                <span className="pdf-export-extension">.pdf</span>
              </div>
            </div>

            {/* Presets (DSK-245) */}
            <div className="pdf-export-field">
              <label>Preset</label>
              <PdfPresetPicker current={currentPreset} onApply={applyPreset} />
              {paperModeAvailable && (
                <button
                  type="button"
                  className="pdf-export-paper-link"
                  onClick={() => {
                    openInPaperMode({ size: pageSize, orientation, margins });
                    onClose();
                  }}
                >
                  See these pages in Paper Mode
                </button>
              )}
            </div>

            {/* Page Size */}
            <div className="pdf-export-field">
              <label>Page Size</label>
              <RichSelect label="Page Size" value={pageSize} items={PAGE_SIZE_ITEMS} onChange={setPageSize} />
            </div>

            {/* Orientation */}
            <div className="pdf-export-field">
              <label>Orientation</label>
              <div className="pdf-export-toggle">
                <button
                  className={orientation === 'portrait' ? 'active' : ''}
                  onClick={() => setOrientation('portrait')}
                >
                  Portrait
                </button>
                <button
                  className={orientation === 'landscape' ? 'active' : ''}
                  onClick={() => setOrientation('landscape')}
                >
                  Landscape
                </button>
              </div>
            </div>

            {/* Quality */}
            <div className="pdf-export-field">
              <label>Image Quality</label>
              <RichSelect label="Image Quality" value={quality} items={QUALITY_ITEMS} onChange={setQuality} />
            </div>
          </div>

          {/* The rest is folded away (DSK-245): the presets set most of it. */}
          <details className="pdf-export-advanced">
            <summary className="pdf-export-advanced-summary">Advanced options</summary>

          {/* Layout Settings */}
          <div className="pdf-export-section">
            <h3 className="pdf-export-section-title">Layout</h3>

            {/* Margins */}
            <div className="pdf-export-field">
              <label>Margins (mm)</label>
              <div className="pdf-export-margins">
                <div className="pdf-export-margin-input">
                  <span>Top</span>
                  <input
                    type="number"
                    value={margins.top}
                    onChange={(e) => handleMarginChange('top', e.target.value)}
                    min={0}
                    max={100}
                  />
                </div>
                <div className="pdf-export-margin-input">
                  <span>Right</span>
                  <input
                    type="number"
                    value={margins.right}
                    onChange={(e) => handleMarginChange('right', e.target.value)}
                    min={0}
                    max={100}
                  />
                </div>
                <div className="pdf-export-margin-input">
                  <span>Bottom</span>
                  <input
                    type="number"
                    value={margins.bottom}
                    onChange={(e) => handleMarginChange('bottom', e.target.value)}
                    min={0}
                    max={100}
                  />
                </div>
                <div className="pdf-export-margin-input">
                  <span>Left</span>
                  <input
                    type="number"
                    value={margins.left}
                    onChange={(e) => handleMarginChange('left', e.target.value)}
                    min={0}
                    max={100}
                  />
                </div>
              </div>
            </div>

            {/* Page Numbers */}
            <div className="pdf-export-field pdf-export-field-inline">
              <label className="pdf-export-checkbox">
                <input
                  type="checkbox"
                  checked={showPageNumbers}
                  onChange={(e) => setShowPageNumbers(e.target.checked)}
                />
                Show Page Numbers
              </label>
              {showPageNumbers && (
                <RichSelect
                  className="pdf-export-inline-select"
                  label="Page number format"
                  value={pageNumberFormat}
                  items={PAGE_NUMBER_FORMAT_ITEMS}
                  onChange={setPageNumberFormat}
                />
              )}
            </div>

            {/* Table of Contents */}
            <div className="pdf-export-field pdf-export-field-inline">
              <label className="pdf-export-checkbox">
                <input
                  type="checkbox"
                  checked={includeTableOfContents}
                  onChange={(e) => setIncludeTableOfContents(e.target.checked)}
                />
                Include Table of Contents
              </label>
            </div>

            {/* PDF Outline / Bookmarks */}
            <div className="pdf-export-field pdf-export-field-inline">
              <label className="pdf-export-checkbox">
                <input
                  type="checkbox"
                  checked={includePdfOutline}
                  onChange={(e) => setIncludePdfOutline(e.target.checked)}
                />
                Include PDF Outline (reader bookmarks)
              </label>
            </div>
          </div>

          {/* Cover Page Section */}
          <div className="pdf-export-section pdf-export-section-collapsible">
            <button
              className="pdf-export-section-header"
              onClick={() => setCoverPageExpanded(!coverPageExpanded)}
            >
              <span className={`pdf-export-chevron ${coverPageExpanded ? 'expanded' : ''}`}>▶</span>
              <h3 className="pdf-export-section-title">Cover Page</h3>
              <label
                className="pdf-export-checkbox pdf-export-section-toggle"
                onClick={(e) => e.stopPropagation()}
              >
                <input
                  type="checkbox"
                  checked={coverPageEnabled}
                  onChange={(e) => setCoverPageEnabled(e.target.checked)}
                />
                Enable
              </label>
            </button>

            {coverPageExpanded && (
              <div className="pdf-export-section-content">
                {/* Title */}
                <div className="pdf-export-field">
                  <label>Title</label>
                  <input
                    type="text"
                    value={coverTitle}
                    onChange={(e) => setCoverTitle(e.target.value)}
                    placeholder="Document Title"
                    disabled={!coverPageEnabled}
                  />
                </div>

                {/* Version */}
                <div className="pdf-export-field">
                  <label>Version / Revision</label>
                  <input
                    type="text"
                    value={coverVersion}
                    onChange={(e) => setCoverVersion(e.target.value)}
                    placeholder="e.g., 1.0.0"
                    disabled={!coverPageEnabled}
                  />
                </div>

                {/* Author */}
                <div className="pdf-export-field">
                  <label>Author</label>
                  <input
                    type="text"
                    value={coverAuthor}
                    onChange={(e) => setCoverAuthor(e.target.value)}
                    placeholder="Author Name"
                    disabled={!coverPageEnabled}
                  />
                </div>

                {/* Date */}
                <div className="pdf-export-field">
                  <label>Date</label>
                  <input
                    type="text"
                    value={coverDate}
                    onChange={(e) => setCoverDate(e.target.value)}
                    placeholder="e.g., January 3, 2026"
                    disabled={!coverPageEnabled}
                  />
                </div>

                {/* Logo */}
                <div className="pdf-export-field">
                  <label>Logo</label>
                  <div className="pdf-export-logo-field">
                    <button
                      className="pdf-export-logo-btn"
                      onClick={() => setLogoPickerOpen(true)}
                      disabled={!coverPageEnabled}
                    >
                      {coverLogoBlobId ? 'Change Logo' : 'Select Logo'}
                    </button>
                    {coverLogoBlobId && (
                      <button
                        className="pdf-export-logo-clear"
                        onClick={() => setCoverLogoBlobId(null)}
                        disabled={!coverPageEnabled}
                      >
                        ×
                      </button>
                    )}
                  </div>
                  {coverLogoBlobId && (
                    <div className="pdf-export-logo-meta">
                      {coverLogoMeta === undefined
                        ? 'Loading…'
                        : coverLogoMeta === null
                        ? 'Logo unavailable — the file may have been removed.'
                        : `${coverLogoMeta.name} (${formatFileSize(coverLogoMeta.size)})`}
                    </div>
                  )}
                </div>

                {/* Logo Max Width */}
                {coverLogoBlobId && (
                  <div className="pdf-export-field">
                    <label>Logo Max Width (mm)</label>
                    <input
                      type="number"
                      value={coverLogoMaxWidth}
                      onChange={(e) => setCoverLogoMaxWidth(Math.max(10, Math.min(200, parseInt(e.target.value) || 60)))}
                      min={10}
                      max={200}
                      disabled={!coverPageEnabled}
                    />
                  </div>
                )}

                {/* Description */}
                <div className="pdf-export-field">
                  <label>Description / Notes</label>
                  <textarea
                    value={coverDescription}
                    onChange={(e) => setCoverDescription(e.target.value)}
                    placeholder="Optional description or notes"
                    rows={3}
                    disabled={!coverPageEnabled}
                  />
                </div>
              </div>
            )}
          </div>

          {/* Embed Diagram Section */}
          <div className="pdf-export-section pdf-export-section-collapsible">
            <button
              className="pdf-export-section-header"
              onClick={() => setDiagramEmbedExpanded(!diagramEmbedExpanded)}
            >
              <span className={`pdf-export-chevron ${diagramEmbedExpanded ? 'expanded' : ''}`}>▶</span>
              <h3 className="pdf-export-section-title">Embed Diagram</h3>
              <label
                className="pdf-export-checkbox pdf-export-section-toggle"
                onClick={(e) => e.stopPropagation()}
              >
                <input
                  type="checkbox"
                  checked={diagramEmbedEnabled}
                  onChange={(e) => setDiagramEmbedEnabled(e.target.checked)}
                />
                Enable
              </label>
            </button>

            {diagramEmbedExpanded && (
              <div className="pdf-export-section-content">
                {/* Position */}
                <div className="pdf-export-field">
                  <label>Position</label>
                  <RichSelect
                    label="Diagram position"
                    value={diagramPosition}
                    items={DIAGRAM_POSITION_ITEMS}
                    onChange={setDiagramPosition}
                    disabled={!diagramEmbedEnabled}
                  />
                </div>

                {/* Scale */}
                <div className="pdf-export-field">
                  <label>Scale</label>
                  <RichSelect
                    label="Diagram scale"
                    value={String(diagramScale) as '1' | '2' | '3'}
                    items={DIAGRAM_SCALE_ITEMS}
                    onChange={(next) => setDiagramScale(Number(next) as 1 | 2 | 3)}
                    disabled={!diagramEmbedEnabled}
                  />
                </div>

                {/* Theme Background */}
                <div className="pdf-export-field">
                  <label className="pdf-export-checkbox">
                    <input
                      type="checkbox"
                      checked={diagramUseThemeBackground}
                      onChange={(e) => setDiagramUseThemeBackground(e.target.checked)}
                      disabled={!diagramEmbedEnabled}
                    />
                    Match canvas theme (dark background in dark mode)
                  </label>
                </div>

                {/* One page per frame (DSK-238) */}
                <div className="pdf-export-field">
                  <label className="pdf-export-checkbox">
                    <input
                      type="checkbox"
                      checked={diagramFramesAsPages}
                      onChange={(e) => setDiagramFramesAsPages(e.target.checked)}
                      disabled={!diagramEmbedEnabled}
                    />
                    One page per frame (shapes outside frames are left out)
                  </label>
                </div>
              </div>
            )}
          </div>

          </details>

          {/* Error message */}
          {error && <div className="pdf-export-error">{error}</div>}
        </div>

        <div className="pdf-export-footer">
          <div className="pdf-export-footer-left">
            <button
              className="pdf-export-btn pdf-export-btn-tertiary"
              onClick={handleSaveForDocument}
              disabled={!currentDocumentId}
              title={
                currentDocumentId
                  ? 'Save these settings to this document only.'
                  : 'Save the document first to remember PDF settings for it.'
              }
            >
              {savedFeedback === 'saved' ? 'Saved!' : 'Save for This Document'}
            </button>
            <button
              className="pdf-export-btn pdf-export-btn-tertiary"
              onClick={handleResetSettings}
              disabled={!currentDocumentId}
              title="Forget this document's PDF settings and start fresh next time."
            >
              {savedFeedback === 'cleared' ? 'Cleared!' : 'Reset for This Document'}
            </button>
          </div>
          <div className="pdf-export-footer-spacer" />
          <button className="pdf-export-btn pdf-export-btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button
            className="pdf-export-btn pdf-export-btn-primary"
            onClick={handleExport}
            disabled={isExporting || !filename.trim()}
          >
            {isExporting ? 'Exporting...' : 'Export PDF'}
          </button>
        </div>
      </div>

      {/* Logo Picker Modal */}
      <LogoPicker
        isOpen={logoPickerOpen}
        selectedId={coverLogoBlobId}
        onSelect={setCoverLogoBlobId}
        onClose={() => setLogoPickerOpen(false)}
      />
    </div>
  );
}
