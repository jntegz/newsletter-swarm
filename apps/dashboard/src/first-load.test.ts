// What the first visit downloads: everything main.tsx reaches through plain imports. Pages, the
// rich text editor, the canvas, the code editor and the mock API are behind import(), so none of
// them may be reachable here.
import { describe, expect, it } from 'vitest';
import domain from '../../../packages/domain/package.json';

const files = import.meta.glob<string>('./**/*.{ts,tsx}', {
  query: '?raw',
  import: 'default',
  eager: true,
});
const domainFiles = import.meta.glob<string>('../../../packages/domain/src/*.ts', {
  query: '?raw',
  import: 'default',
  eager: true,
});

/** What a module imports as it loads. Type-only imports are gone by then. */
function imports(source: string): string[] {
  const from = /^(?:import|export)\s+(?!type\b)[^;]*?\bfrom\s+'([^']+)'/gm;
  const bare = /^import\s+'([^']+)'/gm;
  return [...source.matchAll(from), ...source.matchAll(bare)].map((match) => match[1]!);
}

function resolve(from: string, to: string): string | undefined {
  const parts = from.split('/').slice(0, -1);
  for (const part of to.split('/')) {
    if (part === '..') parts.pop();
    else if (part !== '.') parts.push(part);
  }
  const path = parts.join('/');
  return [`${path}.ts`, `${path}.tsx`, `${path}/index.ts`].find((file) => file in files);
}

function firstLoad() {
  const own = new Set<string>();
  const packages = new Set<string>();
  const queue = ['./main.tsx'];
  for (let file = queue.pop(); file; file = queue.pop()) {
    if (own.has(file)) continue;
    own.add(file);
    for (const to of imports(files[file]!)) {
      if (!to.startsWith('.')) packages.add(to);
      else if (!to.endsWith('.css')) {
        const next = resolve(file, to);
        expect(next, `${file} imports ${to}`).toBeDefined();
        queue.push(next!);
      }
    }
  }
  return { own: [...own], packages: [...packages] };
}

describe('the first download', () => {
  const { own, packages } = firstLoad();

  it('has the shell and the router', () => {
    expect(own).toContain('./AppShell.tsx');
    expect(own).toContain('./router.tsx');
    expect(packages).toContain('@tanstack/react-router');
  });

  it('has no page, no editor and no mock API', () => {
    const allowed = [
      // Shared pieces the shell and the router need, not pages.
      './pages/common.tsx',
    ];
    const pages = own.filter((f) => /^\.\/(pages|growth|design)\/.*\.tsx$|Overview/.test(f));
    expect(pages.filter((file) => !allowed.includes(file))).toEqual([]);
    expect(own.filter((file) => file.startsWith('./dev/'))).toEqual([]);
    const heavy = /^(@tiptap|@xyflow|@codemirror|@swarm\/(mail|site-themes))/;
    expect(packages.filter((name) => heavy.test(name))).toEqual([]);
  });
});

describe('@swarm/domain without side effects', () => {
  // "sideEffects": false lets the build drop the schemas nothing uses. That is only true while no
  // module there does anything as it loads except make its own exports. The one call that matters,
  // zod-openapi adding .openapi() to zod, is in @hono/zod-openapi, which every module that needs it
  // imports itself, and that package makes no such promise, so it is never dropped.
  it('is what its package says', () => {
    expect(domain.sideEffects).toBe(false);
    expect(Object.keys(domainFiles).length).toBeGreaterThan(20);
    for (const [file, source] of Object.entries(domainFiles)) {
      expect(source, file).not.toMatch(/^import\s+'/m);
      expect(source, file).not.toMatch(
        /^(?!(?:import|export|const|let|function|async)\b)[\w.]+\(/m,
      );
      expect(source, file).not.toMatch(/^\s*(?:globalThis|z)\.\w+\s*=/m);
      if (source.includes('.openapi(')) {
        expect(source, file).toMatch(/from '@hono\/zod-openapi'/);
      }
    }
  });
});
