/**
 * How new UML and ERD shapes look (decided 2026-12-02): a near-white body with
 * a slate outline, as UML tools draw them. Marks and frames (a stick-figure
 * actor, a system boundary, a relation's arrow) start with no fill and an
 * Automatic outline instead, so they read on either theme. Flowcharts keep the
 * blue default. Definition defaults apply to new shapes only.
 */

/** A diagram body: a class, an entity, an action, a lifeline. */
export const UML_BODY = { defaultFill: '#f8fafc', defaultStroke: '#334155' } as const;

/** A mark or frame drawn by its outline alone. */
export const UML_GLYPH = { defaultFill: null, defaultStroke: 'auto' } as const;
