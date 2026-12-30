import { useState, useCallback, useEffect, useRef, useMemo } from 'react';
import { commandShortcut } from '../engine/CommandRegistry';
import { ChevronsDownUp, ChevronsUpDown, MousePointerClick, ArrowRight, GitFork, Square, Blend } from 'lucide-react';
import { useSessionStore } from '../store/sessionStore';
import { useDocumentStore } from '../store/documentStore';
import { pushEditHistory } from '../store/historyStore';
import { isActiveDocReadOnly, useActiveDocReadOnly } from '../store/documentRegistry';
import { useUIPreferencesStore } from '../store/uiPreferencesStore';
import { useActivePanelState, useLayoutActions } from './layout/useLayout';
import {
  Shape,
  isRectangle,
  isEllipse,
  isLine,
  isText,
  isGroup,
  isConnector,
  isLibraryShape,
  isFile,
  GroupShape,
  LibraryShape,
  FileShape,
  TextAlign,
  VerticalAlign,
  RoutingMode,
  IconPosition,
  IconDisplayMode,
  IconBadgeShape,
  IconConfig,
  DEFAULT_BADGE_CONFIG,
  ERDCardinality,
  ConnectorType,
  LineStyle,
  UMLClassMarker,
  ArrowStyle,
  resolveArrowStyle,
} from '../shapes/Shape';
import type { LabelOverflow } from '../shapes/label/LabelSpec';
import type { ERDEntityMember, ERDEntityCustomProps } from '../shapes/library/erdShapes';
import type { UMLClassMember } from '../shapes/library/umlClassShapes';
import { withGrowToFit, withGrowToFitUpdate } from '../shapes/library/growToFit';
import { PropertySection } from './PropertySection';
import { CompactColorInput } from './CompactColorInput';
import { AlignmentPanel } from './AlignmentPanel';
import { StyleProfilePanel } from './StyleProfilePanel';
import { useNoteFlyoutUse } from './hints/flyoutUse';
import { StyleRow } from './styleProfile/StyleRow';
import { ProfileDeparturesProvider, ProfileProp } from './styleProfile/ProfileDepartures';
import { IconPicker } from './IconPicker';
import { NumberInput } from './NumberInput';
import { PatternPicker } from './PatternPicker';
import { ShadowEditor } from './ShadowEditor';
import { BorderStylePicker } from './BorderStylePicker';
import { LabelPositionPicker } from './LabelPositionPicker';
import { IconListEditor } from './IconListEditor';
import { DisplayAsIconToggle } from './DisplayAsIconToggle';
import { ReorderableList } from './properties/ReorderableList';
import { shapeRegistry } from '../shapes/ShapeRegistry';
// GroupStyles types are used via the PatternPicker, ShadowEditor, LabelPositionPicker components
import type { ShapeMetadata, PropertyDefinition, PropertySection as PropertySectionType } from '../shapes/ShapeMetadata';
import { propertyDefault } from '../shapes/ShapeMetadata';
import { replaceFileContents } from '../services/FileReplaceService';
import { formatFileSize } from '../utils/byteSize';
import { getFileTypeLucideIcon } from '../utils/fileTypeIcons';
import { centeredIconRenderSize, iconOnlyLabelOffsetY } from '../utils/iconRenderer';
import { Icon } from './icons';
import { SegmentedControl, type SegmentedOption } from './components/SegmentedControl';
import { CompactSelect } from './components/CompactSelect';
import { RichSelect } from './components/RichSelect';
import {
  ARROW_STYLE_ITEMS,
  ERD_CARDINALITY_ITEMS,
  ICON_BADGE_SHAPE_ITEMS,
  ICON_DISPLAY_MODE_ITEMS,
  ICON_POSITION_ITEMS,
  LINE_STYLE_ITEMS,
  ROUTING_MODE_OPTIONS,
  UML_MARKER_ITEMS,
  UML_VISIBILITY_ITEMS,
  UML_VISIBILITY_NAMES,
} from './shapeOptionItems';
import { FontSelect } from './FontSelect';
import { FOLLOW_DOCUMENT_FONT } from '../fonts/fontFamily';
import './PropertyPanel.css';
import { LayerPanel } from './LayerPanel';
import { SharedPanelTabs, SIDE_PANEL_TABPANEL_ID, sidePanelTabElementId } from './layout/SidePanelTabs';
import { EdgeResizeHandle } from './layout/EdgeResizeHandle';
import { PanelUnpinButton } from './layout/PanelUnpinButton';
import { RowGrip } from './components/RowGrip';

/** Connector "Type" options for the icon'd radio (semantic marker style). */
const CONNECTOR_TYPE_OPTIONS: ReadonlyArray<SegmentedOption<ConnectorType>> = [
  { value: 'default', label: 'Arrows', title: 'Default arrows', icon: <Icon icon={ArrowRight} size={14} /> },
  { value: 'erd', label: 'ERD', title: "ERD (Crow's Foot)", icon: <Icon icon={GitFork} size={14} /> },
  { value: 'uml-class', label: 'UML', title: 'UML Class Diagram', icon: <Icon icon={Square} size={14} /> },
];

/** Sentinel value indicating mixed values across selected shapes */
const MIXED = Symbol('mixed');

/**
 * Get the value of a property across multiple shapes.
 * Returns MIXED symbol if values differ, or the common value if all the same.
 */
function getSharedValue<T>(shapes: Shape[], getter: (s: Shape) => T): T | typeof MIXED {
  if (shapes.length === 0) return MIXED;
  const first = getter(shapes[0]!);
  for (let i = 1; i < shapes.length; i++) {
    if (getter(shapes[i]!) !== first) return MIXED;
  }
  return first;
}

/** Constraints for panel width. MAX must stay in sync with the
 *  `.flyout-panel-body` max-width in layout/FlyoutPanel.css — the flyout body
 *  sizes from the same store slot, so a lower cap on either side wins. */
const MIN_WIDTH = 180;
const MAX_WIDTH = 640;

/**
 * A small colour chip used in a collapsed section's header summary so the user
 * can see the current fill/stroke without expanding the section.
 */
function SummarySwatch({ color }: { color?: string | null }) {
  if (!color || color === 'transparent') {
    return <span className="summary-swatch summary-swatch-none" title="None" aria-hidden="true" />;
  }
  if (color === 'auto') {
    return <span className="summary-swatch summary-swatch-auto" title="Auto" aria-hidden="true" />;
  }
  return <span className="summary-swatch" style={{ backgroundColor: color }} aria-hidden="true" />;
}

/**
 * Compact number input component - wrapper around NumberInput for consistency.
 */
function CompactNumberInput({
  label,
  value,
  onChange,
  min,
  max,
  step = 1,
  suffix,
}: {
  label: string;
  value: number;
  onChange: (value: number) => void;
  min?: number;
  max?: number;
  step?: number;
  suffix?: string;
}) {
  return (
    <NumberInput
      label={label}
      value={value}
      onChange={onChange}
      step={step}
      {...(min !== undefined && { min })}
      {...(max !== undefined && { max })}
      {...(suffix !== undefined && { suffix })}
    />
  );
}

/**
 * Compact slider input component.
 */
function CompactSliderInput({
  label,
  value,
  onChange,
  min = 0,
  max = 1,
  step = 0.05,
  formatValue,
}: {
  label: string;
  value: number;
  onChange: (value: number) => void;
  min?: number;
  max?: number;
  step?: number;
  formatValue?: (value: number) => string;
}) {
  const displayValue = formatValue ? formatValue(value) : value.toString();

  return (
    <div className="compact-slider-row">
      <label className="compact-slider-label">{label}</label>
      <input
        type="range"
        value={value}
        onChange={(e) => onChange(parseFloat(e.target.value))}
        className="compact-slider"
        min={min}
        max={max}
        step={step}
      />
      <span className="compact-slider-value">{displayValue}</span>
    </div>
  );
}

/**
 * Info row for read-only values.
 */
function InfoRow({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="info-row">
      <span className="info-label">{label}</span>
      <span className="info-value">{value}</span>
    </div>
  );
}

/**
 * Quick bar — the handful of properties worth reaching without hunting for the
 * right group, pinned above the scrolling section list so they stay reachable
 * however far you have scrolled and whichever sections are collapsed.
 *
 * Driven off `BaseShape` (fill / stroke / opacity) rather than a per-type list
 * of "primary" properties, because the panel has two rendering paths: core
 * shapes (rectangle, ellipse, text, connector…) render from hand-written JSX
 * below, while library shapes render from `ShapeMetadata.properties`. A
 * `primary` flag on the metadata would therefore only ever surface on library
 * shapes — half the panel. These three fields are the intersection that always
 * exists, so the bar cannot drift out of step with either path or rot when a
 * shape type is added.
 *
 * The fill/stroke visibility conditions are copied from the Appearance section
 * below rather than tightened: the bar is a shortcut to those controls, so it
 * must show exactly what the section shows. (A line keeps a non-null `fill`
 * it never paints, and both surfaces offer it — consistently.)
 */
function PropertyQuickBar({
  shape,
  selectedShapes,
  onBulkUpdate,
}: {
  shape: Shape;
  selectedShapes: Shape[];
  onBulkUpdate: (updates: Partial<Shape>) => void;
}) {
  // Text uses `fill` as its glyph colour, so it shows even when null.
  const isTextShape = isText(shape);
  const showFill = shape.fill !== null || isTextShape;
  const showStroke = shape.stroke !== null;

  const mixed = (getter: (s: Shape) => unknown) =>
    getSharedValue(selectedShapes, getter) === MIXED;

  const fillLabel = `${isTextShape ? 'Color' : 'Fill'}${mixed((s) => s.fill) ? ' (Mixed)' : ''}`;
  const strokeLabel = `Stroke${mixed((s) => s.stroke) ? ' (Mixed)' : ''}`;
  const opacityLabel = `Opacity${mixed((s) => s.opacity) ? ' (Mixed)' : ''}`;

  return (
    <div className="property-quick-bar" role="group" aria-label="Quick properties">
      {/* Slot classes carry the fill-vs-stroke distinction: unlabelled, two
          identical swatches are indistinguishable, so the stroke one is drawn
          as a ring the way a stroke reads on the canvas. */}
      {showFill && (
        <span className="property-quick-bar-slot property-quick-bar-slot--fill">
          <CompactColorInput
            label={fillLabel}
            value={shape.fill || ''}
            onChange={(color) => onBulkUpdate({ fill: color })}
            showNoFill={!isTextShape}
            showAuto
            swatchOnly
          />
        </span>
      )}
      {showStroke && (
        <span className="property-quick-bar-slot property-quick-bar-slot--stroke">
          <CompactColorInput
            label={strokeLabel}
            value={shape.stroke || ''}
            onChange={(color) => onBulkUpdate({ stroke: color })}
            showAuto
            swatchOnly
          />
        </span>
      )}
      <span className="property-quick-bar-opacity" title={opacityLabel}>
        <Blend size={14} strokeWidth={2} aria-hidden="true" />
        <input
          type="range"
          className="compact-slider"
          value={shape.opacity}
          onChange={(e) => onBulkUpdate({ opacity: parseFloat(e.target.value) })}
          min={0}
          max={1}
          step={0.05}
          aria-label={opacityLabel}
        />
        <span className="property-quick-bar-value">{Math.round(shape.opacity * 100)}%</span>
      </span>
    </div>
  );
}

/**
 * Generic property editor based on PropertyDefinition.
 */
/**
 * A shape's font (DSK-246): "Document font", which follows the document, or a
 * bundled font. `undefined` means follow the document.
 */
function FontRow({ value, onChange }: { value: string | undefined; onChange: (css: string | undefined) => void }) {
  return (
    <div className="compact-select-row font-select-row">
      <label className="compact-select-label">Font</label>
      <FontSelect role="shape" value={value} onChange={onChange} ariaLabel="Font" />
    </div>
  );
}

/** An update that sets the label font, or clears it to follow the document font. */
function labelFontUpdate(css: string | undefined): Partial<Shape> {
  return css === undefined ? clearFields('labelFontFamily') : { labelFontFamily: css };
}

function MetadataPropertyEditor({
  definition,
  value,
  onChange,
}: {
  definition: PropertyDefinition;
  value: unknown;
  onChange: (value: unknown) => void;
}) {
  switch (definition.type) {
    case 'number':
      return (
        <CompactNumberInput
          label={definition.label}
          value={(value as number) ?? 0}
          onChange={(v) => onChange(v)}
          {...(definition.min !== undefined && { min: definition.min })}
          {...(definition.max !== undefined && { max: definition.max })}
          {...(definition.step !== undefined && { step: definition.step })}
        />
      );
    case 'string':
      return (
        <div className="compact-string-row">
          <label className="compact-string-label">{definition.label}</label>
          <input
            type="text"
            value={(value as string) ?? ''}
            onChange={(e) => onChange(e.target.value)}
            className="property-text-input"
            placeholder={definition.placeholder}
          />
        </div>
      );
    case 'color':
      return (
        <CompactColorInput
          label={definition.label}
          value={(value as string) ?? ''}
          onChange={(c) => onChange(c)}
          showAuto={definition.colorAllowAuto ?? false}
        />
      );
    case 'boolean':
      return (
        <div className="compact-checkbox-row">
          <label className="compact-checkbox-label">{definition.label}</label>
          <input
            type="checkbox"
            checked={(value as boolean) ?? false}
            onChange={(e) => onChange(e.target.checked)}
            className="compact-checkbox"
          />
        </div>
      );
    case 'slider':
      return (
        <CompactSliderInput
          label={definition.label}
          value={(value as number) ?? 0}
          onChange={(v) => onChange(v)}
          {...(definition.min !== undefined && { min: definition.min })}
          {...(definition.max !== undefined && { max: definition.max })}
          {...(definition.step !== undefined && { step: definition.step })}
          formatValue={(v) => definition.max === 1 ? `${Math.round(v * 100)}%` : v.toString()}
        />
      );
    case 'select':
      return (
        <CompactSelect
          label={definition.label}
          value={(value as string) ?? ''}
          items={(definition.options ?? []).map((opt) => ({ value: String(opt.value), label: opt.label }))}
          onChange={(next) => onChange(next)}
        />
      );
    default:
      return null;
  }
}

