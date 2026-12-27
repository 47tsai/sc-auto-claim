'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  evaluateVerification,
  collectAllCandidateKeys,
  decideOutcome,
  buildNotifyPayload,
} = require('../verify');

const clicked = [{ key: 'button|claim|daily freebie', label: 'Claim' }];

// Mock page: a fake scrollable page whose claimable candidates depend on
// the scroll position, mirroring how claim.js wires the real page in.
function mockPage({ candidatesAt = () => [], height = 2000, viewport = 800, failOnScan = false } = {}) {
  let y = 0;
  return {
    findCandidates: async () => {
      if (failOnScan) throw new Error('page crashed');
      return candidatesAt(y).map((key) => ({ key }));
    },
    getMetrics: async () => ({ y, viewport, height }),
    scrollDown: async () => {
      y = Math.min(y + 600, height - viewport);
    },
    wait: async () => {},
  };
}

test('領到：驗證掃描中已點按鈕消失 → verified，判定成功', async () => {
  // After claiming + reload, the daily freebie button is gone; only an
  // unrelated offer remains claimable.
  const page = mockPage({ candidatesAt: () => ['button|claim|other offer'] });
  const scan = await collectAllCandidateKeys(page);
  assert.equal(scan.completed, true);

  const verification = evaluateVerification({
    clicked,
    finalKeys: scan.keys,
    scanCompleted: scan.completed,
  });
  assert.equal(verification.status, 'verified');
  assert.equal(verification.verifiedCount, 1);

  const outcome = decideOutcome({
    scanCompleted: true,
    fatalPageError: null,
    failedClicks: 0,
    claimed: 1,
    verification,
  });
  assert.equal(outcome.isSuccess, true);
  assert.match(outcome.resultText, /驗證到帳 1 個/);
});

test('沒領到：刷新後可領取按鈕還在 → unconfirmed，判定失敗且文案不宣稱成功', async () => {
  const page = mockPage({
    candidatesAt: (y) => (y >= 600 ? ['button|claim|daily freebie'] : []),
  });
  const scan = await collectAllCandidateKeys(page);
  assert.equal(scan.completed, true);
  assert.ok(scan.keys.includes('button|claim|daily freebie'));

  const verification = evaluateVerification({
    clicked,
    finalKeys: scan.keys,
    scanCompleted: scan.completed,
  });
  assert.equal(verification.status, 'unconfirmed');
  assert.equal(verification.verifiedCount, 0);

  const outcome = decideOutcome({
    scanCompleted: true,
    fatalPageError: null,
    failedClicks: 0,
    claimed: 1,
    verification,
  });
  assert.equal(outcome.isSuccess, false);
  assert.match(outcome.resultText, /已點擊 1 個，但未確認到帳/);
  assert.doesNotMatch(outcome.resultText, /成功領取/);

  const payload = buildNotifyPayload({ accountName: '帳號 A', outcome });
  assert.equal(payload.embeds[0].color, 0xe67e22);
  assert.match(payload.embeds[0].title, /未確認到帳/);
});

test('驗證讀不到：驗證掃描拋錯 → unreadable，判定失敗', async () => {
  const page = mockPage({ failOnScan: true });
  const scan = await collectAllCandidateKeys(page);
  assert.equal(scan.completed, false);
  assert.match(scan.error, /page crashed/);

  const verification = evaluateVerification({
    clicked,
    finalKeys: scan.keys,
    scanCompleted: scan.completed,
  });
  assert.equal(verification.status, 'unreadable');

  const outcome = decideOutcome({
    scanCompleted: true,
    fatalPageError: null,
    failedClicks: 0,
    claimed: 1,
    verification,
  });
  assert.equal(outcome.isSuccess, false);
  assert.match(outcome.resultText, /驗證頁面讀取失敗，未確認到帳/);
});

test('驗證掃描捲不到底（逾時）→ completed=false，不假裝驗證完成', async () => {
  let clock = 0;
  const page = mockPage({ height: 1_000_000 });
  const scan = await collectAllCandidateKeys({
    ...page,
    deadlineMs: 1000,
    now: () => (clock += 600),
  });
  assert.equal(scan.completed, false);
});

test('點擊後跳離商店頁 → 不能用按鈕消失證明到帳，unconfirmed', () => {
  const verification = evaluateVerification({
    clicked: [{ key: 'a|claim|promo', label: 'Claim', navigatedAway: true }],
    finalKeys: [],
    scanCompleted: true,
  });
  assert.equal(verification.status, 'unconfirmed');
});

test('沒點到任何東西且完整掃描 → 成功但文案明說 0 個，不寫成功領取', () => {
  const verification = evaluateVerification({ clicked: [], finalKeys: [], scanCompleted: true });
  assert.equal(verification.status, 'nothing-to-verify');
  const outcome = decideOutcome({
    scanCompleted: true,
    fatalPageError: null,
    failedClicks: 0,
    claimed: 0,
    verification,
  });
  assert.equal(outcome.isSuccess, true);
  assert.match(outcome.resultText, /沒有可領取的獎勵（0 個）/);
});

test('有點擊失敗時即使驗證通過也不算成功', () => {
  const outcome = decideOutcome({
    scanCompleted: true,
    fatalPageError: null,
    failedClicks: 1,
    claimed: 1,
    verification: { status: 'verified', verifiedCount: 1, unconfirmed: [] },
  });
  assert.equal(outcome.isSuccess, false);
  assert.match(outcome.resultText, /未確認到帳/);
});

test('通知維持 embed 形式，成功為綠色', () => {
  const outcome = decideOutcome({
    scanCompleted: true,
    fatalPageError: null,
    failedClicks: 0,
    claimed: 2,
    verification: { status: 'verified', verifiedCount: 2, unconfirmed: [] },
  });
  const payload = buildNotifyPayload({ accountName: '帳號 B', outcome });
  assert.equal(payload.embeds.length, 1);
  assert.equal(payload.embeds[0].color, 0x2ecc71);
  assert.equal(payload.embeds[0].fields[0].value, '帳號 B');
  assert.match(payload.embeds[0].fields[1].value, /驗證到帳 2 個/);
});
