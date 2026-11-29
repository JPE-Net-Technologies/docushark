/**
 * Settings → Appearance → Your dictionary (DSK-92): the words the built-in
 * spell-checker accepts in every document on this device. "Add to dictionary"
 * on an underlined word fills it; here the words can be seen, added and
 * removed. Shown with the Custom checker, the only one that reads it.
 */

import { useState, type FormEvent } from 'react';
import { BookA, X } from 'lucide-react';
import { CustomTile } from '../tiles/Tile';
import { Icon } from '../icons';
import { useSpellingDictionaryStore, dictionaryWord } from '../../store/spellingDictionaryStore';

const collator = new Intl.Collator(undefined, { sensitivity: 'base' });

export function SpellingDictionaryTile() {
  const words = useSpellingDictionaryStore((s) => s.words);
  const addWord = useSpellingDictionaryStore((s) => s.addWord);
  const removeWord = useSpellingDictionaryStore((s) => s.removeWord);
  const [draft, setDraft] = useState('');
  const [problem, setProblem] = useState<string | null>(null);

  const sorted = [...words].sort(collator.compare);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const word = dictionaryWord(draft);
    if (!word) {
      setProblem(draft.trim() ? 'Add one word at a time, without spaces.' : null);
      return;
    }
    if (!addWord(word)) {
      setProblem(`“${word}” is already in your dictionary.`);
      return;
    }
    setDraft('');
    setProblem(null);
  };

  return (
    <CustomTile
      wide
      icon={BookA}
      label="Your dictionary"
      value={words.length === 1 ? '1 word' : `${words.length} words`}
      className="tile--dictionary"
      hint="Words you add are accepted in every document on this device."
    >
      <form className="spelling-dictionary-form" onSubmit={submit}>
        <input
          type="text"
          className="settings-form-input spelling-dictionary-input"
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            setProblem(null);
          }}
          placeholder="Add a word"
          aria-label="Word to add to your dictionary"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="done"
        />
        <button type="submit" className="storage-btn spelling-dictionary-add" disabled={!draft.trim()}>
          Add
        </button>
      </form>
      {problem && (
        <p className="spelling-dictionary-problem" role="status">
          {problem}
        </p>
      )}
      {sorted.length === 0 ? (
        <p className="spelling-dictionary-empty">
          No words yet. Choose <strong>Add to dictionary</strong> on an underlined word, or add one here.
        </p>
      ) : (
        <ul className="spelling-dictionary-list" aria-label="Your dictionary">
          {sorted.map((word) => (
            <li key={word} className="spelling-dictionary-word">
              <span className="spelling-dictionary-text">{word}</span>
              <button
                type="button"
                className="spelling-dictionary-remove"
                aria-label={`Remove ${word}`}
                title={`Remove ${word}`}
                onClick={() => removeWord(word)}
              >
                <Icon icon={X} size={14} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </CustomTile>
  );
}