/**
 * Group properties by section for rendering.
 */
function groupBySection(properties: PropertyDefinition[]): Map<PropertySectionType, PropertyDefinition[]> {
  const grouped = new Map<PropertySectionType, PropertyDefinition[]>();
  for (const prop of properties) {
    const section = prop.section;
    if (!grouped.has(section)) {
      grouped.set(section, []);
    }
    grouped.get(section)!.push(prop);
  }
  return grouped;
}

/**
 * Section labels for display.
 */
const SECTION_LABELS: Record<PropertySectionType, string> = {
  appearance: 'Appearance',
  dimensions: 'Dimensions',
  label: 'Label',
  icon: 'Icon',
  endpoints: 'Endpoints',
  routing: 'Routing',
  custom: 'Properties',
};

/**
 * Get a property value from a shape by key.
 */
/**
 * Build a shape patch that *clears* optional fields (sets them to `undefined`).
 * `exactOptionalPropertyTypes` forbids a literal `{ labelOffsetX: undefined }`
 * where the field is `labelOffsetX?: number`, so route through a Record. Clearing
 * (vs. setting 0) lets the canvas fall back to its computed default offset.
 */
function clearFields(...keys: string[]): Partial<Shape> {
  const patch: Record<string, unknown> = {};
  for (const k of keys) patch[k] = undefined;
  return patch as Partial<Shape>;
}

function getShapeProperty(shape: Shape, key: string): unknown {
  return (shape as unknown as Record<string, unknown>)[key];
}

/**
 * Get a custom property from shape.customProperties.
 * Used for properties with section: 'custom' in metadata.
 * Handles keys with 'customProperties.' prefix (e.g., 'customProperties.actionType' -> reads shape.customProperties.actionType)
 */
function getCustomProperty(shape: LibraryShape, key: string): unknown {
  // Strip 'customProperties.' prefix if present
  const actualKey = key.startsWith('customProperties.') ? key.slice('customProperties.'.length) : key;
  return (shape.customProperties as Record<string, unknown> | undefined)?.[actualKey];
}

/**
 * Metadata-driven properties for library shapes.
 */
function LibraryShapeProperties({
  shape,
  metadata,
  selectedShapes,
  updateShape,
}: {
  shape: LibraryShape;
  metadata: ShapeMetadata;
  selectedShapes: Shape[];
  updateShape: (id: string, updates: Partial<Shape>) => void;
}) {
  const groupedProperties = useMemo(() => groupBySection(metadata.properties), [metadata.properties]);

  // A control shows what the shape is drawn with: its own value, or, while it
  // has none, what it's drawn with instead. Text with no label colour of its
  // own is Automatic on the shape's fill, else in the outline's colour; any
  // other property takes its default. Not "none", black or blank.
  const handler = shapeRegistry.hasHandler(shape.type) ? shapeRegistry.getHandler(shape.type) : undefined;
  const labelColor = shape.labelColor || handler?.unsetLabelColor?.(shape) || shape.stroke || '#000000';
  const shown = (prop: PropertyDefinition, value: unknown) =>
    prop.key === 'labelColor' ? labelColor : value ?? propertyDefault(prop, shape);
  // A property that applies only to some shapes of the type (an action's
  // behaviour name, to a call behaviour) is offered only on those.
  const applies = (prop: PropertyDefinition) => !prop.condition || prop.condition(shape);

  // A label is text the shape may draw (a lifeline's name): the shape widens
  // to fit it in the same update, as for its own text below. Other edits, a
  // colour or a line width, keep the size.
  const handleUpdate = useCallback((key: string, value: unknown) => {
    selectedShapes.forEach((s) => {
      if (isLibraryShape(s)) {
        const update = { [key]: value } as Partial<LibraryShape>;
        updateShape(s.id, (key === 'label' ? withGrowToFitUpdate(s, update) : update) as Partial<Shape>);
      }
    });
  }, [selectedShapes, updateShape]);

  // The label's auto vertical offset when it isn't explicitly set: a centred
  // icon drops the label below itself (tracking the icon's rendered size). Shown
  // in the Offset Y field so clearing the offset visibly returns to this value,
  // matching what the canvas renders (LibraryShapeHandler uses the same
  // `labelOffsetY ?? default`).
  const iconLabelDefaultOffsetY = useMemo(() => {
    const size = centeredIconRenderSize(shape, shape.width, shape.height);
    return size === null ? 0 : Math.round(iconOnlyLabelOffsetY(size, shape.labelFontSize || 14));
  }, [shape]);

  // Handler for custom section properties - writes to shape.customProperties
  // Handles keys with 'customProperties.' prefix (e.g., 'customProperties.actionType')
  // A shape whose text no longer fits widens to fit it in the same update
  // (a lifeline's name or type, a time constraint's expression).
  const handleCustomUpdate = useCallback((key: string, value: unknown) => {
    // Strip 'customProperties.' prefix if present
    const actualKey = key.startsWith('customProperties.') ? key.slice('customProperties.'.length) : key;
    selectedShapes.forEach((s) => {
      if (isLibraryShape(s)) {
        const currentCustomProps = s.customProperties || {};
        updateShape(s.id, withGrowToFit(s, { ...currentCustomProps, [actualKey]: value }) as Partial<Shape>);
      }
    });
  }, [selectedShapes, updateShape]);

  return (
    <>
      {/* Appearance Section */}
      {groupedProperties.has('appearance') && (
        <PropertySection id="appearance" title={SECTION_LABELS.appearance} defaultExpanded>
          {groupedProperties.get('appearance')!.filter(applies).map((prop) => (
            <ProfileProp key={prop.key} name={prop.key}>
              <MetadataPropertyEditor
                definition={prop}
                value={shown(prop, getShapeProperty(shape, prop.key))}
                onChange={(v) => handleUpdate(prop.key, v)}
              />
            </ProfileProp>
          ))}
        </PropertySection>
      )}

      {/* Label Section */}
      {metadata.supportsLabel && (
        <PropertySection id="label" title={SECTION_LABELS.label} defaultExpanded>
          <input
            type="text"
            value={shape.label || ''}
            onChange={(e) => handleUpdate('label', e.target.value)}
            className="property-text-input"
            placeholder="Enter label..."
          />
          <ProfileProp name="labelFontSize">
            <CompactNumberInput
              label="Font Size"
              value={shape.labelFontSize || 14}
              onChange={(val) => handleUpdate('labelFontSize', val)}
              min={8}
              max={100}
            />
          </ProfileProp>
          <ProfileProp name="labelFontFamily">
            <FontRow
              value={shape.labelFontFamily}
              onChange={(css) => handleUpdate('labelFontFamily', css)}
            />
          </ProfileProp>
          <ProfileProp name="labelColor">
            <CompactColorInput
              label="Color"
              value={labelColor}
              onChange={(color) => handleUpdate('labelColor', color)}
              showAuto
            />
          </ProfileProp>
          <CompactColorInput
            label="Background"
            value={shape.labelBackground || ''}
            onChange={(color) => handleUpdate('labelBackground', color)}
            showNoFill
          />
          {isConnector(shape) && (
            <CompactColorInput
              label="Outline"
              value={shape.labelStrokeColor || ''}
              onChange={(color) => handleUpdate('labelStrokeColor', color)}
              showNoFill
            />
          )}
          <div className="compact-checkbox-row">
            <label>
              <input
                type="checkbox"
                checked={shape.labelOverflow === 'squeeze-into'}
                onChange={(e) => handleUpdate('labelOverflow', e.target.checked ? 'squeeze-into' : 'overflow')}
              />
              <span>Shrink text to fit</span>
            </label>
          </div>
          {/* Label offset controls */}
          {shape.label && (
            <div className="label-offset-row">
              <CompactNumberInput
                label="Offset X"
                value={shape.labelOffsetX || 0}
                onChange={(val) => handleUpdate('labelOffsetX', val)}
                min={-500}
                max={500}
              />
              <CompactNumberInput
                label="Offset Y"
                value={shape.labelOffsetY ?? iconLabelDefaultOffsetY}
                onChange={(val) => handleUpdate('labelOffsetY', val)}
                min={-500}
                max={500}
              />
              {(shape.labelOffsetX != null || shape.labelOffsetY != null) ? (
                <button
                  className="label-offset-reset"
                  // Clear (not zero) so the canvas falls back to the computed
                  // icon offset — an explicit 0 would pin the label to centre.
                  onClick={() => {
                    handleUpdate('labelOffsetX', undefined);
                    handleUpdate('labelOffsetY', undefined);
                  }}
                  title="Reset label position"
                >
                  Reset
                </button>
              ) : null}
            </div>
          )}
        </PropertySection>
      )}

      {/* Icon Section */}
      {metadata.supportsIcon && (
        <PropertySection id="icon" title="Icons" defaultExpanded={false}>
          {/* Multi-icon mode: shape has icons array */}
          {(shape.icons && shape.icons.length > 0) ? (
            <ProfileProp name="icons" tall>
              <IconListEditor
                icons={shape.icons}
                defaultColor={shape.stroke || '#333333'}
                onChange={(icons) => handleUpdate('icons', icons)}
              />
            </ProfileProp>
          ) : (
            /* Legacy single-icon mode or no icons */
            <>
              <DisplayAsIconToggle
                iconId={shape.iconId}
                displayMode={shape.iconDisplayMode}
                onChange={(mode) => handleUpdate('iconDisplayMode', mode)}
              />
              <ProfileProp name="icons">
                <ProfileProp name="iconId">
                  <IconPicker
                    value={shape.iconId}
                    onChange={(iconId: string | undefined) => handleUpdate('iconId', iconId || '')}
                  />
                </ProfileProp>
              </ProfileProp>
              {shape.iconId && (
                <>
                  {/* Migrate to multi-icon button */}
                  <button
                    className="migrate-to-multi-icon"
                    onClick={() => {
                      // Convert legacy icon to icons array
                      const legacyIcon: IconConfig = {
                        iconId: shape.iconId!,
                        position: shape.iconPosition || 'top-left',
                      };
                      if (shape.iconSize) legacyIcon.size = shape.iconSize;
                      if (shape.iconPadding) legacyIcon.padding = shape.iconPadding;
                      if (shape.iconColor) legacyIcon.color = shape.iconColor;
                      if (shape.iconDisplayMode) legacyIcon.displayMode = shape.iconDisplayMode;
                      if (shape.iconBadge) legacyIcon.badge = shape.iconBadge;

                      handleUpdate('icons', [legacyIcon]);
                      handleUpdate('iconId', '');
                    }}
                    title="Convert to multi-icon mode to add more icons"
                  >
                    + Add More Icons
                  </button>

                  {/* Display Mode */}
                  <ProfileProp name="iconDisplayMode">
                    <CompactSelect
                      label="Mode"
                      value={shape.iconDisplayMode || 'inside'}
                      items={ICON_DISPLAY_MODE_ITEMS}
                      onChange={(next) => handleUpdate('iconDisplayMode', next as IconDisplayMode)}
                    />
                  </ProfileProp>

                  <ProfileProp name="iconSize">
                    <CompactNumberInput
                      label="Size"
                      value={shape.iconSize || 24}
                      onChange={(val) => handleUpdate('iconSize', val)}
                      min={12}
                      max={64}
                    />
                  </ProfileProp>

                  {/* Hide padding/position for icon-only mode */}
                  {shape.iconDisplayMode !== 'icon-only' && (
                    <>
                      <ProfileProp name="iconPadding">
                        <CompactNumberInput
                          label="Padding"
                          value={shape.iconPadding || 8}
                          onChange={(val) => handleUpdate('iconPadding', val)}
                          min={0}
                          max={32}
                        />
                      </ProfileProp>
                      <ProfileProp name="iconPosition">
                        <CompactSelect
                          label="Position"
                          value={shape.iconPosition || 'top-left'}
                          items={ICON_POSITION_ITEMS}
                          onChange={(next) => handleUpdate('iconPosition', next as IconPosition)}
                        />
                      </ProfileProp>
                    </>
                  )}

                  <div className="icon-color-row">
                    <ProfileProp name="iconColor">
                      <CompactColorInput
                        label="Color"
                        value={shape.iconColor || shape.stroke || '#333333'}
                        onChange={(color) => handleUpdate('iconColor', color)}
                      />
                    </ProfileProp>
                    {shape.iconColor && (
                      <button
                        className="icon-color-reset"
                        onClick={() => handleUpdate('iconColor', '')}
                        title="Reset to stroke color"
                      >
                        Reset
                      </button>
                    )}
                  </div>

                  {/* Badge Options */}
                  {shape.iconDisplayMode === 'badge' && (
                    <ProfileProp name="iconBadge" tall>
                      <div className="badge-options">
                        <div className="badge-options-header">Badge Options</div>
                        <CompactSelect
                          label="Shape"
                          value={shape.iconBadge?.shape || 'circle'}
                          items={ICON_BADGE_SHAPE_ITEMS}
                          onChange={(next) => {
                            const currentBadge = shape.iconBadge || { ...DEFAULT_BADGE_CONFIG };
                            handleUpdate('iconBadge', { ...currentBadge, shape: next as IconBadgeShape });
                          }}
                        />
                        <CompactColorInput
                          label="Background"
                          value={shape.iconBadge?.backgroundColor || '#ffffff'}
                          onChange={(color) => {
                            const currentBadge = shape.iconBadge || { ...DEFAULT_BADGE_CONFIG };
                            handleUpdate('iconBadge', { ...currentBadge, backgroundColor: color });
                          }}
                        />
                        <CompactColorInput
                          label="Border"
                          value={shape.iconBadge?.borderColor || ''}
                          onChange={(color) => {
                            const currentBadge = shape.iconBadge || { ...DEFAULT_BADGE_CONFIG };
                            const updatedBadge = {
                              ...currentBadge,
                              borderWidth: color ? (currentBadge.borderWidth || 1) : 0,
                            };
                            if (color) {
                              updatedBadge.borderColor = color;
                            } else {
                              delete updatedBadge.borderColor;
                            }
                            handleUpdate('iconBadge', updatedBadge);
                          }}
                        />
                        {shape.iconBadge?.borderColor && (
                          <CompactNumberInput
                            label="Border Width"
                            value={shape.iconBadge?.borderWidth || 1}
                            onChange={(val) => {
                              const currentBadge = shape.iconBadge || { ...DEFAULT_BADGE_CONFIG };
                              handleUpdate('iconBadge', { ...currentBadge, borderWidth: val });
                            }}
                            min={0}
                            max={4}
                            suffix="px"
                          />
                        )}
                        <div className="compact-checkbox-row">
                          <label className="compact-checkbox-label">
                            <input
                              type="checkbox"
                              checked={shape.iconBadge?.shadow || false}
                              onChange={(e) => {
                                const currentBadge = shape.iconBadge || { ...DEFAULT_BADGE_CONFIG };
                                handleUpdate('iconBadge', { ...currentBadge, shadow: e.target.checked });
                              }}
                            />
                            Shadow
                          </label>
                        </div>
                      </div>
                    </ProfileProp>
                  )}
                </>
              )}
            </>
          )}
        </PropertySection>
      )}

      {/* Dimensions Section */}
      {groupedProperties.has('dimensions') && (
        <PropertySection id="dimensions" title={SECTION_LABELS.dimensions} defaultExpanded={false}>
          {groupedProperties.get('dimensions')!.filter(applies).map((prop) => (
            <MetadataPropertyEditor
              key={prop.key}
              definition={prop}
              value={shown(prop, getShapeProperty(shape, prop.key))}
              onChange={(v) => handleUpdate(prop.key, v)}
            />
          ))}
        </PropertySection>
      )}

      {/* Custom Section - reads/writes to shape.customProperties */}
      {groupedProperties.has('custom') && (
        <PropertySection id="custom" title={SECTION_LABELS.custom} defaultExpanded>
          {groupedProperties.get('custom')!.filter(applies).map((prop) => (
            <ProfileProp key={prop.key} name={prop.key}>
              <MetadataPropertyEditor
                definition={prop}
                value={shown(prop, getCustomProperty(shape, prop.key))}
                onChange={(v) => handleCustomUpdate(prop.key, v)}
              />
            </ProfileProp>
          ))}
        </PropertySection>
      )}
    </>
  );
}

