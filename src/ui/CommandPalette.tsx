/**
 * Command palette — commands, the open document's pages, and documents, one
 * list.
 *
 * ## Many sources, one keyboard model
 *
 * Commands come from the command registry. Everything else the palette finds
 * comes from a result source (`palette/resultSources.ts`): documents (quick
 * open) and pages (DSK-263) register one each. Their results merge into a
 * single flat list that arrow keys traverse continuously, wrapping at either
 * end; the section headings are labels drawn between runs, not stops. A reader
 * holding Down should never have to notice that a boundary exists.
 *
 * ## What an empty query shows
 *
 * Commands only: the ones you ran recently under "Recent", then the rest
 * under their categories (Editing, View, …), so the list can be browsed as
 * well as searched. Pages and documents appear only once you type: quick-open
 * is something you go looking for, and putting them in the default view would
 * push the recents people already rely on below the fold.
 *
 * ## Matching
 *
 * `palette/match.ts`: a name that contains the query, has its letters in
 * order, or matches each of several words in any order ("radial layout" finds
 * "Auto-layout selection (radial)"). The letters that matched are bold.
 *
 * ## Which run comes first
 *
 * The run with the better best match: a name containing the query beats one
 * that only has its letters in order. Ties keep commands first, since the
 * palette's primary job is still running an action, then sources by rank.
 *
 * ## Focus
 *
 * The search field keeps focus while the palette is open. Rows are the options
 * of a listbox, named to assistive tech through `aria-activedescendant`, not
 * tab stops, and pressing on one doesn't take focus from the field. Closing
 * gives focus back to what had it before (`useReturnFocus`, DSK-299), before
 * the chosen command runs; until then a closed palette left focus on the page
 * body, where the canvas's shortcuts don't reach.
 *
 * ## Styling
 *
 * Rows borrow the tile system's anatomy — an icon chip, then the title, then a
 * trailing value — so the palette and the Tools grid read as one vocabulary.
 * They are NOT tiles: a palette is a keyboard-driven filtered list, and a 2D
 * grid would break up/down semantics and make scan-while-typing harder. The
 * pointer moves the selection only when it moves, so a list scrolling under a
 * resting pointer never takes the keyboard's place.
 */

import { useState, useEffect, useRef, useCallback, useMemo, useId, type ReactNode } from 'react';
import { Search } from 'lucide-react';

import { getPaletteCommands, recordRecent, getRecentCommandIds, type Command } from '../engine/CommandRegistry';
import { useDocumentRegistry } from '../store/documentRegistry';
import {
  getResultSources,
  type MatchRange,
  type MatchStrength,
  type PaletteResultItem,
  type PaletteResultSource,
} from './palette/resultSources';
import { matchTexts } from './palette/match';
import './palette/documentResults';
import './palette/pageResults';
import './palette/frameResults';
import { Icon } from './icons';
import { useReturnFocus } from './layout/useReturnFocus';
import { device } from '../platform/device';
import './CommandPalette.css';

export interface CommandPaletteProps {
  isOpen: boolean;
  onClose: () => void;
}

/** The heading over commands run recently, when nothing is typed. */
export const RECENT_SECTION = 'Recent';
/** The heading over the commands that match what's typed. */
export const COMMANDS_SECTION = 'Commands';

type PaletteResult =
  | { kind: 'command'; id: string; section: string; command: Command; highlights: readonly MatchRange[] }
  | { kind: 'item'; id: string; section: string; source: PaletteResultSource; item: PaletteResultItem };

/** One run of results under a heading, with its best match. */
interface Run {
  results: PaletteResult[];
  strength: MatchStrength;
  /** Commands 0; sources by their rank, after. */
  rank: number;
}

/** Consecutive results under one heading, as drawn. `index` is the place in the flat list. */
interface Section {
  title: string;
  rows: Array<{ result: PaletteResult; index: number }>;
}

function commandResult(command: Command, section: string, highlights: readonly MatchRange[] = []): PaletteResult {
  return { kind: 'command', id: command.id, section, command, highlights };
}

/**
 * The list for an empty query: recent commands, then the rest under their
 * categories, which come in the order the registry first lists them. A recent
 * command isn't repeated under its category, so Down never visits it twice.
 */
