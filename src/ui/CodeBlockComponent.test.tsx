/**
 * The code block's language picker (DSK-18): the app's own select, so it
 * follows the theme and can be used, with languages by their names. A language
 * the picker doesn't offer (a pasted block's) shows as it is and is kept.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { NodeViewProps } from '@tiptap/react';

vi.mock('@tiptap/react', () => ({
  NodeViewWrapper: ({ children, className }: { children: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
  NodeViewContent: () => <code />,
}));

import { CodeBlockComponent, codeLanguageItems } from './CodeBlockComponent';

afterEach(cleanup);

function renderBlock(language: string | null, isEditable = true) {
  const updateAttributes = vi.fn();
  const props = {
    node: { attrs: { language }, textContent: 'let x = 1;' },
    updateAttributes,
    editor: { isEditable },
  } as unknown as NodeViewProps;
  render(<CodeBlockComponent {...props} />);
  return updateAttributes;
}

const picker = () => screen.getByRole('button', { name: /^Code language:/ });

describe('the code block’s language picker', () => {
  it('names languages properly and stores their ids', () => {
    const updateAttributes = renderBlock('python');
    expect(picker().getAttribute('aria-label')).toBe('Code language: Python');
    fireEvent.keyDown(picker(), { key: 'Enter' });
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'C++' }));
    expect(updateAttributes).toHaveBeenCalledWith({ language: 'cpp' });
  });

  it('reads a block without a language as plain text', () => {
    renderBlock(null);
    expect(picker().getAttribute('aria-label')).toBe('Code language: Plain text');
  });

  it('keeps a language it doesn’t offer', () => {
    renderBlock('kotlin');
    expect(picker().getAttribute('aria-label')).toBe('Code language: kotlin');
    const items = codeLanguageItems('kotlin');
    expect(items[items.length - 1]).toEqual({ value: 'kotlin', label: 'kotlin' });
    expect(codeLanguageItems('rust').some((item) => item.value === 'kotlin')).toBe(false);
  });

  it('can’t be changed in a read-only document', () => {
    renderBlock('python', false);
    expect((picker() as HTMLButtonElement).disabled).toBe(true);
  });
});
