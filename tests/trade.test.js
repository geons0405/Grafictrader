import test from 'node:test';
import assert from 'node:assert/strict';

// In-memory Upstash REST emulation + a MetaApi stub behind one fetch.
const store = new Map();
const metaCalls = [];
let metaReply = () => ({ status: 200, body: { numericCode: 10009, stringCode: 'TRADE_RETCODE_DONE', message: 'Request completed', orderId: '4711', positionId: '9001' } });
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  const target = String(url);
  if (target.startsWith('http://kv.test')) {
    const [cmd, key, value, ...opts] = JSON.parse(init.body);
    let result = null;
    if (cmd === 'GET') result = store.get(key) ?? null;
    else if (cmd === 'SET') {
      if (opts.includes('NX') && store.has(key)) result = null;
      else { store.set(key, value); result = 'OK'; }
    } else if (cmd === 'DEL') result = store.delete(key) ? 1 : 0;
    else if (cmd === 'INCR') { const v = Number(store.get(key) || 0) + 1; store.set(key, String(v)); result = v; }
    else if (cmd === 'EXPIRE') result = 1;
    return new Response(JSON.stringify({ result }), { status: 200 });
  }
  if (target.includes('agiliumtrade.ai')) {
    const body = init.body ? JSON.parse(init.body) : null;
    metaCalls.push({ url: target, method: init.method || 'GET', headers: init.headers, body });
    if (target.endsWith('/account-information')) return new Response(JSON.stringify({ balance: 1000, equity: 1003.5, margin: 10, freeMargin: 990, currency: 'USD', tradeAllowed: true }), { status: 200 });
    if (target.endsWith('/positions')) return new Response(JSON.stringify([{ id: '9001', type: 'POSITION_TYPE_BUY', symbol: 'XAUUSD', volume: 0.01, openPrice: 2650, currentPrice: 2651, stopLoss: 2640, takeProfit: 2670, profit: 1.2 }]), { status: 200 });
    const reply = metaReply(body);
    return new Response(JSON.stringify(reply.body), { status: reply.status });
  }
  return new Response('offline', { status: 503 });
};
process.env.KV_REST_API_URL = 'http://kv.test';
process.env.KV_REST_API_TOKEN = 'x';
process.env.METAAPI_TOKEN = 'secret-metaapi-token';
process.env.METAAPI_ACCOUNT_ID = 'acc-123';
process.env.TRADE_EXEC_EMAILS = 'dono@trade.test';
process.env.TRADE_MAX_LOT = '0.05';

const { createUser, createSession, acceptTerms } = await import('../api/_lib/auth.js');
const { validateOrder, tradeConfig } = await import('../api/_lib/trade.js');
const { default: mt5 } = await import('../api/mt5.js');

function call(handler, { method = 'GET', query = {}, body = null, headers = {} }) {
  return new Promise(resolve => {
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(k, v) { this.headers[k] = v; },
      status(code) { this.statusCode = code; return this; },
      json(payload) { resolve({ status: this.statusCode, body: payload }); return this; }
    };
    handler({ method, query, body, headers }, res);
  });
}

const cfg = tradeConfig();
const good = { confirm: true, symbol: 'XAUUSD', side: 'BUY', volume: 0.02, price: 2650, stopLoss: 2640, takeProfit: 2670, clientId: 'gt-abcdef123' };

test('validateOrder accepts a sane order and rounds the lot', () => {
  const checked = validateOrder(good, cfg);
  assert.equal(checked.ok, true);
  assert.equal(checked.order.volume, 0.02);
  assert.equal(checked.order.takeProfit, 2670);
});

test('validateOrder refuses unsafe orders', () => {
  const bad = patch => validateOrder({ ...good, ...patch }, cfg);
  assert.match(bad({ confirm: false }).error, /confirmação/);
  assert.match(bad({ stopLoss: undefined }).error, /obrigatório/);
  assert.match(bad({ stopLoss: '' }).error, /obrigatório/);
  assert.match(bad({ stopLoss: 2660 }).error, /abaixo do preço/, 'buy with the stop above the price');
  assert.match(bad({ side: 'SELL', stopLoss: 2640, takeProfit: 2630 }).error, /acima do preço/, 'sell with the stop below the price');
  assert.match(bad({ takeProfit: 2640 }).error, /take profit/i, 'buy with the target below the price');
  assert.match(bad({ stopLoss: 1500 }).error, /longe/, 'a stop 40% away is a typo');
  assert.match(bad({ volume: 0.5 }).error, /limite/, 'lot above TRADE_MAX_LOT');
  assert.match(bad({ volume: 0.015 }).error, /0,01/, 'lot must be a multiple of 0.01');
  assert.match(bad({ volume: 0 }).error, /tamanho/);
  assert.match(bad({ price: 0 }).error, /preço/);
  assert.match(bad({ symbol: 'XAU USD;' }).error, /Símbolo/);
  assert.match(bad({ side: 'HOLD' }).error, /COMPRAR/);
  assert.match(bad({ clientId: 'x' }).error, /identificador/);
});

