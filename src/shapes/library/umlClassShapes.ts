/**
 * UML Class Diagram shape definitions.
 *
 * This module defines shapes for creating UML class diagrams:
 * - Class (3-compartment box: name/attributes/methods)
 * - Interface, Abstract Class, Enum (class variants with stereotypes)
 * - Package (folder-like container)
 * - Note (dog-eared rectangle)
 * - Relationship indicators (association, aggregation, composition, inheritance, etc.)
 */

import type { LibraryShapeDefinition, CustomRenderFunction } from './ShapeLibraryTypes';
import { createStandardAnchors } from './ShapeLibraryTypes';
import { createStandardProperties } from '../ShapeMetadata';
import type { PropertyDefinition } from '../ShapeMetadata';
import type { LibraryShape } from '../Shape';
import { RecordedPath } from '../path/RecordedPath';
import { textColorOn } from '../label/textColor';
import { UML_BODY } from './umlLook';
import {
  CLASS_ROW_INSET,
  classBoxFonts,
  classContentOf,
  classRowWidth,
  classRowY,
  classTitleWidth,
  layoutClassBox,
} from './umlClassLayout';

export type { UMLClassMember } from './umlClassLayout';

/**
 * Draws a class box's text (a class, an interface, an abstract class or an
 * enumeration) on the layout its outline's dividers follow (DSK-300): every
 * member gets a row, and a static one is underlined.
 */
const renderClassBox: CustomRenderFunction = (ctx, shape) => {
  const content = classContentOf(shape);
  if (!content) return;
  const { width, height } = shape;
  const hw = width / 2;
  const hh = height / 2;
  const layout = layoutClassBox(content, height);
  const fonts = classBoxFonts(content, layout);
  const color = textColorOn(shape, shape.fill);

  ctx.fillStyle = color;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  if (content.stereotype && layout.stereotypeY !== null) {
    ctx.font = fonts.stereotype;
    ctx.fillText(`«${content.stereotype}»`, 0, -hh + layout.stereotypeY, classTitleWidth(width));
  }
  ctx.font = fonts.name;
  ctx.fillText(content.name, 0, -hh + layout.nameY, classTitleWidth(width));

  ctx.font = fonts.member;
  ctx.textAlign = 'left';
  const x = -hw + CLASS_ROW_INSET;
  const room = classRowWidth(width);
  content.sections.forEach((rows, section) => {
    rows.forEach((row, index) => {
      const y = -hh + classRowY(layout, section, index);
      ctx.fillText(row.text, x, y, room);
      if (row.underline) {
        const underlineY = y + layout.memberFont * 0.25;
        ctx.beginPath();
        ctx.moveTo(x, underlineY);
        ctx.lineTo(x + Math.min(ctx.measureText(row.text).width, room), underlineY);
        ctx.strokeStyle = color;
        ctx.lineWidth = 1;
        ctx.stroke();
      }
    });
  });
};

/**
 * A class box's outline: the box, a divider under a stereotype that has one,
 * and one above each compartment. Without a shape (the drag preview, the
 * picker), the layout of an empty box of `type`.
 */
const classBoxPath =
  (type: string) =>
  (width: number, height: number, shape?: LibraryShape): RecordedPath => {
    const path = new RecordedPath();
    const hw = width / 2;
    const hh = height / 2;
    path.rect(-hw, -hh, width, height);
    const content = classContentOf(shape ?? { type });
    if (!content) return path;
    const layout = layoutClassBox(content, height);
    const divider = (y: number) => {
      path.moveTo(-hw, -hh + y);
      path.lineTo(hw, -hh + y);
    };
    if (layout.stereotypeDividerY !== null) divider(layout.stereotypeDividerY);
    for (const section of layout.sections) divider(section.top);
    return path;
  };

/**
 * UML class properties with custom fields.
 */
const umlClassProperties: PropertyDefinition[] = [
  ...createStandardProperties({ includeLabel: false }),
  {
    // Top-level BaseShape field — see the matching note in erdShapes.ts. Must be
    // 'appearance' (top-level binding), not 'custom' (customProperties), or the
    // Text Color control silently does nothing. Automatic, as in erdShapes.ts.
    key: 'labelColor',
    label: 'Text Color',
    type: 'color',
    section: 'appearance',
    colorAllowAuto: true,
  },
];

/**
 * Class shape - 3-compartment box.
 * Top: class name, Middle: attributes, Bottom: methods.
 */
export const umlClassShape: LibraryShapeDefinition = {
  ...UML_BODY,
  type: 'uml-class',
  metadata: {
    type: 'uml-class',
    name: 'Class',
    category: 'uml-class',
    icon: '▤',
    properties: umlClassProperties,
    supportsLabel: false, // Custom rendering handles text
    supportsIcon: false,
    defaultWidth: 160,
    defaultHeight: 120,
    description: 'UML class with name, attributes, and methods compartments',
  },
  pathBuilder: classBoxPath('uml-class'),
  anchors: createStandardAnchors(),
  customRender: renderClassBox,
  textOnFill: true,
  customLabelRendering: true,
};

/**
 * Interface shape - class with stereotype indicator.
 * Represents an interface contract with attributes and methods.
 */
export const umlInterfaceShape: LibraryShapeDefinition = {
  ...UML_BODY,
  type: 'uml-interface',
  metadata: {
    type: 'uml-interface',
    name: 'Interface',
    category: 'uml-class',
    icon: '⟨I⟩',
    properties: umlClassProperties,
    supportsLabel: false, // Custom rendering handles text
    supportsIcon: false,
    defaultWidth: 160,
    defaultHeight: 140,
    description: 'UML interface with <<interface>> stereotype',
  },
  pathBuilder: classBoxPath('uml-interface'),
  anchors: createStandardAnchors(),
  customRender: renderClassBox,
  textOnFill: true,
  customLabelRendering: true,
};

