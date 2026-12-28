/**
 * MobileDocumentInfo — the document identity (name + rename + save status) as a
 * compact info popover for mobile (JP-332).
 *
 * On a narrow bar the inline document name collided with the Write/Split/Diagram
 * focus tabs on the right. Here the name moves behind an ⓘ button next to
 * Documents; tapping it opens a small popover to read the status and rename the
 * doc. The button keeps a dirty dot so unsaved state is still glanceable without
 * opening it. A document that can't be edited here (the read-only gate) shows
 * its name and why, with no rename.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { Icon } from '../icons';
import { usePersistenceStore, UNTITLED_DOCUMENT_NAME } from '../../store/persistenceStore';
import { useDocumentNamingStore } from '../../services/documentNaming';
import { useAutoSave } from '../../hooks/useAutoSave';
import { readOnlyExplanation, readOnlyLabel, useActiveDocReadOnlyReason } from '../../store/documentRegistry';
import './MobileDocumentInfo.css';

export function MobileDocumentInfo() {
  const currentDocumentName = usePersistenceStore((s) => s.currentDocumentName);
  const renameDocument = usePersistenceStore((s) => s.renameDocument);
  const readOnlyReason = useActiveDocReadOnlyReason();
  const { isDirty, status, saveNow } = useAutoSave();

  const [open, setOpen] = useState(false);
  const [name, setName] = useState(currentDocumentName);
  const wrapRef = useRef<HTMLDivElement>(null);

  // An unnamed document opens with a name suggested from its content (DSK-209).
  // Enter accepts the suggestion; closing renames only if the text was edited.
  const untitled = currentDocumentName === UNTITLED_DOCUMENT_NAME;
  const suggestion = useDocumentNamingStore((s) => s.suggestion);
  const titleEditRequest = useDocumentNamingStore((s) => s.titleEditRequest);
  const prefillRef = useRef(currentDocumentName);
  // Whether this opening's edit is settled (renamed, cancelled or closed), so a
  // late blur, as the field leaves the page, can't rename on top of it.
  const settledRef = useRef(false);
  const openWithPrefill = useCallback(() => {
    const prefill = untitled && suggestion ? suggestion : currentDocumentName;
    prefillRef.current = prefill;
    settledRef.current = false;
    setName(prefill);
    setOpen(true);
  }, [untitled, suggestion, currentDocumentName]);

  // The "Give this document a name?" prompt's Rename opens the chip here.
  const seenTitleEditRequest = useRef(titleEditRequest);
  useEffect(() => {
    if (titleEditRequest === seenTitleEditRequest.current) return;
    seenTitleEditRequest.current = titleEditRequest;
    openWithPrefill();
  }, [titleEditRequest, openWithPrefill]);

  // Keep the field in sync with external renames while the popover is closed.
  useEffect(() => {
    if (!open) setName(currentDocumentName);
  }, [currentDocumentName, open]);

  const commit = useCallback(
    (accept = false) => {
      const trimmed = name.trim();
      const edited = trimmed !== prefillRef.current.trim();
      if (trimmed && trimmed !== currentDocumentName && (accept || edited)) renameDocument(trimmed);
    },
    [name, currentDocumentName, renameDocument],
  );

  // Rename and close: the Rename button, the field's Enter, or the form's own
  // submission, which a phone keyboard's return key makes even when it sends
  // no Enter keydown (DSK-290).
  const submit = useCallback(() => {
    settledRef.current = true;
    commit(true);
    setOpen(false);
  }, [commit]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node | null;
      if (t && !wrapRef.current?.contains(t)) {
        settledRef.current = true;
        commit();
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        settledRef.current = true;
        setName(currentDocumentName);
        setOpen(false);
      }
    };
    window.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open, commit, currentDocumentName]);

  // "Saved" contradicts that the workspace has lost the content.
  const isLost = readOnlyReason === 'content-lost';
  const statusLabel = status === 'saving' ? 'Saving…' : isDirty ? 'Unsaved changes' : 'Saved';
  const statusState = status === 'saving' ? 'saving' : isDirty ? 'dirty' : 'saved';

  return (
    <div className="mobile-doc-info" ref={wrapRef}>
      {/* The document's name, truncated to the bar's spare width (DSK-197):
          behind a bare ⓘ the title of the open document wasn't on screen at
          all. Tapping it opens the same rename and status popover. */}
      <button
        type="button"
        className={`mobile-doc-info-btn${isDirty && !isLost ? ' is-dirty' : ''}${untitled ? ' is-untitled' : ''}`}
        onClick={() => (open ? setOpen(false) : openWithPrefill())}
        title={untitled && readOnlyReason === null ? 'Name this document' : currentDocumentName}
        aria-label={`Document: ${currentDocumentName}. ${isLost ? readOnlyLabel(readOnlyReason) : statusLabel}.`}
        aria-haspopup="dialog"
        aria-expanded={open}
      >
        <span className="mobile-doc-info-name">{currentDocumentName}</span>
        <Icon icon={ChevronDown} size={14} aria-hidden="true" />
      </button>

      {open && (
        <div className="mobile-doc-info-pop" role="dialog" aria-label="Document info">
          {/* A form with a Rename button (DSK-290): on a phone there was no way
              to confirm. The keyboard's Done only closes the keyboard, so an
              edited name is also kept when the field loses focus. A read-only
              document shows its name and why instead. */}
          {readOnlyReason !== null ? (
            <div className="mobile-doc-info-field">
              <span className="mobile-doc-info-label">Name</span>
              <span className="mobile-doc-info-readonly-name">{currentDocumentName}</span>
              <span className="mobile-doc-info-label">{readOnlyExplanation(readOnlyReason)}</span>
            </div>
          ) : (
            <form
              className="mobile-doc-info-form"
              onSubmit={(e) => {
                e.preventDefault();
                submit();
              }}
            >
              <label className="mobile-doc-info-field">
                <span className="mobile-doc-info-label">Name</span>
                <input
                  type="text"
                  className="mobile-doc-info-input"
                  value={name}
                  enterKeyHint="done"
                  onChange={(e) => setName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      submit();
                    }
                  }}
                  onBlur={() => {
                    if (!settledRef.current) commit();
                  }}
                />
              </label>
              <button type="submit" className="mobile-doc-info-rename">
                Rename
              </button>
            </form>
          )}
          {!isLost && (
            <div className="mobile-doc-info-status">
              <span className={`mobile-doc-info-dot ${statusState}`} aria-hidden="true" />
              <span>{statusLabel}</span>
              {isDirty && status !== 'saving' && (
                <button
                  type="button"
                  className="mobile-doc-info-save"
                  onClick={() => {
                    commit();
                    saveNow();
                  }}
                >
                  Save now
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
