const state = {
  balance: 0,
  minBet: 10,
  maxBet: 10000,
  betType: 'small',
  isSubmitting: false,
  pendingIdempotencyKey: null,
  useMockBackend: false,
};

const el = {
  modeBadge: document.getElementById('modeBadge'),
  balanceDisplay: document.getElementById('balanceDisplay'),
  syncBtn: document.getElementById('syncBtn'),
  diceFace: document.getElementById('diceFace'),
  resultBanner: document.getElementById('resultBanner'),
  btnSmall: document.getElementById('btnSmall'),
  btnBig: document.getElementById('btnBig'),
  betAmount: document.getElementById('betAmount'),
  validationMsg: document.getElementById('validationMsg'),
  rollBtn: document.getElementById('rollBtn'),
  resetBtn: document.getElementById('resetBtn'),
  roundCount: document.getElementById('roundCount'),
  historyBody: document.getElementById('historyBody'),
  simDelay: document.getElementById('simDelay'),
  sim500: document.getElementById('sim500'),
  simOffline: document.getElementById('simOffline'),
  qaBypassBtn: document.getElementById('qaBypassBtn'),
  qaSameKeyBtn: document.getElementById('qaSameKeyBtn'),
  qaRaceBtn: document.getElementById('qaRaceBtn'),
  qaLog: document.getElementById('qaLog'),
  clearLogBtn: document.getElementById('clearLogBtn'),
};

