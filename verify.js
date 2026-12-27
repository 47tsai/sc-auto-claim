'use strict';

/**
 * Post-claim verification logic, kept free of Playwright so it can be
 * unit-tested with mocked page responses.
 *
 * Verification signal: after claiming, the store page is reloaded and
 * scanned top-to-bottom again (without clicking anything). A reward that
 * was really claimed should no longer show a claimable button, so the
 * exact candidate key that was clicked must be absent from that final
 * scan. If it is still there, the claim did not land (or needs another
 * step such as a confirmation dialog) and must not be reported as success.
 * If the verification scan itself cannot be completed, the result is
 * "unreadable" — also not success. Click counts alone never prove a claim.
 */

function evaluateVerification({ clicked, finalKeys, scanCompleted }) {
  const items = Array.isArray(clicked) ? clicked : [];
  if (items.length === 0) {
    return { status: 'nothing-to-verify', verifiedCount: 0, unconfirmed: [] };
  }
  if (!scanCompleted) {
    return {
      status: 'unreadable',
      verifiedCount: 0,
      unconfirmed: items.map((item) => item.label || item.key),
    };
  }
  const remaining = new Set(finalKeys || []);
  const unconfirmed = [];
  let verifiedCount = 0;
  for (const item of items) {
    // A click that navigated away from the store page cannot be confirmed
    // by the button disappearing, because we are no longer looking at the
    // same page.
    if (item.navigatedAway || remaining.has(item.key)) {
      unconfirmed.push(item.label || item.key);
    } else {
      verifiedCount++;
    }
  }
  return {
    status: unconfirmed.length === 0 ? 'verified' : 'unconfirmed',
    verifiedCount,
    unconfirmed,
  };
}

/**
 * Collect every claimable candidate key on the page by scrolling from top
 * to bottom without clicking. Dependencies are injected so tests can mock
 * the page. Returns completed=false (never throws) when the page cannot
 * be read to the bottom within the step/time budget.
 */
async function collectAllCandidateKeys({
  findCandidates,
  getMetrics,
  scrollDown,
  wait,
  maxSteps = 80,
  deadlineMs = 90_000,
  now = Date.now,
}) {
  const keys = new Set();
  const startedAt = now();
  let stableBottomRounds = 0;
  let previousHeight = 0;
  let scrollSteps = 0;

  try {
    while (true) {
      if (now() - startedAt >= deadlineMs) {
        return { keys: [...keys], completed: false, error: 'verification scan timed out' };
      }
      const candidates = await findCandidates(`verify-scan${scrollSteps}`);
      for (const candidate of candidates) keys.add(candidate.key);

      const metrics = await getMetrics();
      const atBottom = metrics.y + metrics.viewport >= metrics.height - 8;
      stableBottomRounds =
        atBottom && metrics.height === previousHeight ? stableBottomRounds + 1 : 0;
      previousHeight = metrics.height;

      if (atBottom) {
        if (stableBottomRounds >= 3) break;
        await wait(700);
      } else {
        if (scrollSteps >= maxSteps) {
          return { keys: [...keys], completed: false, error: 'verification scan hit scroll limit' };
        }
        await scrollDown();
        scrollSteps++;
        await wait(600);
      }
    }
    return { keys: [...keys], completed: true, error: null };
  } catch (err) {
    return {
      keys: [...keys],
      completed: false,
      error: String((err && err.message) || err),
    };
  }
}

/**
 * Single place that decides success and the honest result wording.
 * Success requires a complete scan, no failed clicks, no fatal page
 * error, and — when anything was clicked — a verified disappearance of
 * every clicked claim button.
 */
function decideOutcome({ scanCompleted, fatalPageError, failedClicks, claimed, verification }) {
  const status = verification ? verification.status : 'unreadable';

  if (fatalPageError || !scanCompleted || failedClicks > 0) {
    const reasons = [];
    if (fatalPageError) reasons.push('頁面發生錯誤');
    if (!scanCompleted) reasons.push('頁面未能完整掃描');
    if (failedClicks > 0) reasons.push(`有 ${failedClicks} 個按鈕點擊失敗`);
    return {
      isSuccess: false,
      kind: 'failure',
      resultText:
        claimed > 0
          ? `已點擊 ${claimed} 個，但未確認到帳（${reasons.join('、')}）`
          : `沒有成功點擊可領取獎勵（${reasons.join('、')}）`,
    };
  }

  if (claimed === 0) {
    return {
      isSuccess: true,
      kind: 'nothing-to-claim',
      resultText: '完整掃描完成，沒有可領取的獎勵（0 個）',
    };
  }

  if (status === 'verified') {
    return {
      isSuccess: true,
      kind: 'verified',
      resultText: `已領取並驗證到帳 ${claimed} 個（領取後刷新頁面，可領取按鈕已消失）`,
    };
  }

  if (status === 'unconfirmed') {
    const count = verification.unconfirmed ? verification.unconfirmed.length : claimed;
    return {
      isSuccess: false,
      kind: 'unconfirmed',
      resultText: `已點擊 ${claimed} 個，但未確認到帳：刷新後仍有 ${count} 個可領取按鈕存在`,
    };
  }

  return {
    isSuccess: false,
    kind: 'unreadable',
    resultText: `已點擊 ${claimed} 個，但驗證頁面讀取失敗，未確認到帳`,
  };
}

function buildNotifyPayload({ accountName, outcome }) {
  const titleByKind = {
    verified: '🎮 荒野亂鬥自動領取成功',
    'nothing-to-claim': '🎮 荒野亂鬥自動領取完成',
    unconfirmed: '🎮 荒野亂鬥自動領取未確認到帳',
    unreadable: '🎮 荒野亂鬥自動領取未確認到帳',
    failure: '🎮 荒野亂鬥自動領取失敗',
  };
  const colorByKind = {
    verified: 0x2ecc71,
    'nothing-to-claim': 0x2ecc71,
    unconfirmed: 0xe67e22,
    unreadable: 0xe67e22,
    failure: 0xe74c3c,
  };
  return {
    embeds: [
      {
        title: titleByKind[outcome.kind] || titleByKind.failure,
        color: colorByKind[outcome.kind] ?? colorByKind.failure,
        fields: [
          { name: '👤 帳號', value: accountName, inline: false },
          { name: '🎁 結果', value: outcome.resultText, inline: false },
        ],
        footer: { text: 'GitHub Actions Auto Claim' },
        timestamp: new Date().toISOString(),
      },
    ],
  };
}

module.exports = {
  evaluateVerification,
  collectAllCandidateKeys,
  decideOutcome,
  buildNotifyPayload,
};
