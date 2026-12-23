import test from 'node:test';
import assert from 'node:assert/strict';
import type { CreditNoticeStage } from '@/lib/email/creditNoticeEmail';
import { creditNoticeStage } from './creditNotice';
import type { BillingPlan } from './plans';

const cases: Array<[BillingPlan, number, number, number, CreditNoticeStage | null]> = [
  // plan, total, used, refused, expected
  ['free', 300, 0, 0, null],
  ['free', 300, 269, 0, null], // 31 left
  ['free', 300, 269, 32, 'empty'], // 31 left, the reply costs 32
  ['free', 300, 269, 31, null], // affordable again after a refund
  ['free', 300, 0, 32, null], // old refusal, credits renewed since
  ['free', 300, 270, 0, 'low'], // 30 left = 10 %
  ['free', 300, 290, 0, 'low'], // 10 left = still enough
  ['free', 300, 290, 12, 'empty'], // enough to start, not to pay
  ['free', 300, 291, 0, 'empty'], // 9 left
  ['free', 300, 305, 0, 'empty'],
  ['pro', 5000, 4500, 0, 'low'],
  ['pro', 5000, 4971, 0, 'empty'], // 29 left
  ['max', 120000, 108000, 0, 'low'],
];

for (const [plan, creditsTotal, creditsUsed, refusedCredits, expected] of cases) {
  test(`${plan}: ${creditsUsed} of ${creditsTotal} used, ${refusedCredits} refused → ${expected}`, () => {
    assert.equal(creditNoticeStage({ plan, creditsTotal, creditsUsed, refusedCredits }), expected);
  });
}
