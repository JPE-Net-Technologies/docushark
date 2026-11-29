/**
 * Command palette — commands, the open document's pages, and documents, one
 * list.
 *
 * ## Many sources, one keyboard model
 *
 * Commands come from the command registry. Everything else the palette finds
 * comes from a result source (`palette/resultSources.ts`): documents (quick
 * open) and pages (DSK-263) register one each. Their results merge into a
 * single flat list that arrow keys traverse continuously; the section headings
 * are labels drawn between runs, not stops. A reader holding Down should never
 * have to notice that a boundary exists.
 *
 * ## What an empty query shows
 *
 * Recent commands, exactly as before. Pages and documents appear only once you
 * type: quick-open is something you go looking for, and putting them in the
 * default view would push the recents people already rely on below the fold.
 *
 * ## Which run comes first
 *
 * The run with the better best match: a name containing the query beats one
 * that only has its letters in order. Ties keep commands first, since the
 * palette's primary job is still running an action, then sources by rank.
 *
 * ## Styling
 *
 * Rows borrow the tile system's anatomy — an icon chip, then the title, then a
 * trailing value — so the palette and the Tools grid read as one vocabulary.
 * They are NOT tiles: a palette is a keyboard-driven filtered list, and a 2D
 * grid would break up/down semantics and make scan-while-typing harder.
 */

import { useState, useEffect, useRef, useCallback, useMemo } from 'react';

import {
  getPaletteCommands,
  recordRecent,
  getRecentCommandIds,
  fuzzyMatch,
  type Command,
} from '../engine/CommandRegistry';
import { useDocumentRegistry } from '../store/documentRegistry';
import { getResultSources, type MatchStrength, type PaletteResultItem, type PaletteResultSource } from './palette/resultSources';
import './palette/documentResults';
import './palette/pageResults';
import { Icon } from './icons';
import { device } from '../platform/device';
import './CommandPalette.css';

export interface CommandPaletteProps {
  isOpen: boolean;
  onClose: () => void;
}

type PaletteResult =
  | { kind: 'command'; id: string; command: Command }
  | { kind: 'item'; id: string; source: PaletteResultSource; item: PaletteResultItem };

/** Section label a result belongs under. Runs are drawn in encounter order. */
function sectionOf(r: PaletteResult): string {
  return r.kind === 'command' ? 'Commands' : r.source.section;
}

/** One run of results under a heading, with its best match. */
interface Run {
  results: PaletteResult[];
  strength: MatchStrength;
  /** Commands 0; sources by their rank, after. */
  rank: number;
}