/**
 * ERD Entity properties editor for title, members, and table styling.
 */
function ERDEntityProperties({
  shape,
  updateShape,
}: {
  shape: LibraryShape;
  updateShape: (id: string, updates: Partial<Shape>) => void;
}) {
  // Get custom properties with table styling
  const customProps = (shape.customProperties || {}) as ERDEntityCustomProps;

  const entityTitle = customProps.entityTitle || '';
  const members = customProps.members || [];
  const rowSeparatorEnabled = customProps.rowSeparatorEnabled ?? true;
  const rowSeparatorColor = customProps.rowSeparatorColor || '';
  const rowBackgroundColor = customProps.rowBackgroundColor || '';
  const rowAlternateColor = customProps.rowAlternateColor || '';
  const attributePaddingHorizontal = customProps.attributePaddingHorizontal ?? 8;
  const attributePaddingVertical = customProps.attributePaddingVertical ?? 2;

  // An entity grows to fit its members (DSK-300), in the same update.
  const updateCustomProps = useCallback((updates: Partial<ERDEntityCustomProps>) => {
    updateShape(shape.id, withGrowToFit(shape, { ...customProps, ...updates }));
  }, [shape, customProps, updateShape]);

  const handleTitleChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    updateCustomProps({ entityTitle: e.target.value });
  }, [updateCustomProps]);

  const handleAddMember = useCallback(() => {
    const newMember: ERDEntityMember = { name: '', type: '', isPrimaryKey: false };
    updateCustomProps({ members: [...members, newMember] });
  }, [members, updateCustomProps]);

  const handleRemoveMember = useCallback((index: number) => {
    const newMembers = members.filter((_, i) => i !== index);
    updateCustomProps({ members: newMembers });
  }, [members, updateCustomProps]);

  const handleUpdateMember = useCallback((index: number, updates: Partial<ERDEntityMember>) => {
    const newMembers = members.map((m, i) => (i === index ? { ...m, ...updates } : m));
    updateCustomProps({ members: newMembers });
  }, [members, updateCustomProps]);

  const handleMoveMember = useCallback((fromIndex: number, toIndex: number) => {
    if (fromIndex === toIndex || fromIndex < 0 || fromIndex >= members.length) return;
    const newMembers = [...members];
    const [moved] = newMembers.splice(fromIndex, 1);
    if (moved) {
      newMembers.splice(toIndex, 0, moved);
      updateCustomProps({ members: newMembers });
    }
  }, [members, updateCustomProps]);

  return (
    <>
      <PropertySection id="erd-entity" title="Entity" defaultExpanded>
        <div className="compact-string-row">
          <label className="compact-string-label">Name</label>
          <input
            type="text"
            value={entityTitle}
            onChange={handleTitleChange}
            className="property-text-input"
            placeholder="Entity name..."
          />
        </div>
      </PropertySection>

      <PropertySection id="erd-members" title="Attributes" defaultExpanded>
        <ReorderableList
          items={members}
          listClassName="erd-members-list"
          rowClassName="erd-member-row"
          onReorder={handleMoveMember}
          renderItem={(member, index, handleProps) => (
            <>
              <RowGrip className="member-drag-handle" title="Drag to reorder" {...handleProps} />
              <button
                type="button"
                className={`toggle-icon-btn erd-member-pk ${member.isPrimaryKey ? 'active' : ''}`}
                onClick={() => handleUpdateMember(index, { isPrimaryKey: !member.isPrimaryKey })}
                title={member.isPrimaryKey ? 'Remove Primary Key' : 'Set as Primary Key'}
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4" />
                </svg>
              </button>
              <input
                type="text"
                value={member.name}
                onChange={(e) => handleUpdateMember(index, { name: e.target.value })}
                className="erd-member-name"
                placeholder="name"
              />
              <input
                type="text"
                value={member.type}
                onChange={(e) => handleUpdateMember(index, { type: e.target.value })}
                className="erd-member-type"
                placeholder="type"
              />
              <button
                className="erd-member-remove"
                onClick={() => handleRemoveMember(index)}
                title="Remove attribute"
              >
                ×
              </button>
            </>
          )}
        />
        <button className="erd-add-member" onClick={handleAddMember}>
          + Add Attribute
        </button>
        <div className="property-hint">
          Click key icon to mark as primary key (underlined). Drag to reorder.
        </div>
      </PropertySection>

      <PropertySection id="erd-table-style" title="Table Style" defaultExpanded={false}>
        <div className="compact-checkbox-row">
          <label className="compact-checkbox-label">
            <input
              type="checkbox"
              checked={rowSeparatorEnabled}
              onChange={(e) => updateCustomProps({ rowSeparatorEnabled: e.target.checked })}
            />
            Row Separators
          </label>
        </div>
        {rowSeparatorEnabled && (
          <ProfileProp name="customProperties.rowSeparatorColor">
            <CompactColorInput
              label="Separator Color"
              value={rowSeparatorColor}
              onChange={(color) => updateCustomProps({ rowSeparatorColor: color })}
              // Unset, separators are drawn in the outline's colour (the renderer's
              // `rowSeparatorColor || stroke || '#cccccc'`); Row Separators turns them off.
              unsetDefault={{ label: 'Default', ...(shape.stroke !== 'auto' ? { color: shape.stroke || '#cccccc' } : {}) }}
            />
          </ProfileProp>
        )}
        <ProfileProp name="customProperties.rowBackgroundColor">
          <CompactColorInput
            label="Row Background"
            value={rowBackgroundColor}
            onChange={(color) => updateCustomProps({ rowBackgroundColor: color })}
            showNoFill
          />
        </ProfileProp>
        <ProfileProp name="customProperties.rowAlternateColor">
          <CompactColorInput
            label="Alternate Row"
            value={rowAlternateColor}
            onChange={(color) => updateCustomProps({ rowAlternateColor: color })}
            // Unset, alternate rows take the Row Background (`rowAltColor || rowBgColor`).
            unsetDefault={{ label: 'Default', ...(rowBackgroundColor ? { color: rowBackgroundColor } : {}) }}
          />
        </ProfileProp>
        <ProfileProp name="customProperties.attributePaddingHorizontal">
          <div className="compact-number-row">
            <label className="compact-number-label">H Padding</label>
            <input
              type="number"
              value={attributePaddingHorizontal}
              onChange={(e) => updateCustomProps({ attributePaddingHorizontal: Number(e.target.value) })}
              className="styled-number-input"
              min={0}
              max={50}
              step={1}
            />
          </div>
        </ProfileProp>
        <ProfileProp name="customProperties.attributePaddingVertical">
          <div className="compact-number-row">
            <label className="compact-number-label">V Padding</label>
            <input
              type="number"
              value={attributePaddingVertical}
              onChange={(e) => updateCustomProps({ attributePaddingVertical: Number(e.target.value) })}
              className="styled-number-input"
              min={0}
              max={20}
              step={1}
            />
          </div>
        </ProfileProp>
      </PropertySection>
    </>
  );
}

/**
 * UML Class properties editor for class name, attributes, and methods.
 */
