import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveDatabase, resolvePostgresUrl } from '../../drizzle';
import { createRequestScoped } from './requestScoped';

test('one instance per request scope, never shared between scopes', () => {
  let scope: object | null = null;
  let created = 0;
  const get = createRequestScoped(
    () => scope,
    () => ({ id: (created += 1) })
  );

  const requestA = {};
  const requestB = {};
  scope = requestA;
  const first = get();
  assert.equal(get(), first, 'same request reuses its instance');

  scope = requestB;
  const second = get();
  assert.notEqual(second, first, 'another request gets its own instance');
  assert.equal(get(), second);

  scope = requestA;
  assert.equal(get(), first, 'returning to a request finds its instance again');
  assert.equal(created, 2);
});

test('without a request scope there is a single process-wide instance', () => {
  let created = 0;
  const get = createRequestScoped(
    () => null,
    () => ({ id: (created += 1) })
  );
  assert.equal(get(), get());
  assert.equal(created, 1);
});

test('a process-wide instance is never handed to a request', () => {
  let scope: object | null = null;
  const get = createRequestScoped(
    () => scope,
    () => ({})
  );
  const processWide = get();
  scope = {};
  assert.notEqual(get(), processWide);
});

test('Hyperdrive is preferred over POSTGRES_URL when it is bound', () => {
  const direct = 'postgresql://user:pw@direct.test:5432/db';
  const hyper = 'postgresql://user:pw@hyperdrive.test:5432/db';
  const contextKey = Symbol.for('__cloudflare-context__');
  const globals = globalThis as unknown as Record<symbol, unknown>;
  const previousContext = globals[contextKey];
  const previousUrl = process.env.POSTGRES_URL;
  try {
    process.env.POSTGRES_URL = direct;
    globals[contextKey] = { env: { HYPERDRIVE: { connectionString: hyper } } };
    assert.equal(resolvePostgresUrl(), hyper);
    assert.equal(resolveDatabase()?.source, 'hyperdrive');

    globals[contextKey] = { env: {} };
    assert.equal(resolvePostgresUrl(), direct);
    assert.equal(resolveDatabase()?.source, 'env');

    delete process.env.POSTGRES_URL;
    globals[contextKey] = { env: { POSTGRES_URL: direct } };
    assert.equal(resolvePostgresUrl(), direct);
    assert.equal(resolveDatabase()?.source, 'binding');

    globals[contextKey] = { env: {} };
    assert.equal(resolvePostgresUrl(), null);
  } finally {
    globals[contextKey] = previousContext;
    if (previousUrl === undefined) delete process.env.POSTGRES_URL;
    else process.env.POSTGRES_URL = previousUrl;
  }
});