test('only the allowed account can use trading; others see it switched off', async () => {
  const owner = await createUser({ name: 'Dono', email: 'dono@trade.test', password: 'segredo123' });
  await acceptTerms(owner.email);
  const ownerCookie = { cookie: 'gt_session=' + encodeURIComponent(await createSession({ ...owner, termsVersion: '2026-10-05' })) };
  const other = await createUser({ name: 'Outro', email: 'outro@trade.test', password: 'segredo123' });
  const otherCookie = { cookie: 'gt_session=' + encodeURIComponent(await createSession(other)) };

  const anon = await call(mt5, { query: { action: 'trade-status' }, headers: {} });
  assert.equal(anon.status, 401);

  const off = await call(mt5, { query: { action: 'trade-status' }, headers: otherCookie });
  assert.deepEqual(off.body, { ok: true, enabled: false });
  const blocked = await call(mt5, { method: 'POST', query: { action: 'trade-order' }, headers: otherCookie, body: good });
  assert.equal(blocked.status, 403);
  assert.equal(metaCalls.length, 0, 'nothing reached MetaApi');

  const light = await call(mt5, { query: { action: 'trade-status', light: '1' }, headers: ownerCookie });
  assert.equal(light.body.enabled, true);
  assert.equal(light.body.maxLot, 0.05);
  assert.equal(metaCalls.length, 0, 'the light check does not call MetaApi');

  const full = await call(mt5, { query: { action: 'trade-status' }, headers: ownerCookie });
  assert.equal(full.body.account.balance, 1000);
  assert.equal(full.body.positions[0].symbol, 'XAUUSD');
  assert.equal(JSON.stringify(full.body).includes('secret-metaapi-token'), false, 'the token never leaves the server');
  assert.equal(metaCalls[0].headers['auth-token'], 'secret-metaapi-token');
  assert.match(metaCalls[0].url, /^https:\/\/mt-client-api-v1\.new-york\.agiliumtrade\.ai\/users\/current\/accounts\/acc-123\//);

  // A real order: the right MetaApi body, success returned, same ticket refused the second time.
  metaCalls.length = 0;
  const sent = await call(mt5, { method: 'POST', query: { action: 'trade-order' }, headers: ownerCookie, body: good });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.orderId, '4711');
  assert.deepEqual(metaCalls[0].body, { actionType: 'ORDER_TYPE_BUY', symbol: 'XAUUSD', volume: 0.02, stopLoss: 2640, clientId: 'gt-abcdef123', takeProfit: 2670 });
  const twice = await call(mt5, { method: 'POST', query: { action: 'trade-order' }, headers: ownerCookie, body: good });
  assert.equal(twice.status, 409);
  assert.equal(metaCalls.length, 1, 'the duplicate never reached the broker');

  // Unsafe order from the owner: refused before MetaApi.
  const noStop = await call(mt5, { method: 'POST', query: { action: 'trade-order' }, headers: ownerCookie, body: { ...good, clientId: 'gt-abcdef124', stopLoss: null } });
  assert.equal(noStop.status, 400);
  assert.equal(metaCalls.length, 1);

  // The broker says no: the error is shown, the order is not reported as done.
  metaReply = () => ({ status: 200, body: { numericCode: 10016, stringCode: 'TRADE_RETCODE_INVALID_STOPS', message: 'Invalid stops' } });
  const refused = await call(mt5, { method: 'POST', query: { action: 'trade-order' }, headers: ownerCookie, body: { ...good, clientId: 'gt-abcdef125' } });
  assert.equal(refused.status, 422);
  assert.equal(refused.body.ok, false);
  assert.match(refused.body.error, /Invalid stops/);

  // Close a position.
  metaReply = body => ({ status: 200, body: { numericCode: 10009, stringCode: 'TRADE_RETCODE_DONE', message: 'Request completed', positionId: body.positionId } });
  const closed = await call(mt5, { method: 'POST', query: { action: 'trade-close' }, headers: ownerCookie, body: { positionId: '9001', confirm: true } });
  assert.equal(closed.status, 200);
  assert.deepEqual(metaCalls.at(-1).body, { actionType: 'POSITION_CLOSE_ID', positionId: '9001' });
  const noConfirm = await call(mt5, { method: 'POST', query: { action: 'trade-close' }, headers: ownerCookie, body: { positionId: '9001' } });
  assert.equal(noConfirm.status, 400);
  const weird = await call(mt5, { method: 'POST', query: { action: 'trade-close' }, headers: ownerCookie, body: { positionId: '9001/../x', confirm: true } });
  assert.equal(weird.status, 400);

  // Cross-site browser posts are refused.
  const cross = await call(mt5, { method: 'POST', query: { action: 'trade-order' }, headers: { ...ownerCookie, origin: 'https://evil.test', host: 'grafictrader.vercel.app' }, body: { ...good, clientId: 'gt-abcdef126' } });
  assert.equal(cross.status, 403);
});

test('a MetaApi timeout is reported as unknown, never as success', async () => {
  const owner = await createUser({ name: 'Dono2', email: 'dono@trade.test', password: 'segredo123' }).catch(() => null);
  void owner;
  const { createSession: make } = await import('../api/_lib/auth.js');
  const user = { name: 'Dono', email: 'dono@trade.test', termsVersion: '2026-10-05' };
  const cookie = { cookie: 'gt_session=' + encodeURIComponent(await make(user)) };
  const saved = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('agiliumtrade.ai')) throw new Error('network');
    return saved(url, init);
  };
  const result = await call(mt5, { method: 'POST', query: { action: 'trade-order' }, headers: cookie, body: { ...good, clientId: 'gt-abcdef127' } });
  globalThis.fetch = saved;
  assert.equal(result.status, 502);
  assert.equal(result.body.unknown, true);
  assert.match(result.body.error, /posições abertas/);
});

test('the MT5 bridge ingest still works next to trading routes', async () => {
  const rejected = await call(mt5, { method: 'POST', headers: { 'x-bridge-key': 'gtb_wrongwrongwrongwrongwrong' }, body: {} });
  assert.equal(rejected.status, 401);
});

test.after(() => { globalThis.fetch = realFetch; });