function UMLClassProperties({
  shape,
  updateShape,
}: {
  shape: LibraryShape;
  updateShape: (id: string, updates: Partial<Shape>) => void;
}) {
  // Get custom properties
  const customProps = (shape.customProperties || {}) as {
    className?: string;
    attributes?: UMLClassMember[];
    methods?: UMLClassMember[];
  };

  const className = customProps.className || '';
  const attributes = customProps.attributes || [];
  const methods = customProps.methods || [];

  // A class grows to fit its members (DSK-300), in the same update.
  const updateCustomProps = useCallback((updates: Partial<typeof customProps>) => {
    updateShape(shape.id, withGrowToFit(shape, { ...customProps, ...updates }));
  }, [shape, customProps, updateShape]);

  const handleClassNameChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    updateCustomProps({ className: e.target.value });
  }, [updateCustomProps]);

  // Attribute handlers
  const handleAddAttribute = useCallback(() => {
    const newAttr: UMLClassMember = { name: '', type: '', visibility: '-', isStatic: false };
    updateCustomProps({ attributes: [...attributes, newAttr] });
  }, [attributes, updateCustomProps]);

  const handleRemoveAttribute = useCallback((index: number) => {
    const newAttrs = attributes.filter((_, i) => i !== index);
    updateCustomProps({ attributes: newAttrs });
  }, [attributes, updateCustomProps]);

  const handleUpdateAttribute = useCallback((index: number, updates: Partial<UMLClassMember>) => {
    const newAttrs = attributes.map((a, i) => (i === index ? { ...a, ...updates } : a));
    updateCustomProps({ attributes: newAttrs });
  }, [attributes, updateCustomProps]);

  // Method handlers
  const handleAddMethod = useCallback(() => {
    const newMethod: UMLClassMember = { name: '', type: '', visibility: '+', isStatic: false };
    updateCustomProps({ methods: [...methods, newMethod] });
  }, [methods, updateCustomProps]);

  const handleRemoveMethod = useCallback((index: number) => {
    const newMethods = methods.filter((_, i) => i !== index);
    updateCustomProps({ methods: newMethods });
  }, [methods, updateCustomProps]);

  const handleUpdateMethod = useCallback((index: number, updates: Partial<UMLClassMember>) => {
    const newMethods = methods.map((m, i) => (i === index ? { ...m, ...updates } : m));
    updateCustomProps({ methods: newMethods });
  }, [methods, updateCustomProps]);

  // Move handlers for reordering
  const handleMoveAttribute = useCallback((fromIndex: number, toIndex: number) => {
    if (fromIndex === toIndex || fromIndex < 0 || fromIndex >= attributes.length) return;
    const newAttrs = [...attributes];
    const [moved] = newAttrs.splice(fromIndex, 1);
    if (moved) {
      newAttrs.splice(toIndex, 0, moved);
      updateCustomProps({ attributes: newAttrs });
    }
  }, [attributes, updateCustomProps]);

  const handleMoveMethod = useCallback((fromIndex: number, toIndex: number) => {
    if (fromIndex === toIndex || fromIndex < 0 || fromIndex >= methods.length) return;
    const newMethods = [...methods];
    const [moved] = newMethods.splice(fromIndex, 1);
    if (moved) {
      newMethods.splice(toIndex, 0, moved);
      updateCustomProps({ methods: newMethods });
    }
  }, [methods, updateCustomProps]);

  return (
    <>
      <PropertySection id="uml-class" title="Class" defaultExpanded>
        <div className="compact-string-row">
          <label className="compact-string-label">Name</label>
          <input
            type="text"
            value={className}
            onChange={handleClassNameChange}
            className="property-text-input"
            placeholder="ClassName"
          />
        </div>
      </PropertySection>

      <PropertySection id="uml-attributes" title="Attributes" defaultExpanded>
        <ReorderableList
          items={attributes}
          listClassName="uml-members-list"
          rowClassName="uml-member-row"
          onReorder={handleMoveAttribute}
          renderItem={(attr, index, handleProps) => (
            <>
              <RowGrip className="member-drag-handle" title="Drag to reorder" {...handleProps} />
              <RichSelect
                className="uml-member-visibility"
                value={attr.visibility}
                items={UML_VISIBILITY_ITEMS}
                onChange={(next) => handleUpdateAttribute(index, { visibility: next })}
                ariaLabel={`Visibility: ${UML_VISIBILITY_NAMES[attr.visibility]}`}
                title="Visibility"
                minWidth={0}
              />
              <input
                type="text"
                value={attr.name}
                onChange={(e) => handleUpdateAttribute(index, { name: e.target.value })}
                className="uml-member-name"
                placeholder="name"
              />
              <input
                type="text"
                value={attr.type}
                onChange={(e) => handleUpdateAttribute(index, { type: e.target.value })}
                className="uml-member-type"
                placeholder="type"
              />
              <button
                type="button"
                className={`uml-member-static ${attr.isStatic ? 'active' : ''}`}
                onClick={() => handleUpdateAttribute(index, { isStatic: !attr.isStatic })}
                title={attr.isStatic ? 'Remove Static' : 'Set as Static (underlined)'}
              >
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
                  <line x1="4" y1="20" x2="20" y2="20" />
                  <text x="12" y="14" fontSize="10" textAnchor="middle" fill="currentColor" stroke="none" fontWeight="bold">S</text>
                </svg>
              </button>
              <button
                className="uml-member-remove"
                onClick={() => handleRemoveAttribute(index)}
                title="Remove"
              >
                ×
              </button>
            </>
          )}
        />
        <button className="uml-add-member" onClick={handleAddAttribute}>
          + Add Attribute
        </button>
      </PropertySection>

      <PropertySection id="uml-methods" title="Methods" defaultExpanded>
        <ReorderableList
          items={methods}
          listClassName="uml-members-list"
          rowClassName="uml-member-row"
          onReorder={handleMoveMethod}
          renderItem={(method, index, handleProps) => (
            <>
              <RowGrip className="member-drag-handle" title="Drag to reorder" {...handleProps} />
              <RichSelect
                className="uml-member-visibility"
                value={method.visibility}
                items={UML_VISIBILITY_ITEMS}
                onChange={(next) => handleUpdateMethod(index, { visibility: next })}
                ariaLabel={`Visibility: ${UML_VISIBILITY_NAMES[method.visibility]}`}
                title="Visibility"
                minWidth={0}
              />
              <input
                type="text"
                value={method.name}
                onChange={(e) => handleUpdateMethod(index, { name: e.target.value })}
                className="uml-member-name"
                placeholder="method()"
              />
              <input
                type="text"
                value={method.type}
                onChange={(e) => handleUpdateMethod(index, { type: e.target.value })}
                className="uml-member-type"
                placeholder="return"
              />
              <button
                type="button"
                className={`uml-member-static ${method.isStatic ? 'active' : ''}`}
                onClick={() => handleUpdateMethod(index, { isStatic: !method.isStatic })}
                title={method.isStatic ? 'Remove Static' : 'Set as Static (underlined)'}
              >
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
                  <line x1="4" y1="20" x2="20" y2="20" />
                  <text x="12" y="14" fontSize="10" textAnchor="middle" fill="currentColor" stroke="none" fontWeight="bold">S</text>
                </svg>
              </button>
              <button
                className="uml-member-remove"
                onClick={() => handleRemoveMethod(index)}
                title="Remove"
              >
                ×
              </button>
            </>
          )}
        />
        <button className="uml-add-member" onClick={handleAddMethod}>
          + Add Method
        </button>
        <div className="property-hint">
          Visibility: + public, - private, # protected, ~ package. Drag to reorder.
        </div>
      </PropertySection>
    </>
  );
}

/**
 * Swimlane properties interface matching the shape's customProperties.
 */
interface SwimlaneCustomProps {
  orientation?: 'horizontal' | 'vertical';
  laneHeaders?: string[];
  headerSize?: number;
  headerBackground?: string;
  separatorColor?: string;
  separatorWidth?: number;
  laneWidths?: number[];
  laneColors?: string[];
  partitionType?: 'dimension' | 'external';
  showNestedPartitions?: boolean;
}

/**
 * Swimlane properties editor for managing lanes.
 */
function SwimlaneProperties({
  shape,
  updateShape,
}: {
  shape: LibraryShape;
  updateShape: (id: string, updates: Partial<Shape>) => void;
}) {
  // Get custom properties with defaults
  const customProps = (shape.customProperties || {}) as SwimlaneCustomProps;
  const laneHeaders = customProps.laneHeaders || ['Lane 1', 'Lane 2'];
  const laneWidths = customProps.laneWidths || [];

  const updateCustomProps = useCallback((updates: Partial<SwimlaneCustomProps>) => {
    updateShape(shape.id, {
      customProperties: {
        ...customProps,
        ...updates,
      },
    } as Partial<Shape>);
  }, [shape.id, customProps, updateShape]);

  // Lane management handlers
  const handleAddLane = useCallback(() => {
    const newHeaders = [...laneHeaders, `Lane ${laneHeaders.length + 1}`];
    // Add proportional width for new lane
    const newWidths = laneWidths.length > 0
      ? [...laneWidths, 1]
      : []; // Empty means equal distribution
    updateCustomProps({
      laneHeaders: newHeaders,
      laneWidths: newWidths,
    });
  }, [laneHeaders, laneWidths, updateCustomProps]);

  const handleRemoveLane = useCallback((index: number) => {
    if (laneHeaders.length <= 1) return; // Keep at least one lane
    const newHeaders = laneHeaders.filter((_, i) => i !== index);
    const newWidths = laneWidths.length > 0
      ? laneWidths.filter((_, i) => i !== index)
      : [];
    updateCustomProps({
      laneHeaders: newHeaders,
      laneWidths: newWidths,
    });
  }, [laneHeaders, laneWidths, updateCustomProps]);

  const handleUpdateHeader = useCallback((index: number, value: string) => {
    const newHeaders = laneHeaders.map((h, i) => (i === index ? value : h));
    updateCustomProps({ laneHeaders: newHeaders });
  }, [laneHeaders, updateCustomProps]);

  const handleResetWidths = useCallback(() => {
    // Reset to equal distribution by clearing widths array
    updateCustomProps({ laneWidths: [] });
  }, [updateCustomProps]);

  const handleMoveLane = useCallback((fromIndex: number, toIndex: number) => {
    if (fromIndex === toIndex || fromIndex < 0 || fromIndex >= laneHeaders.length) return;
    const newHeaders = [...laneHeaders];
    const [movedHeader] = newHeaders.splice(fromIndex, 1);
    if (movedHeader !== undefined) {
      newHeaders.splice(toIndex, 0, movedHeader);
    }

    // Also move widths if they exist
    let newWidths: number[] = [];
    if (laneWidths.length === laneHeaders.length) {
      newWidths = [...laneWidths];
      const [movedWidth] = newWidths.splice(fromIndex, 1);
      if (movedWidth !== undefined) {
        newWidths.splice(toIndex, 0, movedWidth);
      }
    }

    updateCustomProps({
      laneHeaders: newHeaders,
      laneWidths: newWidths.length > 0 ? newWidths : [],
    });
  }, [laneHeaders, laneWidths, updateCustomProps]);

  return (
    <PropertySection id="swimlane-lanes" title="Lanes" defaultExpanded>
      <ReorderableList
        items={laneHeaders}
        listClassName="swimlane-lanes-list"
        rowClassName="swimlane-lane-row"
        onReorder={handleMoveLane}
        renderItem={(header, index, handleProps) => (
          <>
            <RowGrip className="member-drag-handle" title="Drag to reorder" {...handleProps} />
            <input
              type="text"
              value={header}
              onChange={(e) => handleUpdateHeader(index, e.target.value)}
              className="swimlane-lane-name"
              placeholder={`Lane ${index + 1}`}
            />
            <button
              className="swimlane-lane-remove"
              onClick={() => handleRemoveLane(index)}
              title="Remove lane"
              disabled={laneHeaders.length <= 1}
            >
              ×
            </button>
          </>
        )}
      />
      <div className="swimlane-actions">
        <button className="swimlane-add-lane" onClick={handleAddLane}>
          + Add Lane
        </button>
        <button
          className="swimlane-reset-widths"
          onClick={handleResetWidths}
          title="Reset all lanes to equal width"
        >
          Reset Widths
        </button>
      </div>
      <div className="property-hint">
        Drag to reorder lanes. Use canvas handles to resize widths.
      </div>
    </PropertySection>
  );
}

/**
 * FileShape properties editor with file info and replace button.
 */
