import test from 'node:test';
import assert from 'node:assert/strict';
import { disposableTargetError } from './disposableDb';

const own = 'rudolpho_test_task_webhook_20261212200000_0a1b2c3d';

test('disposableTargetError refuses everything but the named disposable database', () => {
  const refused: Array<[string, string | undefined, string | undefined]> = [
    ['live database', 'postgresql://u:p@db.example:5435/postgres?sslmode=require', own],
    ['live database, percent-encoded', 'postgres://u:p@localhost/%70ostgres', own],
    ['no URL', undefined, own],
    ['empty URL', '', own],
    ['URL without a database', 'postgres://u:p@localhost', own],
    ["another session's test database", 'postgres://u:p@localhost/rudolpho_test_other', own],
    ['no expected name', `postgres://u:p@localhost/${own}`, undefined],
    ['expected name is postgres', 'postgres://u:p@localhost/postgres', 'postgres'],
  ];
  for (const [label, url, expected] of refused) {
    assert.equal(typeof disposableTargetError(url, expected), 'string', label);
  }
  assert.equal(disposableTargetError(`postgresql://u:p@db.example:5435/${own}?sslmode=require`, own), null);
});
