const crypto = require('crypto');

const MIN_BET = 10;
const MAX_BET = 10000;
const DEFAULT_BALANCE = 1000;

class GameError extends Error {
  constructor(code, message, statusCode = 400) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

class GameEngine {
  /**
   * @param {Object} [options]
   * @param {number} [options.initialBalance=1000]
   * @param {() => number} [options.rollFn] Optional deterministic RNG returning 1..6 for testing
   */
  constructor(options = {}) {
    this.initialBalance = options.initialBalance ?? DEFAULT_BALANCE;
    this.rollFn = options.rollFn ?? (() => crypto.randomInt(1, 7));
    this.reset(this.initialBalance);
  }

  reset(balance = this.initialBalance) {
    if (!Number.isInteger(balance) || balance < 0) {
      throw new GameError('INVALID_BALANCE', '初始餘額必須為非負整數', 400);
    }
    this.balance = balance;
    this.history = [];
    this.roundSeq = 0;
    // Map<idempotencyKey, { status: 'pending' | 'done', promise?: Promise, result?: Object }>
    this.idempotencyStore = new Map();
    // Serial mutex chain to prevent race conditions on balance mutation
    this._lockChain = Promise.resolve();
    return this.getState();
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

  /**
   * Place a bet with validation, idempotency, and concurrency lock.
   * @param {Object} params
   * @param {'big'|'small'} params.betType
   * @param {number} params.amount
   * @param {string} [params.idempotencyKey]
   * @param {Object} [params.simulation] Optional QA simulation flags
   * @param {number} [params.simulation.delayMs]
   * @param {boolean} [params.simulation.forceServerError]
   */
  async placeBet({ betType, amount, idempotencyKey, simulation = {} }) {
    // 1. Basic input validation before entering lock
    if (betType !== 'big' && betType !== 'small') {
      throw new GameError('INVALID_BET_TYPE', '下注選項僅限「大 (big)」或「小 (small)」', 400);
    }

    if (typeof amount !== 'number' || !Number.isFinite(amount) || !Number.isInteger(amount)) {
      throw new GameError('INVALID_AMOUNT', '下注金額必須為正整數', 400);
    }

    if (amount < MIN_BET || amount > MAX_BET) {
      throw new GameError(
        'AMOUNT_OUT_OF_RANGE',
        `下注金額須介於 ${MIN_BET} 至 ${MAX_BET} 元之間`,
        400
      );
    }

    const key = typeof idempotencyKey === 'string' && idempotencyKey.trim() !== ''
      ? idempotencyKey.trim()
      : null;

    // 2. Fast-path idempotency check (handles duplicate/retry & concurrent identical keys)
    if (key && this.idempotencyStore.has(key)) {
      const entry = this.idempotencyStore.get(key);
      if (entry.status === 'done') {
        return { ...entry.result, idempotentReplay: true };
      }
      // Still in-flight: await the exact same settlement promise
      const result = await entry.promise;
      return { ...result, idempotentReplay: true };
    }

    // 3. Serialize state mutation via mutex lock to prevent race conditions
    const executeSettlement = async () => {
      // Simulate server 500 error BEFORE mutating balance (atomic failure)
      if (simulation.forceServerError) {
        if (simulation.delayMs > 0) {
          await sleep(Math.min(simulation.delayMs, 5000));
        }
        throw new GameError('INTERNAL_ERROR', '模擬伺服器內部錯誤 (500)，未扣款', 500);
      }

      // Check balance inside lock so concurrent requests cannot overdraw
      if (this.balance < MIN_BET) {
        throw new GameError('INSUFFICIENT_BALANCE', '餘額不足，低於最低下注金額', 400);
      }
      if (amount > this.balance) {
        throw new GameError(
          'INSUFFICIENT_BALANCE',
          `餘額不足（目前餘額 ${this.balance} 元，下注 ${amount} 元）`,
          400
        );
      }

      // Optional network/processing delay simulation (e.g., to test mid-flight F5 refresh or abort)
      if (simulation.delayMs > 0) {
        await sleep(Math.min(simulation.delayMs, 5000));
      }

      // Deduct bet
      const balanceBefore = this.balance;
      this.balance -= amount;

      // Roll dice (1..6)
      const dice = this.rollFn();
      if (!Number.isInteger(dice) || dice < 1 || dice > 6) {
        // Rollback if RNG ever fails
        this.balance = balanceBefore;
        throw new GameError('RNG_ERROR', '骰子點數產生異常，已取消扣款', 500);
      }

      const outcome = dice >= 4 ? 'big' : 'small';
      const isWin = betType === outcome;
      const payout = isWin ? amount * 2 : 0;
      const netProfit = payout - amount;

      // Credit payout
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
      if (this.history.length > 200) {
        this.history.length = 200;
      }

      return {
        record,
        balance: this.balance,
        idempotentReplay: false,
      };
    };

    const runLocked = () => {
      const next = this._lockChain.then(executeSettlement, executeSettlement);
      // Keep chain alive even if this settlement rejects
      this._lockChain = next.catch(() => {});
      return next;
    };

    const settlementPromise = runLocked();

    if (key) {
      this.idempotencyStore.set(key, { status: 'pending', promise: settlementPromise });
      settlementPromise.then(
        (result) => {
          this.idempotencyStore.set(key, { status: 'done', result });
        },
        () => {
          // Do not cache failed attempts (e.g. 500 error or insufficient balance)
          // so user can retry or fix issue
          if (this.idempotencyStore.get(key)?.promise === settlementPromise) {
            this.idempotencyStore.delete(key);
          }
        }
      );
    }

    return settlementPromise;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = {
  GameEngine,
  GameError,
  MIN_BET,
  MAX_BET,
  DEFAULT_BALANCE,
};