function FileShapeProperties({
  shape,
  updateShape,
}: {
  shape: FileShape;
  updateShape: (id: string, updates: Partial<Shape>) => void;
}) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isReplacing, setIsReplacing] = useState(false);
  const [tagInput, setTagInput] = useState('');

  const tags = shape.tags ?? [];
  const addTag = useCallback(
    (raw: string) => {
      const t = raw.trim();
      setTagInput('');
      if (!t || tags.includes(t)) return;
      updateShape(shape.id, { tags: [...tags, t] });
    },
    [tags, shape.id, updateShape]
  );
  const removeTag = useCallback(
    (t: string) => {
      updateShape(shape.id, { tags: tags.filter((x) => x !== t) });
    },
    [tags, shape.id, updateShape]
  );

  const handleReplaceClick = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  const handleReplaceFile = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (!file) return;

      setIsReplacing(true);
      try {
        await replaceFileContents(shape.id, file);
      } finally {
        setIsReplacing(false);
        // Reset file input
        if (fileInputRef.current) {
          fileInputRef.current.value = '';
        }
      }
    },
    [shape.id]
  );

  const FileIcon = getFileTypeLucideIcon(shape.fileCategory);

  return (
    <>
      <PropertySection id="file-info" title="File" defaultExpanded>
        <div className="file-info-card">
          <span className="file-info-icon"><Icon icon={FileIcon} size={20} /></span>
          <div className="file-info-details">
            <div className="file-info-name" title={shape.fileName}>
              {shape.fileName}
            </div>
            <div className="file-info-meta">
              {formatFileSize(shape.fileSize)} · {shape.mimeType}
            </div>
          </div>
        </div>
        <button
          className="file-replace-btn"
          onClick={handleReplaceClick}
          disabled={isReplacing}
        >
          {isReplacing ? 'Replacing...' : 'Replace File'}
        </button>
        <input
          ref={fileInputRef}
          type="file"
          style={{ display: 'none' }}
          onChange={handleReplaceFile}
        />
      </PropertySection>

      <PropertySection id="file-label" title="Label" defaultExpanded={false}>
        <input
          type="text"
          value={shape.label || ''}
          onChange={(e) => updateShape(shape.id, { label: e.target.value })}
          className="property-text-input"
          placeholder="Uses filename if empty"
        />
        <ProfileProp name="labelFontSize">
          <CompactNumberInput
            label="Font Size"
            value={shape.labelFontSize || 12}
            onChange={(val) => updateShape(shape.id, { labelFontSize: val })}
            min={8}
            max={36}
          />
        </ProfileProp>
        <ProfileProp name="labelFontFamily">
          <FontRow
            value={shape.labelFontFamily}
            onChange={(css) => updateShape(shape.id, labelFontUpdate(css))}
          />
        </ProfileProp>
        <ProfileProp name="labelColor">
          <CompactColorInput
            label="Color"
            value={shape.labelColor || '#333333'}
            onChange={(color) => updateShape(shape.id, { labelColor: color })}
            showAuto
          />
        </ProfileProp>
      </PropertySection>

      <PropertySection id="file-tags" title="Tags" defaultExpanded={false}>
        <div className="file-tags-editor">
          {tags.length > 0 && (
            <div className="file-tags-list">
              {tags.map((tag) => (
                <span key={tag} className="file-tag-chip">
                  {tag}
                  <button
                    type="button"
                    className="file-tag-remove"
                    onClick={() => removeTag(tag)}
                    aria-label={`Remove tag ${tag}`}
                    title={`Remove ${tag}`}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}
          <input
            type="text"
            value={tagInput}
            onChange={(e) => setTagInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                addTag(tagInput);
              }
            }}
            onBlur={() => addTag(tagInput)}
            className="property-text-input"
            placeholder="Add a tag…"
          />
        </div>
      </PropertySection>
    </>
  );
}

/**
 * PropertyPanel component for editing selected shape properties.
 *
 * Features:
 * - Collapsible sections with persisted state
 * - Compact color inputs with palette dropdown
 * - Organized property grouping
 * - Multi-selection support
 */
export interface PropertyPanelProps {
  /** Optional extra class — used by the layout system to apply dock-side styling. */
  className?: string;
  /**
   * Layers shares this panel as a second tab (DSK-26): a tab row, and the
   * Layers list in this frame when its tab shows.
   */
  layersTab?: boolean;
  /** A flyout draws the tab row in its header, so the panel doesn't. */
  tabRowInHeader?: boolean;
}

function PropertyPanelBody({ layersTab = false }: { layersTab?: boolean }) {
  const selectedIds = useSessionStore((state) => state.selectedIds);
  const shapes = useDocumentStore((state) => state.shapes);
  const writeShape = useDocumentStore((state) => state.updateShape);
  // Every edit in the panel goes through here, and each is an undo step. A local
  // document only undoes to a recorded one, so without this undo removes the shape
  // that was just edited (DSK-229).
  const updateShape = useCallback(
    (id: string, updates: Partial<Shape>) => {
      // Gated where it writes, as well as by the frame's fieldset: a control that
      // was already open when the document turned read-only (a picker's popover,
      // a row's drag handle) changes nothing either.
      if (isActiveDocReadOnly()) return;
      pushEditHistory('Edit properties');
      writeShape(id, updates);
    },
    [writeShape],
  );

  // Expand / collapse-all: operate on whatever sections are currently rendered
  // (varies by shape type), read from the DOM so there's no section-id registry
  // to keep in sync.
  const expandedSections = useUIPreferencesStore((s) => s.expandedSections);
  const setSections = useUIPreferencesStore((s) => s.setSections);
  const rotationUnit = useUIPreferencesStore((s) => s.rotationUnit);
  const setRotationUnit = useUIPreferencesStore((s) => s.setRotationUnit);
  const contentRef = useRef<HTMLDivElement>(null);
  const [allExpanded, setAllExpanded] = useState(true);
  const setSidePanelTab = useUIPreferencesStore((s) => s.setSidePanelTab);


  // Get selected shapes
  const selectedShapes = Array.from(selectedIds)
    .map((id) => shapes[id])
    .filter((s): s is Shape => s !== undefined);

  // Get first selected shape for display
  const shape = selectedShapes[0];
  const isMultiple = selectedShapes.length > 1;
  const isGroupSelected = shape ? isGroup(shape) : false;
  const isLibraryShapeSelected = shape ? isLibraryShape(shape) : false;

  // Auto label offset for a core rectangle/ellipse that displays a centred icon:
  // the label drops below the icon (tracking its size). Shown in Offset Y when
  // unset and restored on reset, mirroring LibraryShapeHandler's
  // `labelOffsetY ?? default`.
  const iconLabelDefaultOffsetY = useMemo(() => {
    if (!shape) return 0;
    let w: number;
    let h: number;
    if (isRectangle(shape)) {
      w = shape.width;
      h = shape.height;
    } else if (isEllipse(shape)) {
      w = shape.radiusX * 2;
      h = shape.radiusY * 2;
    } else {
      return 0;
    }
    const size = centeredIconRenderSize(shape, w, h);
    return size === null ? 0 : Math.round(iconOnlyLabelOffsetY(size, shape.labelFontSize || 14));
  }, [shape]);

  // Get metadata for library shapes
  const shapeMetadata = useMemo(() => {
    if (!shape || !isLibraryShapeSelected) return null;
    return shapeRegistry.getMetadata(shape.type);
  }, [shape, isLibraryShapeSelected]);

  // Calculate group bounds (guarded — the `group` handler is
  // normally registered before first paint by
  // `src/shapes/registerBuiltInShapes.ts`, but stay defensive in case
  // this component renders during a hot-reload window).
  const groupBounds = useMemo(() => {
    if (!shape || !isGroupSelected) return null;
    try {
      const handler = shapeRegistry.getHandler('group');
      return handler.getBounds(shape as GroupShape);
    } catch {
      return null;
    }
  }, [isGroupSelected, shape]);

  // Update handlers
  const handleBulkUpdate = useCallback(
    (updates: Partial<Shape>) => {
      selectedShapes.forEach((s) => updateShape(s.id, updates));
    },
    [selectedShapes, updateShape]
  );

  // Collect the section ids currently in the DOM (sections vary by shape type).
  const getRenderedSections = useCallback((): { ids: string[]; everyExpanded: boolean } => {
    const root = contentRef.current;
    if (!root) return { ids: [], everyExpanded: true };
    const nodes = Array.from(root.querySelectorAll<HTMLElement>('[id^="section-content-"]'));
    const ids = nodes.map((n) => n.id.replace('section-content-', ''));
    const everyExpanded = nodes.length > 0 && nodes.every((n) => n.getAttribute('aria-hidden') === 'false');
    return { ids, everyExpanded };
  }, []);

  // Keep the toggle-all icon in sync with the rendered sections.
  useEffect(() => {
    const { ids, everyExpanded } = getRenderedSections();
    setAllExpanded(ids.length === 0 ? true : everyExpanded);
  }, [expandedSections, selectedIds, shape, getRenderedSections]);

  const handleToggleAll = useCallback(() => {
    const { ids, everyExpanded } = getRenderedSections();
    if (ids.length === 0) return;
    setSections(ids, !everyExpanded);
  }, [getRenderedSections, setSections]);

  // No selection state
  if (!shape) {
    return (
      <>
        {/* With tabs, the Properties tab already says what this is. */}
        {!layersTab && (
          <div className="property-panel-header">
            <span className="property-panel-header-title">Properties</span>
            <PanelUnpinButton panelId="properties" label="Properties" />
          </div>
        )}
        <div className="property-panel-empty">
          <span className="property-panel-empty-icon" aria-hidden="true">
            <MousePointerClick size={26} strokeWidth={1.5} />
          </span>
          <span className="property-panel-empty-title">Nothing selected</span>
          <span className="property-panel-empty-hint">
            Select a shape on the canvas to edit its properties.
          </span>
          {layersTab && (
            <button
              type="button"
              className="property-panel-empty-action"
              onClick={() => setSidePanelTab('layers')}
            >
              Browse layers
            </button>
          )}
        </div>
        <StyleProfilePanel />
      </>
    );
  }

  return (
    <>
      <div className="property-panel-header">
        <span className="property-panel-header-title">
          {isMultiple
            ? `${selectedShapes.length} shapes`
            : isGroupSelected
              ? `Group (${(shape as GroupShape).childIds.length})`
              : (shapeMetadata?.name || shape.type.charAt(0).toUpperCase() + shape.type.slice(1))}
        </span>
        <button
          type="button"
          className="property-panel-collapse-all"
          onClick={handleToggleAll}
          title={allExpanded ? 'Collapse all sections' : 'Expand all sections'}
          aria-label={allExpanded ? 'Collapse all sections' : 'Expand all sections'}
        >
          {allExpanded ? <ChevronsDownUp size={15} strokeWidth={2} /> : <ChevronsUpDown size={15} strokeWidth={2} />}
        </button>
        {/* With tabs, Unpin ends the tab row instead (PropertyPanelFrame). */}
        {!layersTab && <PanelUnpinButton panelId="properties" label="Properties" />}
      </div>

      <StyleRow selectedShapes={selectedShapes} />

      {/* Alignment Panel for multi-selection */}
      <AlignmentPanel />

      {/* Sits OUTSIDE `.property-panel-content` on purpose: pinning it inside
          the scroll container would need `position: sticky`, which then
          competes with the section headers' own sticky offset. Out here it is
          simply always visible, and the headers keep their behaviour. */}
      {!isGroupSelected && (
        <PropertyQuickBar
          shape={shape}
          selectedShapes={selectedShapes}
          onBulkUpdate={handleBulkUpdate}
        />
      )}

      <div className="property-panel-content" ref={contentRef}>

        {/* Library shape properties - metadata-driven */}
        {isLibraryShapeSelected && shapeMetadata && (
          <LibraryShapeProperties
            shape={shape as LibraryShape}
            metadata={shapeMetadata}
            selectedShapes={selectedShapes}
            updateShape={updateShape}
          />
        )}

        {/* ERD Entity properties - title and members */}
        {isLibraryShapeSelected && (shape.type === 'erd-entity' || shape.type === 'erd-weak-entity') && (
          <ERDEntityProperties
            shape={shape as LibraryShape}
            updateShape={updateShape}
          />
        )}

        {/* UML Class properties - name, attributes, methods */}
        {isLibraryShapeSelected && (
          shape.type === 'uml-class' ||
          shape.type === 'uml-interface' ||
          shape.type === 'uml-abstract-class'
        ) && (
          <UMLClassProperties
            shape={shape as LibraryShape}
            updateShape={updateShape}
          />
        )}

        {/* Swimlane properties - lane management */}
        {isLibraryShapeSelected && shape.type === 'activity-swimlane' && (
          <SwimlaneProperties
            shape={shape as LibraryShape}
            updateShape={updateShape}
          />
        )}

        {/* Group-specific properties */}
        {isGroupSelected && (
          <>
            <PropertySection id="group" title="Group" defaultExpanded>
              <div className="compact-string-row">
                <input
                  type="text"
                  aria-label="Group name"
                  value={(shape as GroupShape).name || ''}
                  onChange={(e) => handleBulkUpdate({ name: e.target.value })}
                  placeholder="Name this group..."
                  className="property-text-input"
                />
              </div>
              <ProfileProp name="opacity">
                <CompactSliderInput
                  label="Opacity"
                  value={shape.opacity}
                  onChange={(val) => handleBulkUpdate({ opacity: val })}
                  formatValue={(v) => `${Math.round(v * 100)}%`}
                />
              </ProfileProp>
              {groupBounds && (
                <>
                  <InfoRow label="Size" value={`${Math.round(groupBounds.width)} × ${Math.round(groupBounds.height)}`} />
                  <InfoRow label="Position" value={`${Math.round(groupBounds.minX)}, ${Math.round(groupBounds.minY)}`} />
                </>
              )}
              <div className="property-hint">{commandShortcut('edit.ungroup')} to ungroup</div>
            </PropertySection>

            {/* Background Section */}
            <PropertySection id="group-background" title="Background" defaultExpanded={false}>
              <div className="compact-checkbox-row">
                <label>
                  <input
                    type="checkbox"
                    checked={(shape as GroupShape).showBackground || false}
                    onChange={(e) => handleBulkUpdate({ showBackground: e.target.checked })}
                  />
                  <span>Show Background</span>
                </label>
              </div>
              {(shape as GroupShape).showBackground && (
                <>
                  <PatternPicker
                    value={(shape as GroupShape).patternConfig}
                    onChange={(config) => {
                      if (config === undefined) {
                        // Remove pattern config by setting type to 'none'
                        handleBulkUpdate({ patternConfig: { type: 'none' } });
                      } else {
                        handleBulkUpdate({ patternConfig: config });
                      }
                    }}
                  />
                  {/* Only show standalone color when no pattern or solid pattern */}
                  {(!(shape as GroupShape).patternConfig ||
                    (shape as GroupShape).patternConfig?.type === 'none' ||
                    (shape as GroupShape).patternConfig?.type === 'solid') && (
                    <ProfileProp name="backgroundColor">
                      <CompactColorInput
                        label="Color"
                        value={(shape as GroupShape).backgroundColor || '#ffffff'}
                        onChange={(color) => handleBulkUpdate({ backgroundColor: color })}
                        showAuto
                      />
                    </ProfileProp>
                  )}
                  <CompactNumberInput
                    label="Padding"
                    value={(shape as GroupShape).backgroundPadding ?? 10}
                    onChange={(val) => handleBulkUpdate({ backgroundPadding: val })}
                    min={0}
                    max={100}
                  />
                  <ProfileProp name="cornerRadius">
                    <CompactNumberInput
                      label="Radius"
                      value={(shape as GroupShape).cornerRadius ?? 0}
                      onChange={(val) => handleBulkUpdate({ cornerRadius: val })}
                      min={0}
                      max={50}
                    />
                  </ProfileProp>
                </>
              )}
            </PropertySection>

            {/* Border Section */}
            <PropertySection id="group-border" title="Border" defaultExpanded={false}>
              <ProfileProp name="borderColor">
                <CompactColorInput
                  label="Color"
                  value={(shape as GroupShape).borderColor || '#000000'}
                  onChange={(color) => handleBulkUpdate({ borderColor: color })}
                  showNoFill
                  showAuto
                />
              </ProfileProp>
              <ProfileProp name="borderWidth">
                <CompactNumberInput
                  label="Width"
                  value={(shape as GroupShape).borderWidth ?? 0}
                  onChange={(val) => handleBulkUpdate({ borderWidth: val })}
                  min={0}
                  max={20}
                />
              </ProfileProp>
              {((shape as GroupShape).borderWidth ?? 0) > 0 && (
                <BorderStylePicker
                  value={(shape as GroupShape).borderDashArray}
                  onChange={(arr) => {
                    if (arr === undefined) {
                      handleBulkUpdate({ borderDashArray: [] });
                    } else {
                      handleBulkUpdate({ borderDashArray: arr });
                    }
                  }}
                />
              )}
            </PropertySection>

            {/* Label Section */}
            <PropertySection id="group-label" title="Label" defaultExpanded={false}>
              <div className="compact-string-row">
                <input
                  type="text"
                  value={(shape as GroupShape).label || ''}
                  onChange={(e) => handleBulkUpdate({ label: e.target.value })}
                  placeholder="Group label..."
                  className="property-text-input"
                />
              </div>
              {(shape as GroupShape).label && (
                <>
                  <ProfileProp name="labelFontSize">
                    <CompactNumberInput
                      label="Font Size"
                      value={(shape as GroupShape).labelFontSize ?? 14}
                      onChange={(val) => handleBulkUpdate({ labelFontSize: val })}
                      min={8}
                      max={48}
                    />
                  </ProfileProp>
                  <ProfileProp name="labelFontFamily">
                    <FontRow
                      value={(shape as GroupShape).labelFontFamily}
                      onChange={(css) => handleBulkUpdate(labelFontUpdate(css))}
                    />
                  </ProfileProp>
                  <ProfileProp name="labelColor">
                    <CompactColorInput
                      label="Color"
                      value={(shape as GroupShape).labelColor || '#000000'}
                      onChange={(color) => handleBulkUpdate({ labelColor: color })}
                    />
                  </ProfileProp>
                  <CompactColorInput
                    label="Background"
                    value={(shape as GroupShape).labelBackground || ''}
                    onChange={(color) => handleBulkUpdate({ labelBackground: color })}
                    showNoFill
                  />
                  <div className="compact-checkbox-row">
                    <label>
                      <input
                        type="checkbox"
                        checked={(shape as GroupShape).labelOverflow === 'squeeze-into'}
                        onChange={(e) =>
                          handleBulkUpdate({ labelOverflow: e.target.checked ? 'squeeze-into' : 'overflow' })
                        }
                      />
                      <span>Shrink text to fit</span>
                    </label>
                  </div>
                  <LabelPositionPicker
                    value={(shape as GroupShape).labelPosition}
                    onChange={(pos) => handleBulkUpdate({ labelPosition: pos })}
                  />
                  <div className="label-offset-row">
                    <CompactNumberInput
                      label="Offset X"
                      value={(shape as GroupShape).labelOffsetX ?? 0}
                      onChange={(val) => handleBulkUpdate({ labelOffsetX: val })}
                      min={-200}
                      max={200}
                    />
                    <CompactNumberInput
                      label="Y"
                      value={(shape as GroupShape).labelOffsetY ?? 0}
                      onChange={(val) => handleBulkUpdate({ labelOffsetY: val })}
                      min={-200}
                      max={200}
                    />
                    {((shape as GroupShape).labelOffsetX != null || (shape as GroupShape).labelOffsetY != null) ? (
                      <button
                        className="label-offset-reset"
                        onClick={() => handleBulkUpdate(clearFields('labelOffsetX', 'labelOffsetY'))}
                        title="Reset offset"
                      >
                        Reset
                      </button>
                    ) : null}
                  </div>
                </>
              )}
            </PropertySection>

            {/* Shadow Section */}
            <PropertySection id="group-shadow" title="Shadow" defaultExpanded={false}>
              <ShadowEditor
                value={(shape as GroupShape).shadowConfig}
                onChange={(config) => {
                  if (config === undefined) {
                    handleBulkUpdate({ shadowConfig: { enabled: false, offsetX: 0, offsetY: 0, blur: 0, color: 'transparent' } });
                  } else {
                    handleBulkUpdate({ shadowConfig: config });
                  }
                }}
              />
            </PropertySection>
          </>
        )}

        {/* Appearance Section - only for non-group, non-library shapes */}
        {!isGroupSelected && !isLibraryShapeSelected && (
          <PropertySection
            id="appearance"
            title="Appearance"
            defaultExpanded
            summary={
              <>
                {(shape.fill !== null || isText(shape)) && <SummarySwatch color={shape.fill} />}
                {shape.stroke !== null && <SummarySwatch color={shape.stroke} />}
              </>
            }
          >
            {/* Fill Color (Text shapes always show — `fill` is the text colour) */}
            {(shape.fill !== null || isText(shape)) && (
              <ProfileProp name="fill">
                <CompactColorInput
                  label={
                    isText(shape)
                      ? (isMultiple && getSharedValue(selectedShapes, (s) => s.fill) === MIXED ? 'Color (Mixed)' : 'Color')
                      : (isMultiple && getSharedValue(selectedShapes, (s) => s.fill) === MIXED ? 'Fill (Mixed)' : 'Fill')
                  }
                  value={shape.fill || ''}
                  onChange={(color) => handleBulkUpdate({ fill: color })}
                  showNoFill={!isText(shape)}
                  showAuto
                />
              </ProfileProp>
            )}

            {/* Stroke Color & Width */}
            {shape.stroke !== null && (
              <div className="stroke-row">
                <ProfileProp name="stroke">
                  <CompactColorInput
                    label={isMultiple && getSharedValue(selectedShapes, (s) => s.stroke) === MIXED ? 'Stroke (Mixed)' : 'Stroke'}
                    value={shape.stroke || ''}
                    onChange={(color) => handleBulkUpdate({ stroke: color })}
                    showAuto
                  />
                </ProfileProp>
                <ProfileProp name="strokeWidth">
                  <CompactNumberInput
                    label="W"
                    value={shape.strokeWidth}
                    onChange={(val) => handleBulkUpdate({ strokeWidth: val })}
                    min={0}
                    max={50}
                  />
                </ProfileProp>
              </div>
            )}

            {/* Opacity */}
            <ProfileProp name="opacity">
              <CompactSliderInput
                label={isMultiple && getSharedValue(selectedShapes, (s) => s.opacity) === MIXED ? 'Opacity (Mixed)' : 'Opacity'}
                value={shape.opacity}
                onChange={(val) => handleBulkUpdate({ opacity: val })}
                formatValue={(v) => `${Math.round(v * 100)}%`}
              />
            </ProfileProp>

            {/* Corner Radius for rectangles */}
            {isRectangle(shape) && (
              <ProfileProp name="cornerRadius">
                <CompactNumberInput
                  label="Radius"
                  value={shape.cornerRadius}
                  onChange={(val) => {
                    selectedShapes.forEach((s) => {
                      if (isRectangle(s)) updateShape(s.id, { cornerRadius: val });
                    });
                  }}
                  min={0}
                  max={100}
                />
              </ProfileProp>
            )}
          </PropertySection>
        )}

        {/* Label Section for Rectangle and Ellipse */}
        {(isRectangle(shape) || isEllipse(shape)) && (
          <PropertySection id="label" title="Label" defaultExpanded>
            <input
              type="text"
              value={shape.label || ''}
              onChange={(e) => {
                const val = e.target.value;
                selectedShapes.forEach((s) => {
                  if (isRectangle(s) || isEllipse(s)) {
                    updateShape(s.id, { label: val || '' });
                  }
                });
              }}
              className="property-text-input"
              placeholder="Enter label..."
            />
            <ProfileProp name="labelFontSize">
              <CompactNumberInput
                label="Font Size"
                value={shape.labelFontSize || 14}
                onChange={(val) => {
                  selectedShapes.forEach((s) => {
                    if (isRectangle(s) || isEllipse(s)) {
                      updateShape(s.id, { labelFontSize: val });
                    }
                  });
                }}
                min={8}
                max={100}
                suffix="px"
              />
            </ProfileProp>
            <ProfileProp name="labelFontFamily">
              <FontRow
                value={shape.labelFontFamily}
                onChange={(css) => {
                  selectedShapes.forEach((s) => {
                    if (isRectangle(s) || isEllipse(s)) updateShape(s.id, labelFontUpdate(css));
                  });
                }}
              />
            </ProfileProp>
            <ProfileProp name="labelColor">
              <CompactColorInput
                label="Color"
                value={shape.labelColor || shape.stroke || '#000000'}
                onChange={(color) => {
                  selectedShapes.forEach((s) => {
                    if (isRectangle(s) || isEllipse(s)) {
                      updateShape(s.id, { labelColor: color });
                    }
                  });
                }}
                showAuto
              />
            </ProfileProp>
            <CompactColorInput
              label="Background"
              value={shape.labelBackground || ''}
              onChange={(color) => {
                selectedShapes.forEach((s) => {
                  if (isRectangle(s) || isEllipse(s)) {
                    updateShape(s.id, { labelBackground: color });
                  }
                });
              }}
              showNoFill
            />
            <div className="compact-checkbox-row">
              <label>
                <input
                  type="checkbox"
                  checked={shape.labelOverflow === 'squeeze-into'}
                  onChange={(e) => {
                    const overflow: LabelOverflow = e.target.checked ? 'squeeze-into' : 'overflow';
                    selectedShapes.forEach((s) => {
                      if (isRectangle(s) || isEllipse(s)) {
                        updateShape(s.id, { labelOverflow: overflow });
                      }
                    });
                  }}
                />
                <span>Shrink text to fit</span>
              </label>
            </div>
            {/* Label offset controls */}
            {shape.label && (
              <div className="label-offset-row">
                <CompactNumberInput
                  label="Offset X"
                  value={shape.labelOffsetX || 0}
                  onChange={(val) => {
                    selectedShapes.forEach((s) => {
                      if (isRectangle(s) || isEllipse(s)) {
                        updateShape(s.id, { labelOffsetX: val });
                      }
                    });
                  }}
                  min={-500}
                  max={500}
                  suffix="px"
                />
                <CompactNumberInput
                  label="Offset Y"
                  value={shape.labelOffsetY ?? iconLabelDefaultOffsetY}
                  onChange={(val) => {
                    selectedShapes.forEach((s) => {
                      if (isRectangle(s) || isEllipse(s)) {
                        updateShape(s.id, { labelOffsetY: val });
                      }
                    });
                  }}
                  min={-500}
                  max={500}
                  suffix="px"
                />
                {(shape.labelOffsetX != null || shape.labelOffsetY != null) ? (
                  <button
                    className="label-offset-reset"
                    onClick={() => {
                      // Clear (not zero) so an icon shape falls back to the
                      // computed offset; explicit 0 would pin the label to centre.
                      selectedShapes.forEach((s) => {
                        if (isRectangle(s) || isEllipse(s)) {
                          updateShape(s.id, clearFields('labelOffsetX', 'labelOffsetY'));
                        }
                      });
                    }}
                    title="Reset label position"
                  >
                    Reset
                  </button>
                ) : null}
              </div>
            )}
          </PropertySection>
        )}

        {/* Icon Section for Rectangle and Ellipse */}
        {(isRectangle(shape) || isEllipse(shape)) && (
          <PropertySection id="icon" title="Icons" defaultExpanded={false}>
            {/* Multi-icon mode: shape has icons array */}
            {(shape.icons && shape.icons.length > 0) ? (
              <ProfileProp name="icons" tall>
                <IconListEditor
                  icons={shape.icons}
                  defaultColor={shape.stroke || '#333333'}
                  onChange={(icons) => {
                    selectedShapes.forEach((s) => {
                      if (isRectangle(s) || isEllipse(s)) {
                        updateShape(s.id, { icons });
                      }
                    });
                  }}
                />
              </ProfileProp>
            ) : (
              /* Legacy single-icon mode or no icons */
              <>
                <ProfileProp name="icons">
                  <ProfileProp name="iconId">
                    <IconPicker
                      value={shape.iconId}
                      onChange={(iconId: string | undefined) => {
                        selectedShapes.forEach((s) => {
                          if (isRectangle(s) || isEllipse(s)) {
                            updateShape(s.id, { iconId: iconId || '' });
                          }
                        });
                      }}
                    />
                  </ProfileProp>
                </ProfileProp>
                {shape.iconId && (
                  <>
                    {/* Migrate to multi-icon button */}
                    <button
                      className="migrate-to-multi-icon"
                      onClick={() => {
                        selectedShapes.forEach((s) => {
                          if ((isRectangle(s) || isEllipse(s)) && s.iconId) {
                            // Convert legacy icon to icons array
                            const legacyIcon: IconConfig = {
                              iconId: s.iconId,
                              position: s.iconPosition || 'top-left',
                            };
                            if (s.iconSize) legacyIcon.size = s.iconSize;
                            if (s.iconPadding) legacyIcon.padding = s.iconPadding;
                            if (s.iconColor) legacyIcon.color = s.iconColor;
                            if (s.iconDisplayMode) legacyIcon.displayMode = s.iconDisplayMode;
                            if (s.iconBadge) legacyIcon.badge = s.iconBadge;

                            updateShape(s.id, {
                              icons: [legacyIcon],
                              // Clear legacy properties
                              iconId: '',
                            });
                          }
                        });
                      }}
                      title="Convert to multi-icon mode to add more icons"
                    >
                      + Add More Icons
                    </button>

                    {/* Display Mode Selector */}
                    <ProfileProp name="iconDisplayMode">
                      <CompactSelect
                        label="Mode"
                        value={shape.iconDisplayMode || 'inside'}
                        items={ICON_DISPLAY_MODE_ITEMS}
                        onChange={(next) => {
                          const val = next as IconDisplayMode;
                          selectedShapes.forEach((s) => {
                            if (isRectangle(s) || isEllipse(s)) {
                              updateShape(s.id, { iconDisplayMode: val });
                            }
                          });
                        }}
                      />
                    </ProfileProp>

                    <ProfileProp name="iconSize">
                      <CompactNumberInput
                        label="Size"
                        value={shape.iconSize || 24}
                        onChange={(val) => {
                          selectedShapes.forEach((s) => {
                            if (isRectangle(s) || isEllipse(s)) {
                              updateShape(s.id, { iconSize: val });
                            }
                          });
                        }}
                        min={12}
                        max={64}
                        suffix="px"
                      />
                    </ProfileProp>

                    {/* Hide padding/position for icon-only mode */}
                    {shape.iconDisplayMode !== 'icon-only' && (
                      <>
                        <ProfileProp name="iconPadding">
                          <CompactNumberInput
                            label="Padding"
                            value={shape.iconPadding || 8}
                            onChange={(val) => {
                              selectedShapes.forEach((s) => {
                                if (isRectangle(s) || isEllipse(s)) {
                                  updateShape(s.id, { iconPadding: val });
                                }
                              });
                            }}
                            min={0}
                            max={32}
                            suffix="px"
                          />
                        </ProfileProp>
                        <ProfileProp name="iconPosition">
                          <CompactSelect
                            label="Position"
                            value={shape.iconPosition || 'top-left'}
                            items={ICON_POSITION_ITEMS}
                            onChange={(next) => {
                              const val = next as IconPosition;
                              selectedShapes.forEach((s) => {
                                if (isRectangle(s) || isEllipse(s)) {
                                  updateShape(s.id, { iconPosition: val });
                                }
                              });
                            }}
                          />
                        </ProfileProp>
                      </>
                    )}

                    <div className="icon-color-row">
                      <ProfileProp name="iconColor">
                        <CompactColorInput
                          label="Color"
                          value={shape.iconColor || shape.stroke || '#333333'}
                          onChange={(color) => {
                            selectedShapes.forEach((s) => {
                              if (isRectangle(s) || isEllipse(s)) {
                                updateShape(s.id, { iconColor: color });
                              }
                            });
                          }}
                        />
                      </ProfileProp>
                      {shape.iconColor && (
                        <button
                          className="icon-color-reset"
                          onClick={() => {
                            selectedShapes.forEach((s) => {
                              if (isRectangle(s) || isEllipse(s)) {
                                updateShape(s.id, { iconColor: '' });
                              }
                            });
                          }}
                          title="Reset to stroke color"
                        >
                          Reset
                        </button>
                      )}
                    </div>

                    {/* Badge Options (when mode = 'badge') */}
                    {shape.iconDisplayMode === 'badge' && (
                      <ProfileProp name="iconBadge" tall>
                        <div className="badge-options">
                          <div className="badge-options-header">Badge Options</div>
                          <CompactSelect
                            label="Shape"
                            value={shape.iconBadge?.shape || 'circle'}
                            items={ICON_BADGE_SHAPE_ITEMS}
                            onChange={(next) => {
                              const badgeShape = next as IconBadgeShape;
                              selectedShapes.forEach((s) => {
                                if (isRectangle(s) || isEllipse(s)) {
                                  const currentBadge = s.iconBadge || { ...DEFAULT_BADGE_CONFIG };
                                  updateShape(s.id, {
                                    iconBadge: { ...currentBadge, shape: badgeShape },
                                  });
                                }
                              });
                            }}
                          />
                          <CompactColorInput
                            label="Background"
                            value={shape.iconBadge?.backgroundColor || '#ffffff'}
                            onChange={(color) => {
                              selectedShapes.forEach((s) => {
                                if (isRectangle(s) || isEllipse(s)) {
                                  const currentBadge = s.iconBadge || { ...DEFAULT_BADGE_CONFIG };
                                  updateShape(s.id, {
                                    iconBadge: { ...currentBadge, backgroundColor: color },
                                  });
                                }
                              });
                            }}
                          />
                          <CompactColorInput
                            label="Border"
                            value={shape.iconBadge?.borderColor || ''}
                            onChange={(color) => {
                              selectedShapes.forEach((s) => {
                                if (isRectangle(s) || isEllipse(s)) {
                                  const currentBadge = s.iconBadge || { ...DEFAULT_BADGE_CONFIG };
                                  const updatedBadge = {
                                    ...currentBadge,
                                    borderWidth: color ? (currentBadge.borderWidth || 1) : 0,
                                  };
                                  if (color) {
                                    updatedBadge.borderColor = color;
                                  } else {
                                    delete updatedBadge.borderColor;
                                  }
                                  updateShape(s.id, { iconBadge: updatedBadge });
                                }
                              });
                            }}
                          />
                          {shape.iconBadge?.borderColor && (
                            <CompactNumberInput
                              label="Border Width"
                              value={shape.iconBadge?.borderWidth || 1}
                              onChange={(val) => {
                                selectedShapes.forEach((s) => {
                                  if (isRectangle(s) || isEllipse(s)) {
                                    const currentBadge = s.iconBadge || { ...DEFAULT_BADGE_CONFIG };
                                    updateShape(s.id, {
                                      iconBadge: { ...currentBadge, borderWidth: val },
                                    });
                                  }
                                });
                              }}
                              min={0}
                              max={4}
                              suffix="px"
                            />
                          )}
                          <div className="compact-checkbox-row">
                            <label className="compact-checkbox-label">
                              <input
                                type="checkbox"
                                checked={shape.iconBadge?.shadow || false}
                                onChange={(e) => {
                                  const shadow = e.target.checked;
                                  selectedShapes.forEach((s) => {
                                    if (isRectangle(s) || isEllipse(s)) {
                                      const currentBadge = s.iconBadge || { ...DEFAULT_BADGE_CONFIG };
                                      updateShape(s.id, {
                                        iconBadge: { ...currentBadge, shadow },
                                      });
                                    }
                                  });
                                }}
                              />
                              Shadow
                            </label>
                          </div>
                        </div>
                      </ProfileProp>
                    )}
                  </>
                )}
              </>
            )}
          </PropertySection>
        )}

        {/* Text Shape Properties */}
        {isText(shape) && (
          <PropertySection id="text" title="Text" defaultExpanded>
            <textarea
              value={shape.text}
              onChange={(e) => {
                const val = e.target.value;
                selectedShapes.forEach((s) => {
                  if (isText(s)) updateShape(s.id, { text: val });
                });
              }}
              className="property-textarea"
              rows={3}
            />
            <ProfileProp name="fontSize">
              <CompactNumberInput
                label="Font Size"
                value={shape.fontSize}
                onChange={(val) => {
                  selectedShapes.forEach((s) => {
                    if (isText(s)) updateShape(s.id, { fontSize: val });
                  });
                }}
                min={8}
                max={200}
                suffix="px"
              />
            </ProfileProp>
            <ProfileProp name="fontFamily">
              <FontRow
                value={shape.fontFamily}
                onChange={(css) => {
                  selectedShapes.forEach((s) => {
                    if (isText(s)) updateShape(s.id, { fontFamily: css ?? FOLLOW_DOCUMENT_FONT });
                  });
                }}
              />
            </ProfileProp>
            <div className="align-row">
              <label className="align-label">Align</label>
              <div className="align-buttons">
                {(['left', 'center', 'right'] as TextAlign[]).map((align) => (
                  <button
                    key={align}
                    className={`align-button ${shape.textAlign === align ? 'active' : ''}`}
                    onClick={() => {
                      selectedShapes.forEach((s) => {
                        if (isText(s)) updateShape(s.id, { textAlign: align });
                      });
                    }}
                    title={align}
                  >
                    {align === 'left' ? '\u2190' : align === 'center' ? '\u2194' : '\u2192'}
                  </button>
                ))}
              </div>
              <div className="align-buttons">
                {(['top', 'middle', 'bottom'] as VerticalAlign[]).map((align) => (
                  <button
                    key={align}
                    className={`align-button ${shape.verticalAlign === align ? 'active' : ''}`}
                    onClick={() => {
                      selectedShapes.forEach((s) => {
                        if (isText(s)) updateShape(s.id, { verticalAlign: align });
                      });
                    }}
                    title={align}
                  >
                    {align === 'top' ? '\u2191' : align === 'middle' ? '\u2195' : '\u2193'}
                  </button>
                ))}
              </div>
            </div>
          </PropertySection>
        )}

        {/* Position Section - collapsed by default, for core shapes only */}
        {!isGroupSelected && !isLibraryShapeSelected && (
          <PropertySection
            id="position"
            title="Position"
            defaultExpanded={false}
            summary={`${Math.round(shape.x)}, ${Math.round(shape.y)}`}
          >
            <div className="property-grid-2">
              <InfoRow label="X" value={Math.round(shape.x)} />
              <InfoRow label="Y" value={Math.round(shape.y)} />
            </div>
            <div className="rotation-row">
              <label className="compact-number-label">Rotation</label>
              <input
                type="number"
                className="rotation-input"
                value={
                  rotationUnit === 'degrees'
                    ? Math.round((shape.rotation * 180) / Math.PI)
                    : Math.round(shape.rotation * 1000) / 1000
                }
                step={rotationUnit === 'degrees' ? 1 : 0.05}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  if (Number.isNaN(v)) return;
                  const rad = rotationUnit === 'degrees' ? (v * Math.PI) / 180 : v;
                  handleBulkUpdate({ rotation: rad });
                }}
              />
              <div className="rotation-unit-toggle" role="group" aria-label="Rotation unit">
                <button
                  type="button"
                  className={rotationUnit === 'degrees' ? 'active' : ''}
                  onClick={() => setRotationUnit('degrees')}
                  title="Degrees"
                >
                  °
                </button>
                <button
                  type="button"
                  className={rotationUnit === 'radians' ? 'active' : ''}
                  onClick={() => setRotationUnit('radians')}
                  title="Radians"
                >
                  rad
                </button>
              </div>
            </div>
          </PropertySection>
        )}

        {/* Size Section - collapsed by default */}
        {(isRectangle(shape) || isEllipse(shape)) && (
          <PropertySection
            id="size"
            title="Size"
            defaultExpanded={false}
            summary={
              isRectangle(shape)
                ? `${Math.round(shape.width)} × ${Math.round(shape.height)}`
                : isEllipse(shape)
                  ? `${Math.round(shape.radiusX)} × ${Math.round(shape.radiusY)}`
                  : undefined
            }
          >
            {isRectangle(shape) && (
              <div className="property-grid-2">
                <InfoRow label="Width" value={Math.round(shape.width)} />
                <InfoRow label="Height" value={Math.round(shape.height)} />
              </div>
            )}
            {isEllipse(shape) && (
              <div className="property-grid-2">
                <InfoRow label="Radius X" value={Math.round(shape.radiusX)} />
                <InfoRow label="Radius Y" value={Math.round(shape.radiusY)} />
              </div>
            )}
          </PropertySection>
        )}

        {/* Line Endpoints - collapsed by default */}
        {isLine(shape) && (
          <PropertySection id="endpoints" title="Endpoints" defaultExpanded={false}>
            <InfoRow label="Start" value={`(${Math.round(shape.x)}, ${Math.round(shape.y)})`} />
            <InfoRow label="End" value={`(${Math.round(shape.x2)}, ${Math.round(shape.y2)})`} />
          </PropertySection>
        )}

        {/* Connector Routing Section */}
        {isConnector(shape) && (
          <PropertySection id="connector-routing" title="Routing" defaultExpanded>
            <div className="compact-segmented-row">
              <SegmentedControl
                ariaLabel="Routing"
                value={(shape.routingMode as RoutingMode) || 'straight'}
                options={ROUTING_MODE_OPTIONS}
                onValueChange={(val) => {
                  selectedShapes.forEach((s) => {
                    if (isConnector(s)) {
                      // When switching to straight, clear waypoints by setting empty array
                      // When switching to orthogonal, keep existing or set empty
                      updateShape(s.id, {
                        routingMode: val,
                        waypoints: val === 'straight' ? [] : (s.waypoints || []),
                      });
                    }
                  });
                }}
              />
            </div>
          </PropertySection>
        )}

        {/* Connector Type Section */}
        {isConnector(shape) && (
          <PropertySection id="connector-type" title="Connector Type" defaultExpanded>
            <div className="compact-segmented-row">
              <SegmentedControl
                ariaLabel="Connector type"
                value={(shape.connectorType as ConnectorType) || 'default'}
                options={CONNECTOR_TYPE_OPTIONS}
                onValueChange={(val) => {
                  selectedShapes.forEach((s) => {
                    if (isConnector(s)) {
                      // Reset type-specific properties when changing type
                      // Use 'none' as reset value (effectively disables the markers)
                      const updates: Partial<typeof s> = { connectorType: val };
                      if (val !== 'erd') {
                        updates.startCardinality = 'none';
                        updates.endCardinality = 'none';
                      }
                      if (val !== 'uml-class') {
                        updates.startUMLMarker = 'none';
                        updates.endUMLMarker = 'none';
                      }
                      updateShape(s.id, updates);
                    }
                  });
                }}
              />
            </div>
            <ProfileProp name="lineStyle">
              <CompactSelect
                label="Line Style"
                value={shape.lineStyle || 'solid'}
                items={LINE_STYLE_ITEMS}
                onChange={(next) => {
                  const val = next as LineStyle;
                  selectedShapes.forEach((s) => {
                    if (isConnector(s)) {
                      updateShape(s.id, { lineStyle: val });
                    }
                  });
                }}
              />
            </ProfileProp>
            {/*
              Per-endpoint arrowhead style. Hidden when the connector type uses
              its own endpoint markers (ERD cardinality / UML markers) — those
              sections own the endpoint appearance for those diagram styles.
            */}
            {(!shape.connectorType || shape.connectorType === 'default') && (
              <>
                <ProfileProp name="startArrow">
                  <CompactSelect
                    label="Start Arrow"
                    value={resolveArrowStyle(shape, 'start')}
                    items={ARROW_STYLE_ITEMS}
                    onChange={(next) => {
                      const val = next as ArrowStyle;
                      selectedShapes.forEach((s) => {
                        if (isConnector(s)) {
                          updateShape(s.id, {
                            startArrowStyle: val,
                            // Mirror to legacy boolean so older code paths
                            // and downstream consumers stay in sync.
                            startArrow: val !== 'none',
                          });
                        }
                      });
                    }}
                  />
                </ProfileProp>
                <ProfileProp name="endArrow">
                  <CompactSelect
                    label="End Arrow"
                    value={resolveArrowStyle(shape, 'end')}
                    items={ARROW_STYLE_ITEMS}
                    onChange={(next) => {
                      const val = next as ArrowStyle;
                      selectedShapes.forEach((s) => {
                        if (isConnector(s)) {
                          updateShape(s.id, {
                            endArrowStyle: val,
                            endArrow: val !== 'none',
                          });
                        }
                      });
                    }}
                  />
                </ProfileProp>
              </>
            )}
          </PropertySection>
        )}

        {/* UML Class Diagram Markers Section */}
        {isConnector(shape) && shape.connectorType === 'uml-class' && (
          <PropertySection id="uml-markers" title="UML Markers" defaultExpanded>
            <CompactSelect
              label="Start"
              value={shape.startUMLMarker || 'none'}
              items={UML_MARKER_ITEMS}
              onChange={(next) => {
                const val = next as UMLClassMarker;
                selectedShapes.forEach((s) => {
                  if (isConnector(s)) {
                    updateShape(s.id, { startUMLMarker: val });
                  }
                });
              }}
            />
            <CompactSelect
              label="End"
              value={shape.endUMLMarker || 'none'}
              items={UML_MARKER_ITEMS}
              onChange={(next) => {
                const val = next as UMLClassMarker;
                selectedShapes.forEach((s) => {
                  if (isConnector(s)) {
                    updateShape(s.id, { endUMLMarker: val });
                  }
                });
              }}
            />
            <div className="property-hint">
              Quick presets:
            </div>
            <div className="preset-buttons">
              <button
                className="preset-button"
                title="Association (solid line)"
                onClick={() => {
                  selectedShapes.forEach((s) => {
                    if (isConnector(s)) {
                      updateShape(s.id, {
                        lineStyle: 'solid',
                        startUMLMarker: 'none',
                        endUMLMarker: 'none',
                      });
                    }
                  });
                }}
              >—</button>
              <button
                className="preset-button"
                title="Aggregation (hollow diamond)"
                onClick={() => {
                  selectedShapes.forEach((s) => {
                    if (isConnector(s)) {
                      updateShape(s.id, {
                        lineStyle: 'solid',
                        startUMLMarker: 'diamond',
                        endUMLMarker: 'none',
                      });
                    }
                  });
                }}
              >◇—</button>
              <button
                className="preset-button"
                title="Composition (filled diamond)"
                onClick={() => {
                  selectedShapes.forEach((s) => {
                    if (isConnector(s)) {
                      updateShape(s.id, {
                        lineStyle: 'solid',
                        startUMLMarker: 'diamond-filled',
                        endUMLMarker: 'none',
                      });
                    }
                  });
                }}
              >◆—</button>
              <button
                className="preset-button"
                title="Inheritance (hollow triangle)"
                onClick={() => {
                  selectedShapes.forEach((s) => {
                    if (isConnector(s)) {
                      updateShape(s.id, {
                        lineStyle: 'solid',
                        startUMLMarker: 'none',
                        endUMLMarker: 'triangle',
                      });
                    }
                  });
                }}
              >—▷</button>
              <button
                className="preset-button"
                title="Realization (dashed + triangle)"
                onClick={() => {
                  selectedShapes.forEach((s) => {
                    if (isConnector(s)) {
                      updateShape(s.id, {
                        lineStyle: 'dashed',
                        startUMLMarker: 'none',
                        endUMLMarker: 'triangle',
                      });
                    }
                  });
                }}
              >- -▷</button>
              <button
                className="preset-button"
                title="Dependency (dashed + arrow)"
                onClick={() => {
                  selectedShapes.forEach((s) => {
                    if (isConnector(s)) {
                      updateShape(s.id, {
                        lineStyle: 'dashed',
                        startUMLMarker: 'none',
                        endUMLMarker: 'arrow',
                      });
                    }
                  });
                }}
              >- -&gt;</button>
            </div>
          </PropertySection>
        )}

        {/* Connector Cardinality Section (ERD Crow's Foot) - only show when connectorType is 'erd' */}
        {isConnector(shape) && (shape.connectorType === 'erd' || (!shape.connectorType && (shape.startCardinality || shape.endCardinality))) && (
          <PropertySection id="connector-cardinality" title="ERD Cardinality" defaultExpanded>
            <CompactSelect
              label="Start"
              value={shape.startCardinality || 'none'}
              items={ERD_CARDINALITY_ITEMS}
              onChange={(next) => {
                const val = next as ERDCardinality;
                selectedShapes.forEach((s) => {
                  if (isConnector(s)) {
                    updateShape(s.id, { startCardinality: val });
                  }
                });
              }}
            />
            <CompactSelect
              label="End"
              value={shape.endCardinality || 'none'}
              items={ERD_CARDINALITY_ITEMS}
              onChange={(next) => {
                const val = next as ERDCardinality;
                selectedShapes.forEach((s) => {
                  if (isConnector(s)) {
                    updateShape(s.id, { endCardinality: val });
                  }
                });
              }}
            />
            <div className="property-hint">
              Crow's Foot notation for entity-relationship diagrams
            </div>
          </PropertySection>
        )}

        {/* Connector Label Section */}
        {isConnector(shape) && (
          <PropertySection id="connector-label" title="Label" defaultExpanded>
            <input
              type="text"
              value={shape.label || ''}
              onChange={(e) => {
                const val = e.target.value;
                selectedShapes.forEach((s) => {
                  if (isConnector(s)) {
                    // Use empty string instead of undefined for empty label
                    updateShape(s.id, { label: val });
                  }
                });
              }}
              className="property-text-input"
              placeholder="Enter label..."
            />
            <ProfileProp name="labelFontSize">
              <CompactNumberInput
                label="Font Size"
                value={shape.labelFontSize || 12}
                onChange={(val) => {
                  selectedShapes.forEach((s) => {
                    if (isConnector(s)) {
                      updateShape(s.id, { labelFontSize: val });
                    }
                  });
                }}
                min={8}
                max={32}
              />
            </ProfileProp>
            <ProfileProp name="labelFontFamily">
              <FontRow
                value={shape.labelFontFamily}
                onChange={(css) => {
                  selectedShapes.forEach((s) => {
                    if (isConnector(s)) updateShape(s.id, labelFontUpdate(css));
                  });
                }}
              />
            </ProfileProp>
            <ProfileProp name="labelColor">
              <CompactColorInput
                label="Color"
                value={shape.labelColor || shape.stroke || '#000000'}
                onChange={(color) => {
                  selectedShapes.forEach((s) => {
                    if (isConnector(s)) {
                      updateShape(s.id, { labelColor: color });
                    }
                  });
                }}
                showAuto
              />
            </ProfileProp>
            <CompactColorInput
              label="Background"
              value={shape.labelBackground || ''}
              onChange={(color) => {
                selectedShapes.forEach((s) => {
                  if (isConnector(s)) {
                    updateShape(s.id, { labelBackground: color });
                  }
                });
              }}
              showNoFill
            />
            <div className="compact-checkbox-row">
              <label>
                <input
                  type="checkbox"
                  checked={shape.labelOverflow === 'squeeze-into'}
                  onChange={(e) => {
                    const overflow: LabelOverflow = e.target.checked ? 'squeeze-into' : 'overflow';
                    selectedShapes.forEach((s) => {
                      if (isConnector(s)) {
                        updateShape(s.id, { labelOverflow: overflow });
                      }
                    });
                  }}
                />
                <span>Shrink text to fit</span>
              </label>
            </div>
            {/* Label offset controls */}
            {shape.label && (
              <div className="label-offset-row">
                <CompactNumberInput
                  label="Offset X"
                  value={shape.labelOffsetX || 0}
                  onChange={(val) => {
                    selectedShapes.forEach((s) => {
                      if (isConnector(s)) {
                        updateShape(s.id, { labelOffsetX: val });
                      }
                    });
                  }}
                  min={-500}
                  max={500}
                  suffix="px"
                />
                <CompactNumberInput
                  label="Offset Y"
                  value={shape.labelOffsetY || 0}
                  onChange={(val) => {
                    selectedShapes.forEach((s) => {
                      if (isConnector(s)) {
                        updateShape(s.id, { labelOffsetY: val });
                      }
                    });
                  }}
                  min={-500}
                  max={500}
                  suffix="px"
                />
                {(shape.labelOffsetX != null || shape.labelOffsetY != null) ? (
                  <button
                    className="label-offset-reset"
                    onClick={() => {
                      selectedShapes.forEach((s) => {
                        if (isConnector(s)) {
                          updateShape(s.id, clearFields('labelOffsetX', 'labelOffsetY'));
                        }
                      });
                    }}
                    title="Reset label position"
                  >
                    Reset
                  </button>
                ) : null}
              </div>
            )}
          </PropertySection>
        )}

        {/* Connector Endpoints Section */}
        {isConnector(shape) && (
          <PropertySection id="connector-endpoints" title="Endpoints" defaultExpanded={false}>
            <InfoRow label="Start" value={`(${Math.round(shape.x)}, ${Math.round(shape.y)})`} />
            <InfoRow label="End" value={`(${Math.round(shape.x2)}, ${Math.round(shape.y2)})`} />
          </PropertySection>
        )}

        {/* FileShape Section */}
        {isFile(shape) && (
          <FileShapeProperties shape={shape} updateShape={updateShape} />
        )}
      </div>
    </>
  );
}