function browseList(commands: Command[]): PaletteResult[] {
  const recentIds = getRecentCommandIds();
  const recent = commands
    .filter((c) => recentIds.includes(c.id))
    .sort((a, b) => recentIds.indexOf(a.id) - recentIds.indexOf(b.id));
  const byCategory = new Map<string, Command[]>();
  for (const command of commands) {
    if (recentIds.includes(command.id)) continue;
    const list = byCategory.get(command.category);
    if (list) list.push(command);
    else byCategory.set(command.category, [command]);
  }
  return [
    ...recent.map((c) => commandResult(c, RECENT_SECTION)),
    ...[...byCategory].flatMap(([category, list]) => list.map((c) => commandResult(c, category))),
  ];
}

/** The list for a typed query: matching commands and each source's results, the better run first. */
function searchList(q: string, commands: Command[]): PaletteResult[] {
  const scored: Array<{ result: PaletteResult; score: number; strength: MatchStrength }> = [];
  for (const command of commands) {
    const match = matchTexts(q, [command.label, command.category]);
    if (!match) continue;
    scored.push({
      result: commandResult(command, COMMANDS_SECTION, match.highlights),
      score: match.score,
      strength: match.strength,
    });
  }
  // A name containing the query before one that only spells it, as for the runs.
  scored.sort((a, b) => b.strength - a.strength || b.score - a.score);
  const runs: Run[] = [];
  if (scored.length > 0) {
    runs.push({ results: scored.map((s) => s.result), strength: scored[0]!.strength, rank: 0 });
  }

  for (const source of getResultSources()) {
    const items = source.search(q).sort((a, b) => b.strength - a.strength || b.score - a.score).slice(0, source.limit);
    if (items.length === 0) continue;
    runs.push({
      results: items.map((item) => ({ kind: 'item', id: `${source.id}:${item.id}`, section: source.section, source, item })),
      strength: items[0]!.strength,
      rank: 1 + source.rank,
    });
  }

  runs.sort((a, b) => b.strength - a.strength || a.rank - b.rank);
  return runs.flatMap((run) => run.results);
}

/** Split the flat list into its runs under each heading. */
function sectionsOf(results: PaletteResult[]): Section[] {
  const sections: Section[] = [];
  results.forEach((result, index) => {
    const last = sections[sections.length - 1];
    if (last && last.title === result.section) last.rows.push({ result, index });
    else sections.push({ title: result.section, rows: [{ result, index }] });
  });
  return sections;
}

/**
 * `text` with the matched ranges in bold. A span, not <mark>: screen readers
 * announce a mark as "highlighted", which would break up every option's name.
 */
function Highlighted({ text, ranges }: { text: string; ranges: readonly MatchRange[] | undefined }) {
  if (!ranges || ranges.length === 0) return <>{text}</>;
  const parts: ReactNode[] = [];
  let at = 0;
  for (const [start, end] of ranges) {
    if (start > at) parts.push(text.slice(at, start));
    parts.push(
      <span key={start} className="command-palette-match">
        {text.slice(start, end)}
      </span>,
    );
    at = end;
  }
  if (at < text.length) parts.push(text.slice(at));
  return <>{parts}</>;
}

