const http = require('http');
const fs = require('fs');
const path = require('path');
const { GameEngine, GameError } = require('./src/gameEngine');

const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function createServer(engineOptions = {}) {
  const engine = new GameEngine(engineOptions);

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = urlObj.pathname;

    // API Routes
    if (pathname.startsWith('/api/')) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');

      try {
        if (req.method === 'GET' && pathname === '/api/state') {
          return sendJson(res, 200, { ok: true, data: engine.getState() });
        }

        if (req.method === 'POST' && pathname === '/api/bet') {
          const body = await readJsonBody(req);
          const delayMs = Number(req.headers['x-simulate-delay'] || 0);
          const forceServerError = req.headers['x-simulate-error'] === '500';

          const result = await engine.placeBet({
            betType: body.betType,
            amount: body.amount,
            idempotencyKey: body.idempotencyKey || req.headers['idempotency-key'],
            simulation: {
              delayMs: Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 0,
              forceServerError,
            },
          });

          return sendJson(res, 200, { ok: true, data: result });
        }

        if (req.method === 'POST' && pathname === '/api/reset') {
          const body = await readJsonBody(req);
          const balance = body.balance !== undefined ? body.balance : engine.initialBalance;
          const state = engine.reset(balance);
          return sendJson(res, 200, { ok: true, data: state });
        }

        return sendJson(res, 404, {
          ok: false,
          error: { code: 'NOT_FOUND', message: 'API 路徑不存在' },
        });
      } catch (err) {
        if (err instanceof GameError) {
          return sendJson(res, err.statusCode, {
            ok: false,
            error: { code: err.code, message: err.message },
          });
        }
        return sendJson(res, 500, {
          ok: false,
          error: { code: 'UNEXPECTED_ERROR', message: err.message || '系統發生未預期錯誤' },
        });
      }
    }

    // Static file serving
    if (req.method === 'GET') {
      const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const safePath = path.normalize(path.join(PUBLIC_DIR, relPath));

      if (!safePath.startsWith(PUBLIC_DIR)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }

      fs.readFile(safePath, (err, content) => {
        if (err) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Not Found');
          return;
        }
        const ext = path.extname(safePath);
        res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
        res.end(content);
      });
      return;
    }

    res.writeHead(405);
    res.end('Method Not Allowed');
  });

  return { server, engine };
}

function sendJson(res, statusCode, payload) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(statusCode);
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1e6) {
        req.destroy();
        reject(new GameError('PAYLOAD_TOO_LARGE', '請求內容過大', 413));
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new GameError('INVALID_JSON', 'JSON 格式錯誤', 400));
      }
    });
    req.on('error', (err) => reject(err));
  });
}

if (require.main === module) {
  const PORT = Number(process.env.PORT || 3000);
  const { server } = createServer();
  server.listen(PORT, () => {
    console.log(`🎲 Lucky Dice QA server running at http://localhost:${PORT}`);
  });
}

module.exports = { createServer };
