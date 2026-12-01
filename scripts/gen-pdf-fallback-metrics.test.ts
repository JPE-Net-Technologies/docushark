import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { buildFallbackMetrics, METRICS_PATH, serialize } from './gen-pdf-fallback-metrics';

/**
 * Drift guard (DSK-247): the PDF exporter measures text in the fallback fonts
 * from `src/utils/pdfExport/fallbackMetrics.json`, so the table must be the
 * fonts' own. If this fails, a fallback font changed without regenerating:
 * run `bun run scripts/gen-pdf-fallback-metrics.ts`.
 */
describe('PDF fallback font metrics', () => {
  it('the committed table is generated from the committed fonts', () => {
    expect(readFileSync(METRICS_PATH, 'utf8')).toBe(serialize(buildFallbackMetrics()));
  }, 30_000);
});