export function CommandPalette({ isOpen, onClose }: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const baseId = useId();
  const listId = `${baseId}-results`;
  const optionId = (index: number) => `${baseId}-option-${index}`;
  // The registry loads in the background: a change re-runs the search.
  const entries = useDocumentRegistry((s) => s.entries);

  useReturnFocus(isOpen);

  const commands = useMemo(() => {
    const all = getPaletteCommands();
    return all.filter((c) => !c.canExecute || c.canExecute());
  }, [isOpen]); // re-evaluate when palette opens

  const browsing = query.trim() === '';
  const results = useMemo(
    (): PaletteResult[] => (browsing ? browseList(commands) : searchList(query.trim(), commands)),
    // `entries` is the trigger for searching again as documents load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [query, browsing, commands, entries],
  );

  useEffect(() => {
    if (isOpen) {
      setQuery('');
      setSelectedIndex(0);
      // Focus the search input now, not a frame later: keys typed straight
      // after Ctrl+K went to the canvas until the frame came. After a key or a
      // click, React runs this effect as the palette opens, before the next
      // key arrives. NOT on touch, where it would pop the on-screen keyboard
      // and shove the layout up: the palette opens straight to the tappable
      // command list there, and tapping the field still focuses it to type.
      if (!device.isTouch()) inputRef.current?.focus();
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
      if (e.key === 'Escape' && !e.defaultPrevented && !e.isComposing) onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [isOpen, onClose]);

  const run = useCallback(
    (result: PaletteResult) => {
      onClose();
      // Defer so the palette closes first — an action that opens a dialog would
      // otherwise render it behind the closing overlay. Closing has given focus
      // back by then, so a command that moves focus itself has the last word.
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
      // Enter and Escape belong to an input method while it composes (choosing
      // a candidate, cancelling it), not to the palette.
      if (e.nativeEvent.isComposing) return;
      const count = results.length;
      switch (e.key) {
        case 'ArrowDown':
          e.preventDefault();
          if (count > 0) setSelectedIndex((i) => (i + 1) % count);
          break;
        case 'ArrowUp':
          e.preventDefault();
          if (count > 0) setSelectedIndex((i) => (i - 1 + count) % count);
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
        case 'Tab':
          // The field is the palette's only stop; Tab would leave for the page
          // behind the overlay.
          e.preventDefault();
          break;
      }
    },
    [results, selectedIndex, run, onClose],
  );

  if (!isOpen) return null;

  const selected = results[selectedIndex];

  return (
    <div className="command-palette-overlay" onClick={onClose}>
      <div
        className="command-palette"
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        <div className="command-palette-search">
          <Icon icon={Search} size={16} className="command-palette-search-icon" aria-hidden="true" />
          <input
            ref={inputRef}
            className="command-palette-input"
            type="text"
            role="combobox"
            aria-label="Search commands, pages and documents"
            aria-expanded={results.length > 0}
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={selected ? optionId(selectedIndex) : undefined}
            placeholder="Search commands, pages and documents…"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedIndex(0);
            }}
          />
        </div>

        <div className="command-palette-list" id={listId} role="listbox" aria-label="Results" ref={listRef}>
          {sectionsOf(results).map((section) => {
            const headingId = `${baseId}-heading-${section.rows[0]!.index}`;
            return (
              <div key={headingId} className="command-palette-group" role="group" aria-labelledby={headingId}>
                <div id={headingId} className="command-palette-section" aria-hidden="true">
                  {section.title}
                </div>
                {section.rows.map(({ result, index }) => (
                  <button
                    key={`${result.kind}:${result.id}`}
                    id={optionId(index)}
                    type="button"
                    role="option"
                    aria-selected={index === selectedIndex}
                    tabIndex={-1}
                    data-result-index={index}
                    className={`command-palette-item ${index === selectedIndex ? 'selected' : ''}`}
                    // Keep focus in the search field: the click runs the row anyway.
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseMove={() => {
                      if (index !== selectedIndex) setSelectedIndex(index);
                    }}
                    onClick={() => run(result)}
                  >
                    <span className="command-palette-chip" aria-hidden="true">
                      {result.kind === 'command'
                        ? (result.command.iconNode ??
                          (result.command.icon ? <Icon icon={result.command.icon} size={15} /> : null))
                        : result.item.icon}
                    </span>
                    <span className="command-palette-item-label">
                      {result.kind === 'command' ? (
                        <Highlighted text={result.command.label} ranges={result.highlights} />
                      ) : (
                        <Highlighted text={result.item.label} ranges={result.item.highlights} />
                      )}
                    </span>
                    <span className="command-palette-item-meta">
                      {result.kind === 'command' ? (
                        <>
                          {result.command.shortcut && (
                            <kbd className="command-palette-shortcut">{result.command.shortcut}</kbd>
                          )}
                          {/* Under its own category's heading, the category would say it twice. */}
                          {result.section !== result.command.category && (
                            <span className="command-palette-category">{result.command.category}</span>
                          )}
                        </>
                      ) : (
                        result.item.meta && <span className="command-palette-category">{result.item.meta}</span>
                      )}
                    </span>
                  </button>
                ))}
              </div>
            );
          })}
        </div>
        {results.length === 0 && (
          <div className="command-palette-empty" role="status">
            No commands, pages or documents match “{query.trim()}”
          </div>
        )}

        {!device.isTouch() && (
          <div className="command-palette-footer" aria-hidden="true">
            <span>
              <kbd>↑</kbd>
              <kbd>↓</kbd> Move
            </span>
            <span>
              <kbd>↵</kbd> {selected?.kind === 'item' ? 'Open' : 'Run'}
            </span>
            <span>
              <kbd>Esc</kbd> Close
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
