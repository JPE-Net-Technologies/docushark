import { beforeEach, expect, it } from 'vitest';
import type { JSONContent } from '@tiptap/core';
import '../shapes/Rectangle';
import '../shapes/Group';
import { useDocumentStore } from '../store/documentStore';
import type { Shape } from '../shapes/Shape';
import { diagramsIn, diagramSizes } from './diagramSizes';

const diagram = (groupId: unknown): JSONContent => ({ type: 'embeddedGroup', attrs: { groupId } });
const page = (...content: JSONContent[]) => ({ name: 'Prose', content: { content: { type: 'doc', content }, version: 1 } });

it('finds the diagrams on every page, however deep, each once', () => {
  const quote = { type: 'blockquote', content: [diagram('b'), { type: 'paragraph' }] };
  expect(diagramsIn([page(diagram('a'), quote), page(diagram('a'), diagram('c'), diagram(null))])).toEqual(['a', 'b', 'c']);
  expect(diagramsIn([])).toEqual([]);
});

beforeEach(() => {
  const base = { rotation: 0, opacity: 1, locked: false, visible: true, x: 0, y: 0 };
  useDocumentStore.setState({
    shapes: {
      a: { ...base, id: 'a', type: 'rectangle', width: 100, height: 50, strokeWidth: 0 },
      g: { ...base, id: 'g', type: 'group', childIds: ['a'] },
    } as unknown as Record<string, Shape>,
    shapeOrder: ['g'],
  });
});

it('gives each its printed size, and none to one that’s gone', () => {
  expect(diagramSizes(['g', 'gone'])).toBe('100.0×50.0 ');
  useDocumentStore.getState().updateShape('g', { visible: false } as Partial<Shape>);
  expect(diagramSizes(['g'])).toBe('');
});

it('is the same wherever the diagram is moved to', () => {
  const sizes = new Set<string>();
  for (let x = 0; x < 500; x += 100 / 93) {
    useDocumentStore.getState().updateShape('a', { x, y: x / 3 } as Partial<Shape>);
    sizes.add(diagramSizes(['g']));
  }
  expect([...sizes]).toEqual(['100.0×50.0']);
});
