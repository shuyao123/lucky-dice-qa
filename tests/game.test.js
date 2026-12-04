const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('../server');

/**
 * Helper to start an isolated HTTP server with controllable dice sequence.
 * @param {number[]} diceSequence Deterministic dice rolls (1..6)
 * @param {number} initialBalance
 */
async function startTestServer(diceSequence = [6], initialBalance = 1000) {
  let idx = 0;
  const rollFn = () => {
    const val = diceSequence[idx % diceSequence.length];
    idx += 1;
    return val;
  };

  const { server, engine } = createServer({ initialBalance, rollFn });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    engine,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function postJson(url, body, headers = {}, signal) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal,
  });
  const json = await res.json();
  return { status: res.status, json };
}

async function getJson(url) {
  const res = await fetch(url);
  const json = await res.json();
  return { status: res.status, json };
}

// ============================================================================
// 1. 正常流程（Happy Path）
// ============================================================================
describe('1. 正常流程（Happy Path）', () => {
  let ctx;
  afterEach(async () => {
    if (ctx) await ctx.close();
  });

  it('押大猜中（擲出 5 點）：正確派彩 2 倍並更新歷史紀錄', async () => {
    ctx = await startTestServer([5], 1000);

    const { status, json } = await postJson(`${ctx.baseUrl}/api/bet`, {
      betType: 'big',
      amount: 200,
      idempotencyKey: 'hp-win-big',
    });

    assert.equal(status, 200);
    assert.equal(json.ok, true);
    assert.equal(json.data.balance, 1200);
    assert.equal(json.data.record.dice, 5);
    assert.equal(json.data.record.isWin, true);
    assert.equal(json.data.record.payout, 400);
    assert.equal(json.data.record.netProfit, 200);

    const state = await getJson(`${ctx.baseUrl}/api/state`);
    assert.equal(state.json.data.balance, 1200);
    assert.equal(state.json.data.totalRounds, 1);
    assert.equal(state.json.data.history.length, 1);
  });

  it('押小猜錯（擲出 4 點）：正確扣除下注金額', async () => {
    ctx = await startTestServer([4], 1000);

    const { status, json } = await postJson(`${ctx.baseUrl}/api/bet`, {
      betType: 'small',
      amount: 150,
      idempotencyKey: 'hp-lose-small',
    });

    assert.equal(status, 200);
    assert.equal(json.data.record.isWin, false);
    assert.equal(json.data.record.payout, 0);
    assert.equal(json.data.balance, 850);
  });

  it('連續多局遊玩：累計餘額與歷史紀錄筆數完全一致', async () => {
    // 局1: 擲出 2 (小) -> 押小 100 勝 (+100 -> 1100)
    // 局2: 擲出 6 (大) -> 押小 300 負 (-300 -> 800)
    // 局3: 擲出 4 (大) -> 押大 250 勝 (+250 -> 1050)
    ctx = await startTestServer([2, 6, 4], 1000);

    await postJson(`${ctx.baseUrl}/api/bet`, { betType: 'small', amount: 100, idempotencyKey: 'r1' });
    await postJson(`${ctx.baseUrl}/api/bet`, { betType: 'small', amount: 300, idempotencyKey: 'r2' });
    await postJson(`${ctx.baseUrl}/api/bet`, { betType: 'big', amount: 250, idempotencyKey: 'r3' });

    const { json } = await getJson(`${ctx.baseUrl}/api/state`);
    assert.equal(json.data.balance, 1050);
    assert.equal(json.data.totalRounds, 3);
    assert.equal(json.data.history[0].round, 3);
    assert.equal(json.data.history[2].round, 1);
  });
});

