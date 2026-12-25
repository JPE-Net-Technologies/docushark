/**
 * The page's own rule against script in markup, in index.html, which every
 * place the app is served from shares, and in the desktop app's policy. And
 * which version of the page a published link opens.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const page = readFileSync(resolve(process.cwd(), 'index.html'), 'utf-8');
const desktop = JSON.parse(readFileSync(resolve(process.cwd(), 'src-tauri/tauri.conf.json'), 'utf-8')) as {
  app: { security: { csp: string } };
};

/** The directives of a policy, by name. */
const directives = (policy: string) =>
  Object.fromEntries(policy.split(';').map((part) => part.trim().split(/\s+/)).map(([name, ...values]) => [name, values]));

describe('no handler that comes in markup runs', () => {
  it('in the page, from before its first script', () => {
    const policy = /<meta http-equiv="Content-Security-Policy" content="([^"]+)" \/>/.exec(page)!;
    expect(directives(policy[1]!)['script-src-attr']).toEqual(["'none'"]);
    expect(policy.index).toBeLessThan(page.indexOf('<script'));
  });

  it('in the desktop app', () => {
    expect(directives(desktop.app.security.csp)['script-src-attr']).toEqual(["'none'"]);
  });

  it('and the page has none of its own', () => {
    expect(page.replace(/<!--[\s\S]*?-->|<script[\s\S]*?<\/script>/g, '')).not.toMatch(/\son\w+\s*=/i);
  });
});

it('a published link never opens the page this browser stored', () => {
  // The service worker answers a page load from its store, except for these.
  const config = readFileSync(resolve(process.cwd(), 'vite.config.ts'), 'utf-8');
  const list = /navigateFallbackDenylist: \[([\s\S]*?)\n {8}\]/.exec(config)![1]!;
  const fromNetwork = [...list.matchAll(/^\s*\/(.+)\/,$/gm)].map(([, source]) => new RegExp(source!));
  const isStored = (path: string) => !fromNetwork.some((pattern) => pattern.test(path));
  expect(isStored('/d/abc123')).toBe(false);
  expect(isStored('/api/share/abc123')).toBe(false);
  expect(isStored('/')).toBe(true);
  expect(isStored('/documents')).toBe(true);
});
