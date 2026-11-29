/**
 * The writing ribbon's Home groups in the person's order (DSK-255): move a
 * group by dragging its handle, or with the arrow keys on it; Reset goes back
 * to the default. However they're arranged, the rarest groups still fold into
 * More tools first in a narrow panel (each group's fold priority).
 */
import { useMemo } from 'react';
import { GripVertical } from 'lucide-react';
import { useUIPreferencesStore } from '../../store/uiPreferencesStore';
import { HOME_GROUP_LABELS, HOME_GROUP_ORDER, normalizeHomeOrder, type HomeGroup } from '../formatCatalogue';
import { ReorderableList } from '../properties/ReorderableList';

const isDefaultOrder = (order: readonly HomeGroup[]) => order.every((group, index) => group === HOME_GROUP_ORDER[index]);

export function RibbonOrderSettings() {
  const stored = useUIPreferencesStore((s) => s.ribbonHomeOrder);
  const setRibbonHomeOrder = useUIPreferencesStore((s) => s.setRibbonHomeOrder);
  const order = useMemo(() => normalizeHomeOrder(stored), [stored]);

  const move = (from: number, to: number) => {
    const next = [...order];
    const [moved] = next.splice(from, 1);
    if (!moved) return;
    next.splice(to, 0, moved);
    // The default is stored as no order, so groups added later land in place.
    setRibbonHomeOrder(isDefaultOrder(next) ? null : next);
  };

  return (
    <section className="layout-settings-section">
      <h4>Writing ribbon</h4>
      <p className="layout-settings-section-hint">
        The order of the Home tab's groups. In a narrow panel the ones used least fold into More tools (…) first, wherever you put
        them.
      </p>
      <ReorderableList
        items={order}
        getKey={(group) => group}
        onReorder={move}
        listClassName="ribbon-order-list"
        rowClassName="ribbon-order-row"
        renderItem={(group, _index, handleProps) => (
          <>
            <span className="ribbon-order-handle" {...handleProps} aria-label={`Move ${HOME_GROUP_LABELS[group]}`}>
              <GripVertical size={14} aria-hidden="true" />
            </span>
            <span className="ribbon-order-name">{HOME_GROUP_LABELS[group]}</span>
          </>
        )}
      />
      <button type="button" className="layout-settings-reset" disabled={stored === null} onClick={() => setRibbonHomeOrder(null)}>
        Reset to the default order
      </button>
    </section>
  );
}
