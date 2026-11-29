/**
 * The choices offered for shape settings, as items for the app's own select
 * (DSK-93). One list per setting, so the Properties panel's two icon editors
 * and the icon list editor can't drift apart.
 */
import { CornerDownRight, Minus, Spline } from 'lucide-react';
import type { RichSelectItem } from './components/RichSelect';
import type { SegmentedOption } from './components/SegmentedControl';
import { Icon } from './icons';
import type {
  ArrowStyle,
  ERDCardinality,
  IconBadgeShape,
  IconDisplayMode,
  IconPosition,
  LineStyle,
  RoutingMode,
  UMLClassMarker,
} from '../shapes/Shape';
import type { UMLClassMember } from '../shapes/library/umlClassShapes';

export const ICON_DISPLAY_MODE_ITEMS: RichSelectItem<IconDisplayMode>[] = [
  { value: 'inside', label: 'Inside' },
  { value: 'badge', label: 'Badge' },
  { value: 'icon-only', label: 'Icon Only' },
];

export const ICON_POSITION_ITEMS: RichSelectItem<IconPosition>[] = [
  { value: 'top-left', label: 'Top Left', group: 'Corners' },
  { value: 'top-right', label: 'Top Right', group: 'Corners' },
  { value: 'bottom-left', label: 'Bottom Left', group: 'Corners' },
  { value: 'bottom-right', label: 'Bottom Right', group: 'Corners' },
  { value: 'top', label: 'Top Center', group: 'Edges' },
  { value: 'bottom', label: 'Bottom Center', group: 'Edges' },
  { value: 'left', label: 'Left Center', group: 'Edges' },
  { value: 'right', label: 'Right Center', group: 'Edges' },
  { value: 'center', label: 'Center', group: 'Other' },
  { value: 'top-left-outer', label: 'Top Left (Outside)', group: 'Outside' },
  { value: 'top-right-outer', label: 'Top Right (Outside)', group: 'Outside' },
  { value: 'bottom-left-outer', label: 'Bottom Left (Outside)', group: 'Outside' },
  { value: 'bottom-right-outer', label: 'Bottom Right (Outside)', group: 'Outside' },
];

export const ICON_BADGE_SHAPE_ITEMS: RichSelectItem<IconBadgeShape>[] = [
  { value: 'circle', label: 'Circle' },
  { value: 'rounded-rect', label: 'Rounded' },
  { value: 'square', label: 'Square' },
];

export const LINE_STYLE_ITEMS: RichSelectItem<LineStyle>[] = [
  { value: 'solid', label: 'Solid' },
  { value: 'dashed', label: 'Dashed' },
];

export const ARROW_STYLE_ITEMS: RichSelectItem<ArrowStyle>[] = [
  { value: 'none', label: 'None' },
  { value: 'triangle', label: 'Triangle' },
  { value: 'open', label: 'Open' },
  { value: 'diamond', label: 'Diamond' },
];

export const UML_MARKER_ITEMS: RichSelectItem<UMLClassMarker>[] = [
  { value: 'none', label: 'None' },
  { value: 'arrow', label: 'Arrow (navigable)' },
  { value: 'triangle', label: 'Triangle (inheritance)' },
  { value: 'triangle-filled', label: 'Triangle Filled' },
  { value: 'diamond', label: 'Diamond (aggregation)' },
  { value: 'diamond-filled', label: 'Diamond Filled (composition)' },
  { value: 'circle', label: 'Circle (interface)' },
  { value: 'socket', label: 'Socket (required interface)' },
];

export const ERD_CARDINALITY_ITEMS: RichSelectItem<ERDCardinality>[] = [
  { value: 'none', label: 'None (Arrow)' },
  { value: 'one', label: 'One (|)' },
  { value: 'many', label: "Many (Crow's Foot)" },
  { value: 'zero-one', label: 'Zero or One (o|)' },
  { value: 'zero-many', label: 'Zero or Many (o<)' },
  { value: 'one-many', label: 'One or Many (|<)' },
];

type Visibility = UMLClassMember['visibility'];

/** What each UML visibility symbol means, for the menu and for screen readers. */
export const UML_VISIBILITY_NAMES: Record<Visibility, string> = {
  '+': 'Public',
  '-': 'Private',
  '#': 'Protected',
  '~': 'Package',
};

/** The trigger shows the symbol, as the member row reads; the menu names it too. */
export const UML_VISIBILITY_ITEMS: RichSelectItem<Visibility>[] = (['+', '-', '#', '~'] as const).map(
  (symbol) => ({
    value: symbol,
    label: symbol,
    keywords: UML_VISIBILITY_NAMES[symbol],
    render: () => (
      <span className="uml-visibility-option">
        <span className="uml-visibility-symbol">{symbol}</span> {UML_VISIBILITY_NAMES[symbol]}
      </span>
    ),
  }),
);

/** Connector routing, as a segmented radio like the connector type beside it (DSK-93). */
export const ROUTING_MODE_OPTIONS: ReadonlyArray<SegmentedOption<RoutingMode>> = [
  { value: 'straight', label: 'Straight', title: 'Straight line', icon: <Icon icon={Minus} size={14} /> },
  {
    value: 'orthogonal',
    label: 'Orthogonal',
    title: 'Right-angled turns',
    icon: <Icon icon={CornerDownRight} size={14} />,
  },
  { value: 'curved', label: 'Curved', title: 'Smooth curve', icon: <Icon icon={Spline} size={14} /> },
];
