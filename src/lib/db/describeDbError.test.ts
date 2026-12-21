import assert from 'node:assert/strict';
import test from 'node:test';
import { describeDbError } from './describeDbError';

test('reports the cause behind a Drizzle wrapper without bound values', () => {
  const cause = Object.assign(new Error('connect ETIMEDOUT 203.0.113.7:5435'), {
    code: 'ETIMEDOUT', syscall: 'connect', errno: -110,
  });
  const wrapper = new Error('Failed query: insert into "t" ("token") values ($1)\nparams: secret-token-value', { cause });
  const chain = describeDbError(wrapper);
  assert.equal(chain.length, 2);
  assert.equal(chain[0]?.message, 'Database operation failed');
  assert.equal(chain[1]?.code, 'ETIMEDOUT');
  assert.equal(chain[1]?.syscall, 'connect');
  assert.ok(!JSON.stringify(chain).includes('secret-token-value'));
});

test('preserves a safe constraint name and SQLSTATE while discarding its detail', () => {
  const pgError = Object.assign(new Error('violates foreign key'), {
    code: '23503', detail: 'Key (account_id)=(private-value) is missing',
    constraint: 'instagram_connections_user_id_fkey',
  });
  const [link] = describeDbError(pgError);
  assert.equal(link?.code, '23503');
  assert.equal(link?.constraint, 'instagram_connections_user_id_fkey');
  assert.ok(!JSON.stringify(link).includes('private-value'));
});

test('includes the inner codes of an AggregateError', () => {
  const aggregate = new AggregateError(
    [Object.assign(new Error('v4 refused'), { code: 'ECONNREFUSED' }), new Error('v6 unreachable')],
    'all attempts failed'
  );
  assert.equal(describeDbError(aggregate).length, 3);
  assert.equal(describeDbError(aggregate)[1]?.code, 'ECONNREFUSED');
});

test('stops on cause cycles and accepts non-errors', () => {
  const a = new Error('a');
  const b = new Error('b', { cause: a });
  (a as { cause?: unknown }).cause = b;
  assert.equal(describeDbError(a).length, 2);
  assert.equal(describeDbError('boom')[0]?.message, 'Database operation failed');
  assert.deepEqual(describeDbError(undefined), []);
});

test('diagnostic metadata never includes user-controlled server text or SQL literals', () => {
  const secret = 'private-token-XYZ';
  const inner = Object.assign(new Error(`Key (access_token)=(${secret}) is invalid`), {
    code: '23503', detail: `Key (access_token)=(${secret})`, hint: secret, constraint: 'instagram_connections_user_id_fkey',
  });
  const outer = new Error(`Failed query: insert into connection values ('${secret}')\nparams: ${secret}`, { cause: inner });
  assert.ok(!JSON.stringify(describeDbError(outer)).includes(secret));
  assert.equal(describeDbError(outer)[1]?.code, '23503');
});