/**
 * Abstract Class shape - class with abstract indicator.
 * Represents an abstract class that cannot be instantiated.
 */
export const umlAbstractClassShape: LibraryShapeDefinition = {
  ...UML_BODY,
  type: 'uml-abstract-class',
  metadata: {
    type: 'uml-abstract-class',
    name: 'Abstract Class',
    category: 'uml-class',
    icon: '⟨A⟩',
    properties: umlClassProperties,
    supportsLabel: false, // Custom rendering handles text
    supportsIcon: false,
    defaultWidth: 160,
    defaultHeight: 120,
    description: 'UML abstract class with <<abstract>> stereotype',
  },
  pathBuilder: classBoxPath('uml-abstract-class'),
  anchors: createStandardAnchors(),
  customRender: renderClassBox,
  textOnFill: true,
  customLabelRendering: true,
};

/**
 * Enum shape - class with enumeration stereotype.
 * Represents an enumeration type.
 */
export const umlEnumShape: LibraryShapeDefinition = {
  ...UML_BODY,
  type: 'uml-enum',
  metadata: {
    type: 'uml-enum',
    name: 'Enumeration',
    category: 'uml-class',
    icon: '⟨E⟩',
    properties: umlClassProperties,
    supportsLabel: false, // Custom rendering handles text
    supportsIcon: false,
    defaultWidth: 140,
    defaultHeight: 100,
    description: 'UML enumeration with <<enumeration>> stereotype',
  },
  pathBuilder: classBoxPath('uml-enum'),
  anchors: createStandardAnchors(),
  customRender: renderClassBox,
  textOnFill: true,
  customLabelRendering: true,
};

/**
 * Package shape - folder-like container.
 * Represents a namespace or module grouping.
 */
export const umlPackageShape: LibraryShapeDefinition = {
  ...UML_BODY,
  type: 'uml-package',
  frame: true,
  metadata: {
    type: 'uml-package',
    name: 'Package',
    category: 'uml-class',
    icon: '📁',
    properties: createStandardProperties({ includeLabel: true }),
    supportsLabel: true,
    supportsIcon: false,
    defaultWidth: 200,
    defaultHeight: 150,
    description: 'UML package for grouping related classes',
  },
  pathBuilder: (width, height) => {
    const path = new RecordedPath();
    const hw = width / 2;
    const hh = height / 2;
    const tabWidth = width * 0.35;
    const tabHeight = 20;

    // Tab (top-left)
    path.moveTo(-hw, -hh);
    path.lineTo(-hw, -hh - tabHeight);
    path.lineTo(-hw + tabWidth, -hh - tabHeight);
    path.lineTo(-hw + tabWidth + 10, -hh);

    // Main body
    path.moveTo(-hw, -hh);
    path.lineTo(hw, -hh);
    path.lineTo(hw, hh);
    path.lineTo(-hw, hh);
    path.closePath();

    return path;
  },
  anchors: [
    { position: 'center', x: () => 0, y: () => 0 },
    { position: 'top', x: () => 0, y: (_, h) => -h / 2 },
    { position: 'right', x: (w) => w / 2, y: () => 0 },
    { position: 'bottom', x: () => 0, y: (_, h) => h / 2 },
    { position: 'left', x: (w) => -w / 2, y: () => 0 },
  ],
  hitTestMode: 'bounds',
};

/**
 * Note shape - dog-eared rectangle.
 * For adding comments and annotations to diagrams.
 */
export const umlNoteShape: LibraryShapeDefinition = {
  ...UML_BODY,
  type: 'uml-note',
  metadata: {
    type: 'uml-note',
    name: 'Note',
    category: 'uml-class',
    icon: '📝',
    properties: createStandardProperties({ includeLabel: true }),
    supportsLabel: true,
    supportsIcon: false,
    defaultWidth: 120,
    defaultHeight: 80,
    description: 'Annotation or comment note',
  },
  pathBuilder: (width, height) => {
    const path = new RecordedPath();
    const hw = width / 2;
    const hh = height / 2;
    const foldSize = 15;

    // Main shape with folded corner (top-right)
    path.moveTo(-hw, -hh);
    path.lineTo(hw - foldSize, -hh);
    path.lineTo(hw, -hh + foldSize);
    path.lineTo(hw, hh);
    path.lineTo(-hw, hh);
    path.closePath();

    // Fold line
    path.moveTo(hw - foldSize, -hh);
    path.lineTo(hw - foldSize, -hh + foldSize);
    path.lineTo(hw, -hh + foldSize);

    return path;
  },
  anchors: createStandardAnchors(),
};

/**
 * All UML Class Diagram shape definitions.
 *
 * Note: UML relationship connectors (Association, Aggregation, Composition,
 * Inheritance, Realization, Dependency) are now handled via connector properties
 * (connectorType: 'uml-class', startUMLMarker, endUMLMarker, lineStyle) instead
 * of standalone shapes. See PropertyPanel's "UML Markers" section for presets.
 */
export const umlClassShapes: LibraryShapeDefinition[] = [
  umlClassShape,
  umlInterfaceShape,
  umlAbstractClassShape,
  umlEnumShape,
  umlPackageShape,
  umlNoteShape,
];
