import { readFile } from 'node:fs/promises';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createUnitApp } from './helpers/unit-app.js';

/**
 * Contract drift: the running Express app and docs/contracts/openapi.yaml must agree on
 * which operations exist and which need a login. Response bodies are not compared.
 */
interface RouterLayer {
  regexp: RegExp;
  route?: { path: string; methods: Record<string, boolean> };
  handle: { stack?: RouterLayer[] };
}

const app = createUnitApp({ authUser: { findUnique: vi.fn().mockResolvedValue(null) } });
const spec = await readFile(
  new URL('../../../docs/contracts/openapi.yaml', import.meta.url),
  'utf8',
);

function implementedOperations(layers: RouterLayer[], prefix = ''): string[] {
  return layers.flatMap((layer) => {
    if (layer.route) {
      const path = `${prefix}${layer.route.path === '/' && prefix ? '' : layer.route.path}`;
      return Object.keys(layer.route.methods).map(
        (method) => `${method.toUpperCase()} ${path.replace(/:(\w+)/g, '{$1}')}`,
      );
    }
    if (!layer.handle.stack) return [];
    // Express 4 keeps a mount path only as a regular expression: /^\/api\/v1\/auth\/?(?=\/|$)/i
    const mount = layer.regexp.source
      .replace('^\\/?(?=\\/|$)', '')
      .replace(/^\^/, '')
      .replace('\\/?(?=\\/|$)', '')
      .replaceAll('\\/', '/');
    return implementedOperations(layer.handle.stack, prefix + mount);
  });
}

/** Reads operations by indentation, which avoids adding a YAML parser dependency. */
function documentedOperations(): Map<string, { isPublic: boolean }> {
  const operations = new Map<string, { isPublic: boolean }>();
  let inPaths = false;
  let path = '';
  let current = { isPublic: false };
  for (const line of spec.split('\n')) {
    if (/^\S/.test(line)) inPaths = line === 'paths:';
    if (!inPaths) continue;
    const pathMatch = /^ {2}(\/\S*):$/.exec(line);
    const methodMatch = /^ {4}(get|post|patch|put|delete):$/.exec(line);
    if (pathMatch?.[1]) path = pathMatch[1];
    if (methodMatch?.[1]) {
      current = { isPublic: false };
      operations.set(`${methodMatch[1].toUpperCase()} ${path}`, current);
    }
    if (line === '      security: []') current.isPublic = true;
  }
  return operations;
}

const documented = documentedOperations();

describe('OpenAPI contract drift', () => {
  it('documents exactly the operations the API implements', () => {
    const { stack } = (app as unknown as { _router: { stack: RouterLayer[] } })._router;
    const implemented = implementedOperations(stack).sort();
    expect(implemented.length).toBeGreaterThan(20);
    expect([...documented.keys()].sort()).toEqual(implemented);
  });

  it.each([...documented])(
    '%s matches its documented login requirement',
    async (name, operation) => {
      const [method = '', template = ''] = name.split(' ');
      const path = template.replace(/\{\w+\}/g, '00000000-0000-4000-8000-000000000000');
      const response =
        await request(app)[method.toLowerCase() as 'get' | 'post' | 'patch' | 'put' | 'delete'](
          path,
        );
      const body = response.body as { error?: { code?: string } };
      if (operation.isPublic) {
        expect(body.error?.code).not.toBe('UNAUTHORIZED');
      } else {
        expect(response.status).toBe(401);
        expect(body.error?.code).toBe('UNAUTHORIZED');
      }
    },
  );

  it('keeps public exactly the operations that must be reachable without a login', () => {
    const open = [...documented].filter(([, { isPublic }]) => isPublic).map(([name]) => name);
    expect(open.sort()).toEqual([
      'GET /health',
      'GET /ready',
      'POST /api/v1/auth/login',
      'POST /api/v1/auth/logout',
      'POST /api/v1/auth/refresh',
      'POST /api/v1/auth/register',
      'POST /api/v1/webhooks/{provider}',
    ]);
  });
});