// ============================================================================
// 2. 餘額不足／金額邊界（Boundary & Validation）
// ============================================================================
describe('2. 餘額不足／金額邊界（Boundary & Validation）', () => {
  let ctx;
  afterEach(async () => {
    if (ctx) await ctx.close();
  });

  it('餘額不足：餘額 0、餘額 9（低於最低限額）、下注大於餘額均應阻擋', async () => {
    ctx = await startTestServer([6], 0);

    // 餘額 0
    let res = await postJson(`${ctx.baseUrl}/api/bet`, { betType: 'big', amount: 10 });
    assert.equal(res.status, 400);
    assert.equal(res.json.error.code, 'INSUFFICIENT_BALANCE');

    // 餘額 9
    await postJson(`${ctx.baseUrl}/api/reset`, { balance: 9 });
    res = await postJson(`${ctx.baseUrl}/api/bet`, { betType: 'big', amount: 10 });
    assert.equal(res.status, 400);
    assert.equal(res.json.error.code, 'INSUFFICIENT_BALANCE');

    // 餘額 500 押 600
    await postJson(`${ctx.baseUrl}/api/reset`, { balance: 500 });
    res = await postJson(`${ctx.baseUrl}/api/bet`, { betType: 'big', amount: 600 });
    assert.equal(res.status, 400);
    assert.equal(res.json.error.code, 'INSUFFICIENT_BALANCE');

    // 確認餘額未受影響
    const state = await getJson(`${ctx.baseUrl}/api/state`);
    assert.equal(state.json.data.balance, 500);
  });

  it('All-in 情境：餘額剛好等於下注金額，猜錯歸零、猜中翻倍', async () => {
    ctx = await startTestServer([1, 6], 100);

    // 餘額 100 押大 100，擲出 1（猜錯 -> 歸零）
    let res = await postJson(`${ctx.baseUrl}/api/bet`, { betType: 'big', amount: 100 });
    assert.equal(res.status, 200);
    assert.equal(res.json.data.balance, 0);

    // 重置餘額 100，押大 100，擲出 6（猜中 -> 200）
    await postJson(`${ctx.baseUrl}/api/reset`, { balance: 100 });
    res = await postJson(`${ctx.baseUrl}/api/bet`, { betType: 'big', amount: 100 });
    assert.equal(res.status, 200);
    assert.equal(res.json.data.balance, 200);
  });

  it('金額邊界值測試：9（拒）、10（過）、10000（過）、10001（拒）', async () => {
    ctx = await startTestServer([6], 50000);

    const lowFail = await postJson(`${ctx.baseUrl}/api/bet`, { betType: 'big', amount: 9 });
    assert.equal(lowFail.status, 400);
    assert.equal(lowFail.json.error.code, 'AMOUNT_OUT_OF_RANGE');

    const lowPass = await postJson(`${ctx.baseUrl}/api/bet`, { betType: 'big', amount: 10 });
    assert.equal(lowPass.status, 200);

    const highPass = await postJson(`${ctx.baseUrl}/api/bet`, { betType: 'big', amount: 10000 });
    assert.equal(highPass.status, 200);

    const highFail = await postJson(`${ctx.baseUrl}/api/bet`, { betType: 'big', amount: 10001 });
    assert.equal(highFail.status, 400);
    assert.equal(highFail.json.error.code, 'AMOUNT_OUT_OF_RANGE');
  });

  it('異常輸入與繞過前端測試：0、負數、小數、字串、無效選項均由後端攔截', async () => {
    ctx = await startTestServer([6], 1000);

    const invalidAmounts = [0, -100, 10.5, '100', null, undefined];
    for (const amount of invalidAmounts) {
      const res = await postJson(`${ctx.baseUrl}/api/bet`, { betType: 'big', amount });
      assert.equal(res.status, 400, `金額 ${JSON.stringify(amount)} 應該被拒絕`);
    }

    const badType = await postJson(`${ctx.baseUrl}/api/bet`, { betType: 'middle', amount: 100 });
    assert.equal(badType.status, 400);
    assert.equal(badType.json.error.code, 'INVALID_BET_TYPE');

    const state = await getJson(`${ctx.baseUrl}/api/state`);
    assert.equal(state.json.data.balance, 1000);
    assert.equal(state.json.data.totalRounds, 0);
  });
});