export function CommandPalette({ isOpen, onClose }: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  // The registry loads in the background: a change re-runs the search.
  const entries = useDocumentRegistry((s) => s.entries);

  const commands = useMemo(() => {
    const all = getPaletteCommands();
    return all.filter((c) => !c.canExecute || c.canExecute());
  }, [isOpen]); // re-evaluate when palette opens

  const results = useMemo((): PaletteResult[] => {
    const q = query.trim();

    if (q === '') {
      // Unchanged from before documents existed: recents first, then the rest.
      const recentIds = getRecentCommandIds();
      const recent: Command[] = [];
      const rest: Command[] = [];
      for (const cmd of commands) {
        if (recentIds.includes(cmd.id)) recent.push(cmd);
        else rest.push(cmd);
      }
      recent.sort((a, b) => recentIds.indexOf(a.id) - recentIds.indexOf(b.id));
      return [...recent, ...rest].map((command) => ({ kind: 'command', id: command.id, command }));
    }

    const scored: Array<{ result: PaletteResult; score: number; strength: MatchStrength }> = [];
    for (const command of commands) {
      const labelMatch = fuzzyMatch(q, command.label);
      const catMatch = fuzzyMatch(q, command.category);
      if (labelMatch.match || catMatch.match) {
        const lower = q.toLowerCase();
        const contains = command.label.toLowerCase().includes(lower) || command.category.toLowerCase().includes(lower);
        scored.push({
          result: { kind: 'command', id: command.id, command },
          score: Math.max(labelMatch.score, catMatch.score),
          strength: contains ? 2 : 1,
        });
      }
    }
    scored.sort((a, b) => b.score - a.score);
    const runs: Run[] = [];
    if (scored.length > 0) {
      runs.push({
        results: scored.map((s) => s.result),
        strength: Math.max(...scored.map((s) => s.strength)) as MatchStrength,
        rank: 0,
      });
    }

    for (const source of getResultSources()) {
      const items = source.search(q).sort((a, b) => b.strength - a.strength || b.score - a.score).slice(0, source.limit);
      if (items.length === 0) continue;
      runs.push({
        results: items.map((item) => ({ kind: 'item', id: `${source.id}:${item.id}`, source, item })),
        strength: items[0]!.strength,
        rank: 1 + source.rank,
      });
    }

    runs.sort((a, b) => b.strength - a.strength || a.rank - b.rank);
    return runs.flatMap((run) => run.results);
    // `entries` is the trigger for searching again as documents load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, commands, entries]);

  useEffect(() => {
    if (isOpen) {
      setQuery('');
      setSelectedIndex(0);
      // Focus the search input after render — but NOT on touch, where it would
      // pop the on-screen keyboard and shove the layout up. On touch the palette
      // opens straight to the tappable command list; tapping the field still
      // focuses it to type.
      if (!device.isTouch()) {
        requestAnimationFrame(() => inputRef.current?.focus());
      }
    }
  }, [isOpen]);

  useEffect(() => {
    if (selectedIndex >= results.length) {
      setSelectedIndex(Math.max(0, results.length - 1));
    }
  }, [results.length, selectedIndex]);

  // Query by index rather than `children[i]`: section headings are children too,
  // so positional lookup drifts from the selection as soon as a heading renders.
  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>(`[data-result-index="${selectedIndex}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [selectedIndex, results]);

  // On touch the search field isn't focused (above), so a hardware keyboard's
  // Escape lands outside the palette and its own handler never hears it.
  useEffect(() => {
    if (!isOpen) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [isOpen, onClose]);

  const run = useCallback(
    (result: PaletteResult) => {
      onClose();
      // Defer so the palette closes first — an action that opens a dialog would
      // otherwise render it behind the closing overlay.
      requestAnimationFrame(() => {
        if (result.kind === 'command') {
          recordRecent(result.command.id);
          result.command.execute();
        } else {
          result.item.run();
        }
      });
    },
    [onClose],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      switch (e.key) {
        case 'ArrowDown':
          e.preventDefault();
          setSelectedIndex((i) => Math.min(i + 1, results.length - 1));
          break;
        case 'ArrowUp':
          e.preventDefault();
          setSelectedIndex((i) => Math.max(i - 1, 0));
          break;
        case 'Enter': {
          e.preventDefault();
          const result = results[selectedIndex];
          if (result) run(result);
          break;
        }
        case 'Escape':
          e.preventDefault();
          onClose();
          break;
      }
    },
    [results, selectedIndex, run, onClose],
  );

  if (!isOpen) return null;

  let lastSection: string | null = null;

  return (
    <div className="command-palette-overlay" onClick={onClose}>
      <div className="command-palette" onClick={(e) => e.stopPropagation()} onKeyDown={handleKeyDown}>
        <input
          ref={inputRef}
          className="command-palette-input"
          type="text"
          placeholder="Search commands, pages and documents…"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setSelectedIndex(0);
          }}
        />

        <div className="command-palette-list" ref={listRef}>
          {results.length === 0 ? (
            <div className="command-palette-empty">No matching commands, pages or documents</div>
          ) : (
            results.map((result, i) => {
              const section = sectionOf(result);
              const heading = section !== lastSection ? section : null;
              lastSection = section;
              return (
                <div key={`${result.kind}:${result.id}`} className="command-palette-run">
                  {heading && <div className="command-palette-section">{heading}</div>}
                  <button
                    data-result-index={i}
                    className={`command-palette-item ${i === selectedIndex ? 'selected' : ''}`}
                    onClick={() => run(result)}
                    onMouseEnter={() => setSelectedIndex(i)}
                  >
                    <span className="command-palette-chip" aria-hidden="true">
                      {result.kind === 'command'
                        ? (result.command.iconNode ??
                          (result.command.icon ? <Icon icon={result.command.icon} size={15} /> : null))
                        : result.item.icon}
                    </span>
                    <span className="command-palette-item-label">
                      {result.kind === 'command' ? result.command.label : result.item.label}
                    </span>
                    <span className="command-palette-item-meta">
                      {result.kind === 'command' ? (
                        <>
                          {result.command.shortcut && (
                            <kbd className="command-palette-shortcut">{result.command.shortcut}</kbd>
                          )}
                          <span className="command-palette-category">{result.command.category}</span>
                        </>
                      ) : (
                        result.item.meta && <span className="command-palette-category">{result.item.meta}</span>
                      )}
                    </span>
                  </button>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
