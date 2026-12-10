import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DASHBOARD_VIEWS,
  parseDashboardView,
  withDashboardView,
} from './dashboardView';

test('DASHBOARD_VIEWS has menu order', () => {
  assert.deepEqual([...DASHBOARD_VIEWS], ['instagram', 'telegram', 'live', 'craft']);
});

test('each view parses to itself', () => {
  for (const v of DASHBOARD_VIEWS) assert.equal(parseDashboardView(v), v);
});

test('invalid input falls back to live', () => {
  for (const raw of [null, undefined, '', 'foo', 'TELEGRAM', ' live']) {
    assert.equal(parseDashboardView(raw), 'live');
  }
});

test('withDashboardView overwrites view, keeps params order and hash', () => {
  assert.equal(
    withDashboardView('https://x.test/dashboard?lang=de&view=live#abschnitt', 'telegram'),
    'https://x.test/dashboard?lang=de&view=telegram#abschnitt',
  );
});

test('withDashboardView appends view when missing and preserves others', () => {
  assert.equal(
    withDashboardView('https://x.test/dashboard?b=2&a=1', 'craft'),
    'https://x.test/dashboard?b=2&a=1&view=craft',
  );
});
