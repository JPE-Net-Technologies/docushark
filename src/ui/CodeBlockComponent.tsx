/**
 * CodeBlockComponent - React nodeView for code blocks.
 *
 * Renders the editable code (via NodeViewContent as a `<code>` inside `<pre>`)
 * plus a non-editable header with a language selector and a copy button. The
 * lowlight syntax-highlight decorations apply to the NodeViewContent exactly as
 * they would without a nodeView — this only adds chrome.
 */

import { useState } from 'react';
import { NodeViewWrapper, NodeViewContent } from '@tiptap/react';
import type { NodeViewProps } from '@tiptap/react';
import { CODE_BLOCK_LANGUAGES } from '../tiptap/codeBlockLanguages';
import { RichSelect, type RichSelectItem } from './components/RichSelect';
import './CodeBlockComponent.css';

/** How each language is named in the picker; the stored value is the id. */
const LANGUAGE_NAMES: Record<(typeof CODE_BLOCK_LANGUAGES)[number], string> = {
  plaintext: 'Plain text',
  bash: 'Bash',
  c: 'C',
  cpp: 'C++',
  csharp: 'C#',
  css: 'CSS',
  go: 'Go',
  html: 'HTML',
  java: 'Java',
  javascript: 'JavaScript',
  json: 'JSON',
  markdown: 'Markdown',
  python: 'Python',
  rust: 'Rust',
  sql: 'SQL',
  typescript: 'TypeScript',
  xml: 'XML',
  yaml: 'YAML',
};

const LANGUAGE_ITEMS: RichSelectItem<string>[] = CODE_BLOCK_LANGUAGES.map((id) => ({
  value: id,
  label: LANGUAGE_NAMES[id],
}));

/**
 * The picker's options. A language the picker doesn't offer (a pasted or
 * imported block's) is listed as it is, so it shows and survives.
 */
export function codeLanguageItems(language: string): RichSelectItem<string>[] {
  return LANGUAGE_ITEMS.some((item) => item.value === language)
    ? LANGUAGE_ITEMS
    : [...LANGUAGE_ITEMS, { value: language, label: language }];
}

export function CodeBlockComponent({ node, updateAttributes, editor }: NodeViewProps) {
  const language = (node.attrs['language'] as string | null) || 'plaintext';
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(node.textContent);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard can be blocked (permissions / insecure context) — ignore.
    }
  };

  return (
    <NodeViewWrapper className="code-block">
      <div className="code-block-header" contentEditable={false}>
        <RichSelect
          className="code-block-lang"
          value={language}
          items={codeLanguageItems(language)}
          onChange={(next) => updateAttributes({ language: next })}
          label="Code language"
          disabled={!editor.isEditable}
        />
        <button
          type="button"
          className="code-block-copy"
          onClick={copy}
          onMouseDown={(e) => e.preventDefault()}
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre className="tiptap-code-block">
        <NodeViewContent as="code" />
      </pre>
    </NodeViewWrapper>
  );
}