/**
 * The panel's frame: its width, the resize handle and, when Layers shares the
 * panel, the tab row and the Layers tab (DSK-26). Only the shown tab mounts, so
 * on the Layers tab none of the properties' hooks run.
 */
function PropertyPanelFrame({ className, layersTab = false, tabRowInHeader = false }: PropertyPanelProps) {
  const hasSelection = useSessionStore((state) => state.selectedIds.size > 0);
  const storedTab = useUIPreferencesStore((s) => s.sidePanelTab);
  const setSidePanelTab = useUIPreferencesStore((s) => s.setSidePanelTab);
  const showingLayers = layersTab && storedTab === 'layers';
  const showProperties = useCallback(() => setSidePanelTab('properties'), [setSidePanelTab]);
  // A read-only document can still hold a selection (Select all selects there),
  // so its properties show, out of reach: the body sits in a disabled fieldset,
  // which takes its native controls from the keyboard as well as the pointer
  // (`pointer-events` alone left Tab and F6 a way in; `inert` is unreliable on
  // WebKitGTK/Tauri), and `pointer-events: none` there covers the rest. The tab
  // row and the resize handle stay in reach: they change no shape. The Layers
  // list keeps selecting, and disables its own edits.
  const isReadOnly = useActiveDocReadOnly();

  // Width is sourced from the layout store now — single source of truth so
  // both PropertyPanel and FlyoutPanel (when wrapping it) stay in sync.
  const propertiesState = useActivePanelState('properties');
  const { setPanelWidth } = useLayoutActions();
  const storedWidth = propertiesState.width ?? 240;

  const [width, setWidth] = useState(storedWidth);
  // The live width, committed to the layout store once per frame while a drag
  // runs, so an unpinned FlyoutPanel body (which sizes itself from the store)
  // tracks the drag instead of overflowing and only snapping back on release.
  const latestWidthRef = useRef(storedWidth);
  const resizeRafRef = useRef<number | null>(null);

  // Sync width with store
  useEffect(() => {
    setWidth(storedWidth);
  }, [storedWidth]);

  useEffect(
    () => () => {
      if (resizeRafRef.current !== null) cancelAnimationFrame(resizeRafRef.current);
    },
    [],
  );

  const handleResize = useCallback(
    (next: number) => {
      latestWidthRef.current = next;
      setWidth(next);
      if (resizeRafRef.current === null) {
        resizeRafRef.current = requestAnimationFrame(() => {
          resizeRafRef.current = null;
          setPanelWidth('properties', latestWidthRef.current);
        });
      }
    },
    [setPanelWidth],
  );

  // In a fly-out, a resize by hand counts towards its pin suggestion (DSK-40).
  const noteFlyoutUse = useNoteFlyoutUse();
  const handleResizeEnd = useCallback(
    (next: number) => {
      if (resizeRafRef.current !== null) {
        cancelAnimationFrame(resizeRafRef.current);
        resizeRafRef.current = null;
      }
      setPanelWidth('properties', next);
      noteFlyoutUse?.();
    },
    [setPanelWidth, noteFlyoutUse],
  );

  // Docked left, the handle is on the panel's right edge; docked right, on its left.
  const isLeftDock = className?.includes('property-panel-left-dock') ?? false;

  const body = (tabbed: boolean) =>
    isReadOnly && hasSelection ? (
      <fieldset className="property-panel-readonly" disabled>
        <PropertyPanelBody layersTab={tabbed} />
      </fieldset>
    ) : (
      <PropertyPanelBody layersTab={tabbed} />
    );

  return (
    <div className={`property-panel ${className ?? ''}`} style={{ width }}>
      <EdgeResizeHandle
        className="property-panel-resize-handle"
        edge={isLeftDock ? 'right' : 'left'}
        size={width}
        min={MIN_WIDTH}
        max={MAX_WIDTH}
        onResize={handleResize}
        onResizeEnd={handleResizeEnd}
        label="Resize the Properties panel"
      />
      {layersTab ? (
        <>
          {/* Docked, the panel's first row: the tabs, then Unpin when it was
              pinned (DSK-301), beside the tab list rather than in it. */}
          {!tabRowInHeader && (
            <div className="property-panel-tab-bar">
              <SharedPanelTabs className="side-panel-tabs--row" />
              <PanelUnpinButton panelId="properties" label="Properties and Layers" />
            </div>
          )}
          <div
            className="property-panel-tabpanel"
            role="tabpanel"
            id={SIDE_PANEL_TABPANEL_ID}
            aria-labelledby={sidePanelTabElementId(showingLayers ? 'layers' : 'properties')}
          >
            {showingLayers ? <LayerPanel embedded onShowProperties={showProperties} /> : body(true)}
          </div>
        </>
      ) : (
        body(false)
      )}
    </div>
  );
}

export function PropertyPanel(props: PropertyPanelProps = {}) {
  return (
    <ProfileDeparturesProvider>
      <PropertyPanelFrame {...props} />
    </ProfileDeparturesProvider>
  );
}
