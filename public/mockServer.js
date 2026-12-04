/**
 * Browser-side mock backend for GitHub Pages static hosting.
 * Mirrors src/gameEngine.js rules: validation, idempotency key store,
 * concurrency mutex lock, localStorage persistence (for F5 refresh tests),
 * and x-simulate-delay / x-simulate-error headers.
 */
(function () {
  const MIN_BET = 10;
  const MAX_BET = 10000;
  const DEFAULT_BALANCE = 1000;
  const STORAGE_KEY = 'lucky_dice_qa_state_v1';

  class MockGameError extends Error {
    constructor(code, message, statusCode = 400) {
      super(message);
      this.code = code;
      this.statusCode = statusCode;
    }
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function loadPersisted() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (typeof parsed.balance === 'number' && Array.isArray(parsed.history)) {
        return parsed;
      }
    } catch {
      // Ignore storage errors
    }
    return null;
  }

  function savePersisted(state) {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          balance: state.balance,
          roundSeq: state.roundSeq,
          history: state.history.slice(0, 50),
        })
      );
    } catch {
      // Ignore storage errors
    }
  }

  class MockBackend {
    constructor() {
      const saved = loadPersisted();
      this.balance = saved ? saved.balance : DEFAULT_BALANCE;
      this.roundSeq = saved ? saved.roundSeq : 0;
      this.history = saved ? saved.history : [];
      this.idempotencyStore = new Map();
      this._lockChain = Promise.resolve();
    }

    getState() {
      return {
        balance: this.balance,
        minBet: MIN_BET,
        maxBet: MAX_BET,
        totalRounds: this.roundSeq,
        history: this.history.slice(0, 50),
      };
    }

    reset(balance = DEFAULT_BALANCE) {
      if (!Number.isInteger(balance) || balance < 0) {
        throw new MockGameError('INVALID_BALANCE', '初始餘額必須為非負整數', 400);
      }
      this.balance = balance;
      this.roundSeq = 0;
      this.history = [];
      this.idempotencyStore.clear();
      this._lockChain = Promise.resolve();
      savePersisted(this);
      return this.getState();
    }

    async placeBet({ betType, amount, idempotencyKey, simulation = {} }) {
      if (betType !== 'big' && betType !== 'small') {
        throw new MockGameError('INVALID_BET_TYPE', '下注選項僅限「大 (big)」或「小 (small)」', 400);
      }
      if (typeof amount !== 'number' || !Number.isFinite(amount) || !Number.isInteger(amount)) {
        throw new MockGameError('INVALID_AMOUNT', '下注金額必須為正整數', 400);
      }
      if (amount < MIN_BET || amount > MAX_BET) {
        throw new MockGameError(
          'AMOUNT_OUT_OF_RANGE',
          `下注金額須介於 ${MIN_BET} 至 ${MAX_BET} 元之間`,
          400
        );
      }

      const key =
        typeof idempotencyKey === 'string' && idempotencyKey.trim() !== ''
          ? idempotencyKey.trim()
          : null;

      if (key && this.idempotencyStore.has(key)) {
        const entry = this.idempotencyStore.get(key);
        if (entry.status === 'done') {
          return { ...entry.result, idempotentReplay: true };
        }
        const result = await entry.promise;
        return { ...result, idempotentReplay: true };
      }

      const executeSettlement = async () => {
        if (simulation.forceServerError) {
          if (simulation.delayMs > 0) await sleep(Math.min(simulation.delayMs, 5000));
          throw new MockGameError('INTERNAL_ERROR', '模擬伺服器內部錯誤 (500)，未扣款', 500);
        }

        if (this.balance < MIN_BET) {
          throw new MockGameError('INSUFFICIENT_BALANCE', '餘額不足，低於最低下注金額', 400);
        }
        if (amount > this.balance) {
          throw new MockGameError(
            'INSUFFICIENT_BALANCE',
            `餘額不足（目前餘額 ${this.balance} 元，下注 ${amount} 元）`,
            400
          );
        }

        if (simulation.delayMs > 0) {
          await sleep(Math.min(simulation.delayMs, 5000));
        }

        const balanceBefore = this.balance;
        this.balance -= amount;

        const dice = Math.floor(Math.random() * 6) + 1;
        const outcome = dice >= 4 ? 'big' : 'small';
        const isWin = betType === outcome;
        const payout = isWin ? amount * 2 : 0;
        const netProfit = payout - amount;

        this.balance += payout;
        this.roundSeq += 1;

        const record = {
          round: this.roundSeq,
          idempotencyKey: key,
          timestamp: new Date().toISOString(),
          betType,
          amount,
          dice,
          outcome,
          isWin,
          payout,
          netProfit,
          balanceBefore,
          balanceAfter: this.balance,
        };

        this.history.unshift(record);
        if (this.history.length > 200) this.history.length = 200;
        savePersisted(this);

        return {
          record,
          balance: this.balance,
          idempotentReplay: false,
        };
      };

      const next = this._lockChain.then(executeSettlement, executeSettlement);
      this._lockChain = next.catch(() => {});

      if (key) {
        this.idempotencyStore.set(key, { status: 'pending', promise: next });
        next.then(
          (result) => this.idempotencyStore.set(key, { status: 'done', result }),
          () => {
            if (this.idempotencyStore.get(key)?.promise === next) {
              this.idempotencyStore.delete(key);
            }
          }
        );
      }

      return next;
    }

    async handleRequest(url, options = {}) {
      const method = (options.method || 'GET').toUpperCase();
      const headers = options.headers || {};
      const body = options.body ? JSON.parse(options.body) : {};

      const makeResponse = (status, payload) => ({
        ok: status >= 200 && status < 300,
        status,
        json: async () => payload,
      });

      try {
        if (method === 'GET' && url === '/api/state') {
          return makeResponse(200, { ok: true, data: this.getState() });
        }

        if (method === 'POST' && url === '/api/bet') {
          const delayMs = Number(headers['x-simulate-delay'] || 0);
          const forceServerError = headers['x-simulate-error'] === '500';
          const result = await this.placeBet({
            betType: body.betType,
            amount: body.amount,
            idempotencyKey: body.idempotencyKey,
            simulation: {
              delayMs: Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 0,
              forceServerError,
            },
          });
          return makeResponse(200, { ok: true, data: result });
        }

        if (method === 'POST' && url === '/api/reset') {
          const bal = body.balance !== undefined ? body.balance : DEFAULT_BALANCE;
          return makeResponse(200, { ok: true, data: this.reset(bal) });
        }

        return makeResponse(404, {
          ok: false,
          error: { code: 'NOT_FOUND', message: 'API 路徑不存在' },
        });
      } catch (err) {
        if (err instanceof MockGameError) {
          return makeResponse(err.statusCode, {
            ok: false,
            error: { code: err.code, message: err.message },
          });
        }
        return makeResponse(500, {
          ok: false,
          error: { code: 'UNEXPECTED_ERROR', message: err.message || '未預期錯誤' },
        });
      }
    }
  }

  window.MockLuckyDiceServer = new MockBackend();
})();
