/**
 * Styled confirmation + prompt dialog host. Driven by `confirmStore` /
 * `confirmDialog()` / `promptDialog()`. Render <ConfirmDialogHost /> once at the
 * app root.
 */
import { useEffect, useRef, useCallback, useState } from 'react';
import { createPortal } from 'react-dom';
import { useConfirmStore, type ConfirmRequest, type PromptRequest } from './confirmStore';
import { useDialogKeys } from '../components/useDialogKeys';
import { useReturnFocus } from '../components/useReturnFocus';
import { useVisualViewportBox } from '../mobile/useVisualViewportBox';
import './ConfirmDialog.css';

interface ConfirmDialogProps {
  request: ConfirmRequest;
  onConfirm: () => void;
  onCancel: () => void;
}

function ConfirmDialog({ request, onConfirm, onCancel }: ConfirmDialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  // On a phone the dialog is a sheet at the bottom of the screen; while a
  // keyboard is up, the overlay is pinned above it (DSK-206).
  const viewportBox = useVisualViewportBox();
  const cancelRef = useRef<HTMLButtonElement>(null);

  // Focus goes back to what asked for the confirmation, such as a Restore
  // button in a dialog underneath (DSK-273).
  useReturnFocus();
  useEffect(() => {
    // Focus the safe (cancel) button by default — important for destructive prompts.
    cancelRef.current?.focus();
  }, []);
  useDialogKeys(dialogRef, onCancel);

  return (
    <div
      className="confirm-overlay"
      style={viewportBox}
      onMouseDown={(e) => {
        if (e.target !== e.currentTarget) return;
        // Or the press takes the focus this is about to give back.
        e.preventDefault();
        onCancel();
      }}
    >
      <div
        ref={dialogRef}
        className="confirm-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-dialog-title"
        aria-describedby={
          [request.message && 'confirm-dialog-message', request.details && 'confirm-dialog-details'].filter(Boolean).join(' ') || undefined
        }
      >
        <h2 id="confirm-dialog-title" className="confirm-dialog__title">
          {request.title}
        </h2>
        {request.message && (
          <p id="confirm-dialog-message" className="confirm-dialog__message">
            {request.message}
          </p>
        )}
        {request.details && (
          <p id="confirm-dialog-details" className="confirm-dialog__details">
            {request.details}
          </p>
        )}
        <div className="confirm-dialog__actions">
          <button
            ref={cancelRef}
            type="button"
            className="confirm-dialog__btn confirm-dialog__btn--cancel"
            onClick={onCancel}
          >
            {request.cancelLabel ?? 'Cancel'}
          </button>
          <button
            type="button"
            className={`confirm-dialog__btn ${
              request.danger ? 'confirm-dialog__btn--danger' : 'confirm-dialog__btn--confirm'
            }`}
            onClick={onConfirm}
          >
            {request.confirmLabel ?? 'Confirm'}
          </button>
        </div>
      </div>
    </div>
  );
}

interface PromptDialogProps {
  request: PromptRequest;
  onSubmit: (value: string, choice?: string) => void;
  onCancel: () => void;
}

function PromptDialog({ request, onSubmit, onCancel }: PromptDialogProps) {
  const dialogRef = useRef<HTMLFormElement>(null);
  // Its field brings up a phone's keyboard, which covered the whole sheet,
  // Save included (DSK-206).
  const viewportBox = useVisualViewportBox();
  const inputRef = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(request.initialValue ?? '');
  const [choice, setChoice] = useState(request.choice?.initialValue ?? '');

  useReturnFocus();
  useEffect(() => {
    // Focus + select the input so the user can type or overwrite immediately.
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);
  useDialogKeys(dialogRef, onCancel);

  const trimmed = value.trim();
  const submit = () => {
    if (trimmed.length === 0) return;
    onSubmit(trimmed, request.choice ? choice : undefined);
  };

  return (
    <div
      className="confirm-overlay"
      style={viewportBox}
      onMouseDown={(e) => {
        if (e.target !== e.currentTarget) return;
        // Or the press takes the focus this is about to give back.
        e.preventDefault();
        onCancel();
      }}
    >
      <form
        ref={dialogRef}
        className="confirm-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="confirm-dialog-title"
        aria-describedby={request.message ? 'confirm-dialog-message' : undefined}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <h2 id="confirm-dialog-title" className="confirm-dialog__title">
          {request.title}
        </h2>
        {request.message && (
          <p id="confirm-dialog-message" className="confirm-dialog__message">
            {request.message}
          </p>
        )}
        <input
          ref={inputRef}
          type="text"
          className="confirm-dialog__input"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder={request.placeholder}
          maxLength={request.maxLength}
          aria-label={request.label ?? request.title}
        />
        {request.choice && (
          <div
            className="confirm-dialog__choice"
            role="radiogroup"
            aria-label={request.choice.label ?? 'Choose an option'}
          >
            {request.choice.label && (
              <span className="confirm-dialog__choice-label">{request.choice.label}</span>
            )}
            <div className="confirm-dialog__choice-options">
              {request.choice.options.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={choice === opt.value}
                  className={`confirm-dialog__choice-btn${
                    choice === opt.value ? ' confirm-dialog__choice-btn--on' : ''
                  }`}
                  onClick={() => setChoice(opt.value)}
                  // The label may be a name, cut short.
                  title={opt.label}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        )}
        <div className="confirm-dialog__actions">
          <button
            type="button"
            className="confirm-dialog__btn confirm-dialog__btn--cancel"
            onClick={onCancel}
          >
            {request.cancelLabel ?? 'Cancel'}
          </button>
          <button
            type="submit"
            className="confirm-dialog__btn confirm-dialog__btn--confirm"
            disabled={trimmed.length === 0}
          >
            {request.confirmLabel ?? 'OK'}
          </button>
        </div>
      </form>
    </div>
  );
}

/** Mount once at the app root — renders the active confirmation / prompt dialog. */
export function ConfirmDialogHost() {
  const current = useConfirmStore((s) => s.current);
  const resolve = useConfirmStore((s) => s._resolve);

  const onConfirm = useCallback(() => resolve(true), [resolve]);
  const onCancel = useCallback(() => resolve(false), [resolve]);
  const onPromptCancel = useCallback(() => resolve(null), [resolve]);
  const onPromptSubmit = useCallback(
    (value: string, choice?: string) => resolve(choice !== undefined ? { value, choice } : value),
    [resolve],
  );

  if (!current || typeof document === 'undefined') return null;

  return createPortal(
    current.kind === 'prompt' ? (
      <PromptDialog
        key={current.id}
        request={current}
        onSubmit={onPromptSubmit}
        onCancel={onPromptCancel}
      />
    ) : (
      <ConfirmDialog key={current.id} request={current} onConfirm={onConfirm} onCancel={onCancel} />
    ),
    document.body,
  );
}
