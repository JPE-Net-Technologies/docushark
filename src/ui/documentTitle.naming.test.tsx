/**
 * The document title on the toolbar and the phone chip, for a document that
 * isn't named yet (DSK-209).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';
import { usePersistenceStore, UNTITLED_DOCUMENT_NAME } from '../store/persistenceStore';
import { useDocumentNamingStore } from '../services/documentNaming';
import { DocumentInfo } from './UnifiedToolbar';
import { MobileDocumentInfo } from './mobile/MobileDocumentInfo';

const rename = vi.fn((name: string) => usePersistenceStore.setState({ currentDocumentName: name }));

beforeEach(() => {
  rename.mockClear();
  usePersistenceStore.setState({ currentDocumentName: UNTITLED_DOCUMENT_NAME, currentDocumentId: 'doc-1', renameDocument: rename });
  useDocumentNamingStore.setState({ suggestion: 'Quarterly Report' });
});

afterEach(cleanup);

describe('toolbar title (DSK-209)', () => {
  it('says the document is unnamed, and opens with the suggestion', () => {
    render(<DocumentInfo />);
    const button = screen.getByTitle('Name this document');
    expect(button.classList.contains('is-untitled')).toBe(true);
    expect(button.querySelector('svg')).not.toBeNull();
    fireEvent.click(button);
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('Quarterly Report');
  });

  it('keeps the old name when left without editing, and takes the suggestion on Enter', () => {
    render(<DocumentInfo />);
    fireEvent.click(screen.getByTitle('Name this document'));
    fireEvent.blur(screen.getByRole('textbox'));
    expect(rename).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTitle('Name this document'));
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    expect(rename).toHaveBeenCalledWith('Quarterly Report');
  });

  it('opens when the name prompt asks it to', () => {
    render(<DocumentInfo />);
    act(() => useDocumentNamingStore.getState().requestTitleEdit());
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('Quarterly Report');
  });

  it('shows a named document plainly', () => {
    usePersistenceStore.setState({ currentDocumentName: 'Board minutes' });
    render(<DocumentInfo />);
    const button = screen.getByTitle('Click to rename');
    expect(button.classList.contains('is-untitled')).toBe(false);
    fireEvent.click(button);
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('Board minutes');
  });
});

describe('phone title chip (DSK-209)', () => {
  it('opens with the suggestion; closing without editing keeps the old name; Enter takes it', () => {
    render(<MobileDocumentInfo />);
    const chip = screen.getByTitle('Name this document');
    expect(chip.classList.contains('is-untitled')).toBe(true);

    fireEvent.click(chip);
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('Quarterly Report');
    fireEvent.pointerDown(document.body);
    expect(rename).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTitle('Name this document'));
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    expect(rename).toHaveBeenCalledWith('Quarterly Report');
  });

  it('opens when the name prompt asks it to', () => {
    render(<MobileDocumentInfo />);
    act(() => useDocumentNamingStore.getState().requestTitleEdit());
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('Quarterly Report');
  });
});

/**
 * DSK-290: on a phone a new name didn't submit. The popover had no button to
 * confirm, and the keyboard's Done only closes the keyboard.
 */
describe('phone title chip: confirming a new name (DSK-290)', () => {
  beforeEach(() => {
    usePersistenceStore.setState({ currentDocumentName: 'Old name' });
  });

  function openAndType(value: string) {
    render(<MobileDocumentInfo />);
    fireEvent.click(screen.getByRole('button', { name: /^Document:/ }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value } });
  }

  it('has a Rename button that renames and closes', () => {
    openAndType('New name');
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    expect(rename).toHaveBeenCalledTimes(1);
    expect(rename).toHaveBeenCalledWith('New name');
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it("renames when the field's form is submitted, as a phone keyboard's return does", () => {
    openAndType('New name');
    fireEvent.submit(screen.getByRole('textbox').closest('form')!);
    expect(rename).toHaveBeenCalledWith('New name');
  });

  it("keeps an edited name when the field loses focus, as the keyboard's Done does", () => {
    openAndType('New name');
    fireEvent.blur(screen.getByRole('textbox'));
    expect(rename).toHaveBeenCalledWith('New name');
    expect(screen.getByRole('textbox')).toBeTruthy();
  });

  it('Escape keeps the old name, even as the field loses focus while the popover closes', () => {
    openAndType('New name');
    const field = screen.getByRole('textbox');
    // The blur a browser sends as the popover closes, in the same tick as the
    // Escape, while the field is still on the page.
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      field.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(rename).not.toHaveBeenCalled();
    expect(screen.queryByRole('textbox')).toBeNull();
  });
});