// ============================================================================
// 3. 連點／重複送出（Concurrency & Idempotency）
// ============================================================================
describe('3. 連點／重複送出（Concurrency & Idempotency）', () => {
  let ctx;
  afterEach(async () => {
    if (ctx) await ctx.close();
  });

  it('相同 Idempotency Key 併發連發 5 次：僅結算 1 局、僅扣款 1 次', async () => {
    // 擲出 1（押大會輸），若重複扣款餘額會少於 900
    ctx = await startTestServer([1], 1000);
    const sharedKey = 'dup-click-key-001';

    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        postJson(
          `${ctx.baseUrl}/api/bet`,
          { betType: 'big', amount: 100, idempotencyKey: sharedKey },
          { 'x-simulate-delay': '80' }
        )
      )
    );

    for (const r of responses) {
      assert.equal(r.status, 200);
      assert.equal(r.json.data.record.round, 1);
      assert.equal(r.json.data.balance, 900);
    }

    const replayCount = responses.filter((r) => r.json.data.idempotentReplay).length;
    assert.equal(replayCount, 4, '應有 1 筆實際執行、4 筆為冪等重放');

    const state = await getJson(`${ctx.baseUrl}/api/state`);
    assert.equal(state.json.data.balance, 900);
    assert.equal(state.json.data.totalRounds, 1);
  });

  it('Race Condition 防護：餘額 100 時以不同 Key 併發送出 5 筆 100 元下注，僅 1 筆成功且餘額不變負數', async () => {
    // 全部擲出 1（押大必輸），確保測試最大透支風險
    ctx = await startTestServer([1], 100);

    const responses = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        postJson(
          `${ctx.baseUrl}/api/bet`,
          { betType: 'big', amount: 100, idempotencyKey: `race-key-${i}` },
          { 'x-simulate-delay': '50' }
        )
      )
    );

    const succeeded = responses.filter((r) => r.status === 200);
    const rejected = responses.filter((r) => r.status === 400);

    assert.equal(succeeded.length, 1, '只能有 1 筆下注成功');
    assert.equal(rejected.length, 4, '其餘 4 筆必須因餘額不足被拒絕');

    const state = await getJson(`${ctx.baseUrl}/api/state`);
    assert.equal(state.json.data.balance, 0, '餘額不可變成負數');
    assert.equal(state.json.data.totalRounds, 1);
  });
});

// ============================================================================
// 4. 網路中斷或重整後狀態一致性（Resilience & Consistency）
// ============================================================================
describe('4. 網路中斷或重整後狀態一致性（Resilience & Consistency）', () => {
  let ctx;
  afterEach(async () => {
    if (ctx) await ctx.close();
  });

  it('請求中途斷網／用戶端中斷（模擬按 F5 重整）：後端完成結算後，重新查詢狀態與歷史紀錄完全一致', async () => {
    // 擲出 6（押大勝，1000 -> 1200）
    ctx = await startTestServer([6], 1000);
    const controller = new AbortController();

    // 模擬請求發出 50ms 後用戶端斷網或重整，但後端處理需要 150ms
    const betPromise = postJson(
      `${ctx.baseUrl}/api/bet`,
      { betType: 'big', amount: 200, idempotencyKey: 'mid-flight-abort-001' },
      { 'x-simulate-delay': '150' },
      controller.signal
    );

    setTimeout(() => controller.abort(), 50);

    await assert.rejects(betPromise, { name: 'AbortError' });

    // 等待後端完成該筆交易（模擬使用者重整頁面後重新載入狀態）
    await new Promise((r) => setTimeout(r, 200));

    const state = await getJson(`${ctx.baseUrl}/api/state`);
    assert.equal(state.json.data.balance, 1200, '重整後餘額應與後端結算一致');
    assert.equal(state.json.data.totalRounds, 1, '歷史紀錄應完整保留該局結果');
    assert.equal(state.json.data.history[0].idempotencyKey, 'mid-flight-abort-001');

    // 若用戶端因逾時拿同一把 Idempotency Key 重試，也不會重複扣款或開獎
    const retry = await postJson(`${ctx.baseUrl}/api/bet`, {
      betType: 'big',
      amount: 200,
      idempotencyKey: 'mid-flight-abort-001',
    });
    assert.equal(retry.status, 200);
    assert.equal(retry.json.data.idempotentReplay, true);
    assert.equal(retry.json.data.balance, 1200);
  });

  it('後端發生 500 異常錯誤：未扣款、未寫入髒資料，重試後可正常遊玩', async () => {
    ctx = await startTestServer([5], 1000);

    const errRes = await postJson(
      `${ctx.baseUrl}/api/bet`,
      { betType: 'big', amount: 300, idempotencyKey: 'err-500-key' },
      { 'x-simulate-error': '500' }
    );
    assert.equal(errRes.status, 500);
    assert.equal(errRes.json.ok, false);

    // 驗證餘額與紀錄未被汙染
    let state = await getJson(`${ctx.baseUrl}/api/state`);
    assert.equal(state.json.data.balance, 1000);
    assert.equal(state.json.data.totalRounds, 0);

    // 使用同一把 key 再次正常送出（因為 500 失敗不應鎖死該 key），應可成功結算
    const retryRes = await postJson(`${ctx.baseUrl}/api/bet`, {
      betType: 'big',
      amount: 300,
      idempotencyKey: 'err-500-key',
    });
    assert.equal(retryRes.status, 200);
    assert.equal(retryRes.json.data.balance, 1300);
  });
});
