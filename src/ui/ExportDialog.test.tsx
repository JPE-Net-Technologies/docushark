/** An SVG is drawn once, so its icons and file previews come first. */
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const steps = vi.hoisted(() => [] as string[]);
vi.mock('../utils/exportUtils', async (original) => ({
  ...(await original<typeof import('../utils/exportUtils')>()),
  imagesForDrawing: () => new Promise<void>((resolve) => setTimeout(() => resolve(void steps.push('images are here')))),
  exportToSvg: () => (steps.push('drawn'), '<svg/>'),
}));
vi.mock('../utils/downloadUtils', () => ({ downloadBlob: () => {}, downloadSvg: () => void steps.push('downloaded') }));

import '../shapes/Rectangle';
import type { Shape } from '../shapes/Shape';
import { useDocumentStore } from '../store/documentStore';
import { ExportDialog } from './ExportDialog';

afterEach(cleanup);

it('waits for them before it draws an SVG', async () => {
  const base = { rotation: 0, opacity: 1, locked: false, visible: true };
  useDocumentStore.setState({
    shapes: { a: { ...base, id: 'a', type: 'rectangle', x: 0, y: 0, width: 100, height: 50, strokeWidth: 2 } } as unknown as Record<string, Shape>,
    shapeOrder: ['a'],
  });
  const onClose = vi.fn();
  render(<ExportDialog isOpen scope="all" onClose={onClose} />);
  fireEvent.click(screen.getByRole('button', { name: 'SVG' }));
  fireEvent.click(screen.getByRole('button', { name: 'Export' }));
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(steps).toEqual(['images are here', 'drawn', 'downloaded']);
});
