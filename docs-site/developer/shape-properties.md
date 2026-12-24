---
title: Shape Properties
description: Reference for every shape property in DocuShark — appearance, position, behavior, and metadata fields.
---

# Shape Properties

Every shape in DocuShark has properties that control its appearance and behavior. This reference covers all available properties.

## Common Properties

These properties are available on all shapes, except where a row says otherwise:

### Position & Size

| Property | Type | Description |
|----------|------|-------------|
| `x` | number | X coordinate (world space) |
| `y` | number | Y coordinate (world space) |
| `width` | number | Shape width in pixels (not on ellipses, lines, connectors or groups) |
| `height` | number | Shape height in pixels (not on ellipses, lines, connectors or groups) |
| `rotation` | number | Rotation angle in **radians** (the property panel edits it in degrees) |

Ellipses are sized by `radiusX` and `radiusY`, lines and connectors run from `x`, `y` to `x2`, `y2`, and a group's extent comes from its `childIds`.

### Appearance

| Property | Type | Description |
|----------|------|-------------|
| `fill` | string \| null | Fill color (hex, rgb, or named color); `null` for no fill |
| `stroke` | string \| null | Stroke color; `null` for no stroke |
| `strokeWidth` | number | Stroke width in world units |
| `opacity` | number | Overall shape opacity, `0`–`1` |

### Shadow

Shadows are opt-in on the shapes that support them (such as groups) via a single
`shadowConfig` object — see `ShadowConfig` in `src/shapes/GroupStyles.ts` for its
fields (color, blur, offset). It is not a flat per-shape property.

### Label

Rectangles, ellipses, lines and library shapes carry an optional label. Library
shapes that draw their own text (UML classes, ERD entities, activity and
sequence shapes) read `label` and `labelColor` and lay the text out themselves.

| Property | Type | Description |
|----------|------|-------------|
| `label` | string | The label text |
| `labelFontSize` | number | Font size in world units (default `14`) |
| `labelFontFamily` | string | A CSS font-family list; absent follows the document font |
| `labelColor` | string | A colour, or `auto` (Automatic): black or white, whichever reads on the shape's fill, or on what's behind the shape when the label sits off it. New rectangles, ellipses and library shapes start with `auto` |
| `labelBackground` | string | A background pill behind the text (default none) |
| `labelOffsetX` / `labelOffsetY` | number | Offset from the shape's centre (default `0`) |
| `labelOverflow` | enum | When the text doesn't fit: `overflow` (the default) wraps and cuts the lines past the box, `squeeze-into` wraps and then shrinks the font, `break-word` also breaks a word too long for a line |

### Icon

Rectangles, ellipses and library shapes that support icons:

| Property | Type | Description |
|----------|------|-------------|
| `iconId` | string | The icon: `builtin:<name>` or a blob id |
| `iconSize` | number | Size in pixels (default `24`) |
| `iconPadding` | number | Padding from the corner (default `8`) |
| `iconColor` | string | Colour override (default: the icon's own colours) |
| `iconPosition` | enum | Where it sits (default `top-left`) |
| `iconDisplayMode` | enum | `inside`, `badge` or `icon-only` (default `inside`) |
| `icons` | IconConfig[] | Several icons; overrides the single-icon fields when present |

### State

| Property | Type | Description |
|----------|------|-------------|
| `locked` | boolean | Prevent editing |
| `visible` | boolean | Shape visibility |
| `opacity` | number | Overall opacity (0-1) |

## Rectangle

Additional properties for rectangles:

| Property | Type | Description |
|----------|------|-------------|
| `cornerRadius` | number | Rounded corner radius |

## Ellipse

Ellipses add `radiusX` and `radiusY` (the horizontal and vertical radii) on top of the common properties.

## Line

| Property | Type | Description |
|----------|------|-------------|
| `x` | number | Start point X (the shape's base position) |
| `y` | number | Start point Y |
| `x2` | number | End point X |
| `y2` | number | End point Y |
| `startArrow` | boolean | Arrowhead at the start |
| `endArrow` | boolean | Arrowhead at the end |

A line takes the common [Label](#label) properties. Unlike a connector, it has no dashed style.

## Text

| Property | Type | Description |
|----------|------|-------------|
| `text` | string | Text content |
| `fontFamily` | string | Font family name |
| `fontSize` | number | Font size |
| `textAlign` | enum | `left`, `center`, `right` |
| `verticalAlign` | enum | `top`, `middle`, `bottom` |
| `width` | number | Text box width |
| `height` | number | Text box height |

Text colour comes from the common `fill` property — there is no separate `textColor` field.

## Connector

| Property | Type | Description |
|----------|------|-------------|
| `routingMode` | enum | `orthogonal`, `curved`, `straight` |
| `startShapeId` / `endShapeId` | string | The shapes the connector links |
| `startAnchor` / `endAnchor` | AnchorPosition | Which anchor on each shape (`top`/`right`/`bottom`/`left`/`center`) |
| `waypoints` | Point[] | Manual routing points |
| `startArrowStyle` | enum | Arrowhead at start: `none`, `triangle`, `open`, `diamond` |
| `endArrowStyle` | enum | Arrowhead at end (same options) |
| `lineStyle` | enum | `solid` or `dashed` |
| `label` | string | Connector label text |
| `labelPosition` | number | Label position (0-1 along path) |
| `flowType` | enum | `control` (solid, default), `object` (dashed) — activity diagram data vs. control flow |

Sequence-diagram-specific connector semantics (sync/async markers, guard conditions, message numbering, self-messages) are covered in DocuShark's Software Engineering guides, not this reference.

### Connection Ports

The five standard connection anchors (`STANDARD_ANCHOR_POSITIONS`) are:

| Port | Position |
|------|----------|
| `top` | Top center |
| `right` | Right center |
| `bottom` | Bottom center |
| `left` | Left center |
| `center` | Center of shape |

Some library shapes (UML classes, ERD entities) expose extra anchors on their individual rows or compartments beyond these five.

## Group

| Property | Type | Description |
|----------|------|-------------|
| `childIds` | string[] | Array of child shape IDs |
| `name` | string | The group's name, shown in Layers and when choosing a diagram for the writing (not drawn on the canvas) |
| `layerColor` | string | A colour badge in Layers (not drawn on the canvas) |
| `showBackground` | boolean | Draw a background behind the children |
| `backgroundColor` | string | Group background color |
| `patternConfig` | PatternConfig | A background pattern (stripes, hazard, gradients); see `PatternConfig` in `src/shapes/GroupStyles.ts` |
| `backgroundPadding` | number | Padding around the children |

Groups also support shadows via `shadowConfig` (see [Shadow](#shadow)).

## Embedded Images & Files

There is no standalone image shape. Embedded images and files use the **`file`**
shape (`FileShape`) — dragged onto the canvas — and decorative shape icons use the
common `iconId` property. See [Write → Files](/guide/write#files).

## Flowchart Shapes

Flowchart shapes take the common properties and draw their label the standard way.
A process box is a plain `rectangle`.

| Shape | Type | Drawn as |
|-------|------|----------|
| Decision | `diamond` | A diamond; the label follows its edges, then shrinks |
| Terminator | `terminator` | A pill (rounded ends) |
| Data | `data` | A parallelogram, for input and output |
| Document | `document` | A rectangle with a wavy bottom edge |
| Predefined Process | `predefined-process` | A rectangle with double side lines |
| Manual Input | `manual-input` | A box with a sloped top |
| Preparation | `preparation` | A hexagon |
| Connector | `connector-circle` | A small circle, for an on-page jump |
| Off-Page Connector | `off-page-connector` | A pentagon pointing down, for a jump to another page |

## UML Shapes

UML and ERD shapes keep their structured content in the shape's `customProperties`. The standard properties above (fill, stroke, label and so on) apply as well.

### Class, Interface, Abstract Class, Enumeration

The types `uml-class`, `uml-interface`, `uml-abstract-class` and `uml-enum` share one layout: a name compartment, then attributes, then methods.

| `customProperties` field | Type | Description |
|----------|------|-------------|
| `className` | string | The class name. Falls back to the shape's `label`. |
| `stereotype` | string | Stereotype text without guillemets, such as `interface`; it's drawn as «interface». |
| `attributes` | UMLClassMember[] | The attribute compartment. |
| `methods` | UMLClassMember[] | The method compartment. |

#### Member format

Attributes and methods have the same shape. A method's parameters are part of its `name`, and its `type` is the return type.

```json
{ "visibility": "+", "name": "save(path: string)", "type": "void", "isStatic": false }
```

`visibility` is `+` (public), `-` (private), `#` (protected) or `~` (package). Static members are drawn underlined.

### Actor

Stick figure for use case diagrams (`actor`). Its name, the `label`, is drawn below the figure.

### Use Case

Ellipse with centered label (`use-case`).

### System Boundary

A frame (`system-boundary`) that holds a system's use cases. Its name, the `label`, sits in the title bar at the top.

## ERD Shapes

### Entity and Weak Entity

The types `erd-entity` and `erd-weak-entity`. A weak entity is its own type, drawn with a double border.

| `customProperties` field | Type | Description |
|----------|------|-------------|
| `entityTitle` | string | The header text. Falls back to the shape's `label`. |
| `members` | ERDEntityMember[] | One row per column. |
| `rowSeparatorEnabled` | boolean | Lines between rows. Default `true`. |
| `rowSeparatorColor` | string | Defaults to the stroke colour. |
| `rowBackgroundColor` | string | Row background. |
| `rowAlternateColor` | string | Background for alternate rows. |
| `attributePaddingHorizontal` | number | Row padding in pixels. Default `8`. |
| `attributePaddingVertical` | number | Row padding in pixels. Default `2`. |

#### Member format

```json
{ "name": "user_id", "type": "INTEGER", "isPrimaryKey": true }
```

### Relationship

A diamond (`erd-relationship`) with the standard properties and a label. Cardinality belongs to the connectors: set a connector's type to **ERD** and choose each end.

## Property Panel Sections

The Property Panel organizes properties into these sections (the `PropertySection`
values in `src/shapes/ShapeMetadata.ts`):

- **appearance** — fill, stroke, opacity
- **dimensions** — position, size, rotation
- **label** — text content and typography
- **icon** — shape icon
- **endpoints** — line/connector arrowheads
- **routing** — connector routing
- **custom** — type-specific properties

## Programmatic Access

Access shape properties via the document store:

```javascript
import { useDocumentStore } from '@/store/documentStore';

// Get a shape
const shape = useDocumentStore.getState().getShape(shapeId);

// Read properties
console.log(shape.fill, shape.strokeWidth);

// Update properties
useDocumentStore.getState().updateShape(shapeId, {
  fill: '#ff0000',
  strokeWidth: 2
});
```