function generateKey() {
  if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
  return `bet-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function appendLog(title, detail) {
  const time = new Date().toLocaleTimeString('zh-TW', { hour12: false });
  const text = `[${time}] ${title}\n${typeof detail === 'string' ? detail : JSON.stringify(detail, null, 2)}\n---\n`;
  el.qaLog.textContent = text + el.qaLog.textContent;
}

function setBanner(text, type = 'neutral') {
  el.resultBanner.textContent = text;
  el.resultBanner.className = `result-banner ${type}`;
}

function renderState(data) {
  state.balance = data.balance;
  state.minBet = data.minBet;
  state.maxBet = data.maxBet;

  el.balanceDisplay.textContent = `${data.balance.toLocaleString()} 元`;
  el.roundCount.textContent = `共 ${data.totalRounds} 局`;

  if (!data.history || data.history.length === 0) {
    el.historyBody.innerHTML = '<tr><td colspan="6" class="empty-row">尚無遊戲紀錄</td></tr>';
    return;
  }

  el.historyBody.innerHTML = data.history
    .map((r) => {
      const betLabel = r.betType === 'big' ? '大' : '小';
      const outcomeLabel = r.outcome === 'big' ? '大' : '小';
      const profitText = r.isWin ? `+${r.amount.toLocaleString()}` : `-${r.amount.toLocaleString()}`;
      const cls = r.isWin ? 'text-win' : 'text-lose';
      return `
        <tr>
          <td>#${r.round}</td>
          <td>押${betLabel}</td>
          <td>${r.amount.toLocaleString()}</td>
          <td>${r.dice} (${outcomeLabel})</td>
          <td class="${cls}">${r.isWin ? '勝' : '負'} (${profitText})</td>
          <td>${r.balanceAfter.toLocaleString()}</td>
        </tr>
      `;
    })
    .join('');
}

async function apiRequest(url, options = {}) {
  if (state.useMockBackend && window.MockLuckyDiceServer) {
    return window.MockLuckyDiceServer.handleRequest(url, options);
  }
  return fetch(url, options);
}

async function detectBackendMode() {
  if (window.location.protocol === 'file:') {
    enableMockMode();
    return;
  }
  try {
    const res = await fetch('/api/state', { cache: 'no-store' });
    const contentType = res.headers.get('content-type') || '';
    if (!res.ok || !contentType.includes('application/json')) {
      enableMockMode();
      return;
    }
    const json = await res.json();
    if (json && json.ok) {
      renderState(json.data);
      return;
    }
    enableMockMode();
  } catch {
    enableMockMode();
  }
}

function enableMockMode() {
  state.useMockBackend = true;
  if (el.modeBadge) {
    el.modeBadge.textContent = '靜態展示模式 (Mock Backend)';
    el.modeBadge.style.display = 'inline-block';
  }
  appendLog('模式切換', '偵測到純靜態環境（如 GitHub Pages），已自動啟用瀏覽器端同邏輯模擬後端（支援冪等、併發鎖與 localStorage 持久化）。');
  fetchState(true);
}

async function fetchState(silent = false) {
  try {
    const res = await apiRequest('/api/state', { cache: 'no-store' });
    const json = await res.json();
    if (json.ok) {
      renderState(json.data);
      if (!silent) {
        appendLog('GET /api/state', { balance: json.data.balance, totalRounds: json.data.totalRounds });
      }
    }
  } catch (err) {
    setBanner('無法連線至伺服器，請確認後端已啟動', 'error');
    appendLog('GET /api/state 失敗', err.message);
  }
}

function validateFrontEnd(rawValue) {
  if (rawValue === '' || rawValue === null) {
    return '請輸入下注金額';
  }
  const num = Number(rawValue);
  if (!Number.isInteger(num)) {
    return '下注金額必須為正整數';
  }
  if (num < state.minBet || num > state.maxBet) {
    return `下注金額須介於 ${state.minBet.toLocaleString()} ～ ${state.maxBet.toLocaleString()} 元`;
  }
  if (state.balance < state.minBet) {
    return '餘額不足，低於最低下注金額';
  }
  if (num > state.balance) {
    return `餘額不足（目前餘額 ${state.balance.toLocaleString()} 元）`;
  }
  return '';
}

function buildSimHeaders() {
  const headers = { 'Content-Type': 'application/json' };
  if (el.simDelay.checked) headers['x-simulate-delay'] = '2000';
  if (el.sim500.checked) headers['x-simulate-error'] = '500';
  return headers;
}

async function handleRoll() {
  if (state.isSubmitting) return;

  const errorMsg = validateFrontEnd(el.betAmount.value.trim());
  el.validationMsg.textContent = errorMsg;
  if (errorMsg) {
    setBanner(errorMsg, 'error');
    return;
  }

  if (el.simOffline.checked || !navigator.onLine) {
    setBanner('網路已斷線，未送出下注且未扣除餘額', 'error');
    appendLog('離線攔截', '目前為離線模式，本地餘額保持不變');
    return;
  }

  const amount = Number(el.betAmount.value.trim());
  // Reuse key if retrying after a network timeout; otherwise create a fresh key
  const idempotencyKey = state.pendingIdempotencyKey || generateKey();
  state.pendingIdempotencyKey = idempotencyKey;

  state.isSubmitting = true;
  el.rollBtn.disabled = true;
  el.rollBtn.textContent = '擲骰中...';
  el.diceFace.classList.add('rolling');
  setBanner('下注請求處理中...', 'neutral');

  try {
    const res = await apiRequest('/api/bet', {
      method: 'POST',
      headers: buildSimHeaders(),
      body: JSON.stringify({
        betType: state.betType,
        amount,
        idempotencyKey,
      }),
    });

    const json = await res.json();
    appendLog(`POST /api/bet (${res.status})`, json);

    if (!res.ok || !json.ok) {
      // Clear key on deterministic 4xx/5xx server rejection
      state.pendingIdempotencyKey = null;
      setBanner(json.error?.message || '下注失敗', 'error');
      await fetchState(true);
      return;
    }

    // Success: clear key so next click starts a new round
    state.pendingIdempotencyKey = null;
    const { record, idempotentReplay } = json.data;
    el.diceFace.textContent = String(record.dice);

    const replayTag = idempotentReplay ? ' [冪等重放結果]' : '';
    if (record.isWin) {
      setBanner(
        `🎉 擲出 ${record.dice} 點！猜中獲得 ${record.payout.toLocaleString()} 元（淨賺 +${record.amount.toLocaleString()}）${replayTag}`,
        'win'
      );
    } else {
      setBanner(
        `💨 擲出 ${record.dice} 點！差一點，本局損失 ${record.amount.toLocaleString()} 元${replayTag}`,
        'lose'
      );
    }

    await fetchState(true);
  } catch (err) {
    setBanner('網路連線中斷或逾時，請按「同步狀態」確認後端結果，或重試（使用相同冪等鍵）', 'error');
    appendLog('POST /api/bet 網路異常', err.message);
  } finally {
    state.isSubmitting = false;
    el.rollBtn.disabled = false;
    el.rollBtn.textContent = '開始擲骰';
    el.diceFace.classList.remove('rolling');
  }
}

async function resetBalance(amount = 1000) {
  const res = await apiRequest('/api/reset', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ balance: amount }),
  });
  const json = await res.json();
  if (json.ok) {
    state.pendingIdempotencyKey = null;
    el.diceFace.textContent = '?';
    el.validationMsg.textContent = '';
    renderState(json.data);
    setBanner(`已重置餘額為 ${amount.toLocaleString()} 元`, 'neutral');
    appendLog('POST /api/reset', { balance: amount });
  }
}

// Event Listeners
el.btnSmall.addEventListener('click', () => {
  state.betType = 'small';
  el.btnSmall.classList.add('active');
  el.btnBig.classList.remove('active');
});

el.btnBig.addEventListener('click', () => {
  state.betType = 'big';
  el.btnBig.classList.add('active');
  el.btnSmall.classList.remove('active');
});

document.querySelectorAll('.chip').forEach((btn) => {
  btn.addEventListener('click', () => {
    const action = btn.dataset.action;
    if (action === 'set') {
      el.betAmount.value = btn.dataset.val;
    } else if (action === 'add') {
      const curr = Number(el.betAmount.value) || 0;
      el.betAmount.value = Math.min(state.maxBet, curr + Number(btn.dataset.val));
    } else if (action === 'allin') {
      el.betAmount.value = Math.min(state.maxBet, state.balance);
    }
    el.validationMsg.textContent = validateFrontEnd(el.betAmount.value.trim());
  });
});

el.betAmount.addEventListener('input', () => {
  el.validationMsg.textContent = validateFrontEnd(el.betAmount.value.trim());
});

el.rollBtn.addEventListener('click', handleRoll);
el.resetBtn.addEventListener('click', () => resetBalance(1000));
el.syncBtn.addEventListener('click', () => fetchState(false));
el.clearLogBtn.addEventListener('click', () => {
  el.qaLog.textContent = '';
});

// QA Panel Listeners
document.querySelectorAll('[data-reset-bal]').forEach((btn) => {
  btn.addEventListener('click', () => resetBalance(Number(btn.dataset.resetBal)));
});

el.qaBypassBtn.addEventListener('click', async () => {
  const res = await apiRequest('/api/bet', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ betType: 'big', amount: -100, idempotencyKey: generateKey() }),
  });
  const json = await res.json();
  appendLog(`QA 繞過前端送出 -100 (HTTP ${res.status})`, json);
  setBanner(`後端已攔截非法金額：${json.error?.message}`, 'error');
});

el.qaSameKeyBtn.addEventListener('click', async () => {
  const sharedKey = generateKey();
  const requests = Array.from({ length: 5 }, () =>
    apiRequest('/api/bet', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ betType: 'big', amount: 100, idempotencyKey: sharedKey }),
    }).then((r) => r.json())
  );
  const results = await Promise.all(requests);
  const rounds = new Set(results.filter((r) => r.ok).map((r) => r.data.record.round));
  const replays = results.filter((r) => r.ok && r.data.idempotentReplay).length;
  appendLog('QA 併發 5 筆相同 Key 結果', {
    sharedKey,
    uniqueRoundsSettled: rounds.size,
    idempotentReplayCount: replays,
    sample: results[0],
  });
  setBanner(`併發 5 筆相同 Key 完成：實際僅結算 ${rounds.size} 局（重放 ${replays} 次）`, 'win');
  await fetchState(true);
});

el.qaRaceBtn.addEventListener('click', async () => {
  await resetBalance(100);
  const requests = Array.from({ length: 5 }, () =>
    apiRequest('/api/bet', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-simulate-delay': '150' },
      body: JSON.stringify({ betType: 'big', amount: 100, idempotencyKey: generateKey() }),
    }).then(async (r) => ({ status: r.status, body: await r.json() }))
  );
  const results = await Promise.all(requests);
  const succeeded = results.filter((r) => r.status === 200).length;
  const rejected = results.filter((r) => r.status === 400).length;
  await fetchState(true);
  appendLog('QA 餘額 100 併發 5 筆下注結果', {
    succeeded,
    rejected,
    finalBalance: state.balance,
  });
  setBanner(`併發 5 筆完成：僅 ${succeeded} 筆成功、${rejected} 筆被擋下，餘額 ${state.balance} 元（無負數）`, 'win');
});

// Initial load: auto-detect real Node backend vs static GitHub Pages mock backend
detectBackendMode();
