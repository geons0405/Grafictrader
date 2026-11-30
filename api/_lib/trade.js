import { redis } from './redis.js';
import { getSessionUser } from './auth.js';
import { rateLimit, sendRateLimited } from './rate-limit.js';
import { crossSite } from './validate.js';
import { termsAccepted } from './terms.js';

// Order execution through MetaApi (cloud MetaTrader). Private by design:
//  - the MetaApi token and account live only in server env vars;
//  - only the emails in TRADE_EXEC_EMAILS can send orders (the public app stays analysis-only);
//  - every order needs an explicit confirmation, a stop loss and a lot size under TRADE_MAX_LOT.
// Routes live in api/mt5.js (?action=trade-status | trade-order | trade-close) because
// Vercel Hobby allows only 12 functions.

const SUCCESS_CODES = new Set([10008, 10009, 10010]); // placed, done, done partially
const SYMBOL = /^[A-Za-z0-9._#+\-]{1,30}$/;
const CLIENT_ID = /^[A-Za-z0-9_-]{8,20}$/;
const POSITION_ID = /^[0-9]{1,20}$/;
const MAX_SL_DISTANCE = 0.2; // a stop further than 20% from the price is a typo, not a plan
const LOG_SIZE = 30;

const envNumber = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

export function tradeConfig() {
  const region = String(process.env.METAAPI_REGION || 'new-york').trim().toLowerCase();
  return {
    token: String(process.env.METAAPI_TOKEN || '').trim(),
    accountId: String(process.env.METAAPI_ACCOUNT_ID || '').trim(),
    region: /^[a-z0-9-]{2,30}$/.test(region) ? region : 'new-york',
    baseUrl: String(process.env.METAAPI_BASE_URL || '').trim().replace(/\/+$/, ''),
    allowed: String(process.env.TRADE_EXEC_EMAILS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
    maxLot: envNumber('TRADE_MAX_LOT', 0.1),
    maxPerDay: envNumber('TRADE_MAX_PER_DAY', 20)
  };
}

export const tradeConfigured = cfg => Boolean(cfg.token && cfg.accountId && cfg.allowed.length);
export const tradeAllowedFor = (cfg, email) => tradeConfigured(cfg) && cfg.allowed.includes(String(email || '').toLowerCase());

const round = (value, digits) => Number(Number(value).toFixed(digits));

/**
 * Checks an order before it can reach the broker. Returns { ok, order } or { ok: false, error }.
 * `price` is the price the user saw; it only anchors the stop and target on the right side.
 */
export function validateOrder(input, cfg) {
  const body = input || {};
  if (body.confirm !== true) return { ok: false, error: 'Falta a confirmação da ordem.' };
  const symbol = String(body.symbol || '');
  if (!SYMBOL.test(symbol)) return { ok: false, error: 'Símbolo inválido.' };
  const side = body.side === 'BUY' || body.side === 'SELL' ? body.side : null;
  if (!side) return { ok: false, error: 'Escolhe COMPRAR ou VENDER.' };
  const clientId = String(body.clientId || '');
  if (!CLIENT_ID.test(clientId)) return { ok: false, error: 'Pedido sem identificador.' };

  const volume = Number(body.volume);
  if (!Number.isFinite(volume) || volume <= 0) return { ok: false, error: 'Indica o tamanho da ordem (lotes).' };
  if (Math.abs(volume * 100 - Math.round(volume * 100)) > 1e-9) return { ok: false, error: 'O lote tem de ser múltiplo de 0,01.' };
  if (volume > cfg.maxLot + 1e-9) return { ok: false, error: `Lote acima do limite de segurança (${cfg.maxLot}).` };

  const price = Number(body.price);
  if (!Number.isFinite(price) || price <= 0) return { ok: false, error: 'Sem preço de referência. Espera que o gráfico atualize.' };

  const stopLoss = Number(body.stopLoss);
  if (body.stopLoss == null || body.stopLoss === '' || !Number.isFinite(stopLoss) || stopLoss <= 0) {
    return { ok: false, error: 'O stop loss é obrigatório.' };
  }
  const wrongStop = side === 'BUY' ? stopLoss >= price : stopLoss <= price;
  if (wrongStop) return { ok: false, error: side === 'BUY' ? 'Numa compra o stop loss tem de ficar abaixo do preço.' : 'Numa venda o stop loss tem de ficar acima do preço.' };
  if (Math.abs(stopLoss - price) / price > MAX_SL_DISTANCE) return { ok: false, error: 'Stop loss demasiado longe do preço. Confirma o valor.' };

  let takeProfit = null;
  if (body.takeProfit != null && body.takeProfit !== '') {
    takeProfit = Number(body.takeProfit);
    if (!Number.isFinite(takeProfit) || takeProfit <= 0) return { ok: false, error: 'Take profit inválido.' };
    const wrongTarget = side === 'BUY' ? takeProfit <= price : takeProfit >= price;
    if (wrongTarget) return { ok: false, error: side === 'BUY' ? 'Numa compra o take profit tem de ficar acima do preço.' : 'Numa venda o take profit tem de ficar abaixo do preço.' };
  }

  return { ok: true, order: { symbol, side, volume: round(volume, 2), price, stopLoss, takeProfit, clientId } };
}

export class TradeError extends Error {
  constructor(message, { status = 502, unknown = false } = {}) {
    super(message);
    this.status = status;
    this.unknown = unknown; // true when we cannot tell whether the broker got the order
  }
}

function endpoint(cfg, path) {
  const base = cfg.baseUrl.startsWith('https://') ? cfg.baseUrl : `https://mt-client-api-v1.${cfg.region}.agiliumtrade.ai`;
  return `${base}/users/current/accounts/${encodeURIComponent(cfg.accountId)}${path}`;
}

async function metaApi(cfg, path, { method = 'GET', body, timeoutMs = 20_000 } = {}) {
  let response;
  try {
    response = await fetch(endpoint(cfg, path), {
      method,
      headers: { 'auth-token': cfg.token, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch {
    throw new TradeError('Sem resposta do MetaApi.', { unknown: true });
  }
  let data = null;
  try { data = await response.json(); } catch { data = null; }
  if (!response.ok) {
    const message = String(data?.message || data?.error || `MetaApi respondeu ${response.status}.`).slice(0, 200);
    throw new TradeError(message);
  }
  return data;
}

function readResult(data) {
  const code = Number(data?.numericCode);
  return {
    ok: SUCCESS_CODES.has(code),
    code: Number.isFinite(code) ? code : null,
    stringCode: String(data?.stringCode || ''),
    message: String(data?.message || '').slice(0, 200),
    orderId: data?.orderId != null ? String(data.orderId) : null,
    positionId: data?.positionId != null ? String(data.positionId) : null
  };
}

export async function placeOrder(cfg, order) {
  const body = {
    actionType: order.side === 'BUY' ? 'ORDER_TYPE_BUY' : 'ORDER_TYPE_SELL',
    symbol: order.symbol,
    volume: order.volume,
    stopLoss: order.stopLoss,
    clientId: order.clientId
  };
  if (order.takeProfit != null) body.takeProfit = order.takeProfit;
  return readResult(await metaApi(cfg, '/trade', { method: 'POST', body }));
}

export async function closePosition(cfg, positionId) {
  return readResult(await metaApi(cfg, '/trade', { method: 'POST', body: { actionType: 'POSITION_CLOSE_ID', positionId } }));
}

export async function accountSnapshot(cfg) {
  const [info, positions] = await Promise.all([
    metaApi(cfg, '/account-information'),
    metaApi(cfg, '/positions')
  ]);
  const number = v => (Number.isFinite(Number(v)) ? Number(v) : null);
  return {
    account: {
      balance: number(info?.balance),
      equity: number(info?.equity),
      margin: number(info?.margin),
      freeMargin: number(info?.freeMargin),
      currency: String(info?.currency || ''),
      tradeAllowed: info?.tradeAllowed !== false
    },
    positions: (Array.isArray(positions) ? positions : []).slice(0, 50).map(p => ({
      id: String(p.id),
      side: String(p.type || '').includes('SELL') ? 'SELL' : 'BUY',
      symbol: String(p.symbol || ''),
      volume: number(p.volume),
      openPrice: number(p.openPrice),
      currentPrice: number(p.currentPrice),
      stopLoss: number(p.stopLoss),
      takeProfit: number(p.takeProfit),
      profit: number(p.profit)
    }))
  };
}

/* ---------- audit trail: the last orders, kept small (one key, no lists) ---------- */

const logKey = email => `grafictrader:trade:log:${email}`;

async function audit(email, entry) {
  try {
    const raw = await redis(['GET', logKey(email)]);
    let list = [];
    try { list = raw ? JSON.parse(raw) : []; } catch { list = []; }
    list.push({ at: Date.now(), ...entry });
    await redis(['SET', logKey(email), JSON.stringify(list.slice(-LOG_SIZE)), 'EX', String(90 * 24 * 3600)]);
  } catch { /* the audit never blocks an order */ }
}

/* ---------- HTTP handler (called from api/mt5.js) ---------- */

async function authorize(req, res, { write }) {
  const user = await getSessionUser(req);
  if (!user) { res.status(401).json({ ok: false, error: 'Inicia sessão primeiro.' }); return null; }
  if (write && crossSite(req)) { res.status(403).json({ ok: false, error: 'Pedido recusado.' }); return null; }
  return user;
}

const failure = (res, error) => {
  const status = error instanceof TradeError ? error.status : 503;
  const unknown = error instanceof TradeError && error.unknown;
  return res.status(status).json({
    ok: false,
    unknown,
    error: unknown
      ? 'Não deu para confirmar se a ordem entrou. Vê as posições abertas antes de repetir.'
      : (error instanceof TradeError ? error.message : 'Execução indisponível.')
  });
};

export async function tradeHandler(req, res, action) {
  res.setHeader('Cache-Control', 'no-store');
  const cfg = tradeConfig();
  try {
    if (action === 'trade-status') {
      if (req.method !== 'GET') return res.status(405).json({ ok: false, error: 'Método não permitido.' });
      const user = await authorize(req, res, { write: false });
      if (!user) return;
      // Everyone else just sees the feature as off; the button never appears.
      if (!tradeAllowedFor(cfg, user.email)) return res.status(200).json({ ok: true, enabled: false });
      const base = { ok: true, enabled: true, maxLot: cfg.maxLot, termsRequired: !termsAccepted(user) };
      if (req.query?.light) return res.status(200).json(base);
      const limit = await rateLimit('trade-status', user.email, { limit: 30, windowSeconds: 60 });
      if (!limit.allowed) return sendRateLimited(res, limit);
      try {
        return res.status(200).json({ ...base, ...(await accountSnapshot(cfg)) });
      } catch (error) {
        return res.status(200).json({ ...base, account: null, positions: [], unavailable: error instanceof TradeError ? error.message : 'MetaApi indisponível.' });
      }
    }

    if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Método não permitido.' });
    const user = await authorize(req, res, { write: true });
    if (!user) return;
    if (!tradeAllowedFor(cfg, user.email)) return res.status(403).json({ ok: false, error: 'Esta conta não tem a execução de ordens ligada.' });
    if (!termsAccepted(user)) return res.status(403).json({ ok: false, termsRequired: true, error: 'Aceita os Termos de Uso e o Aviso de Risco primeiro.' });

    if (action === 'trade-order') {
      const checked = validateOrder(req.body, cfg);
      if (!checked.ok) return res.status(400).json({ ok: false, error: checked.error });
      const order = checked.order;
      const perMinute = await rateLimit('trade-order', user.email, { limit: 6, windowSeconds: 60, failClosed: true });
      if (!perMinute.allowed) return sendRateLimited(res, perMinute);
      const perDay = await rateLimit('trade-order-day', user.email, { limit: cfg.maxPerDay, windowSeconds: 86_400, failClosed: true });
      if (!perDay.allowed) return sendRateLimited(res, { ...perDay, message: `Limite diário de ${cfg.maxPerDay} ordens atingido.` });
      // The same ticket sent twice (double tap, retry) reaches the broker once.
      const fresh = await redis(['SET', `grafictrader:trade:dedupe:${user.email}:${order.clientId}`, '1', 'EX', '300', 'NX']);
      if (fresh !== 'OK') return res.status(409).json({ ok: false, error: 'Esta ordem já foi enviada. Vê as posições abertas.' });
      const entry = { action: 'order', symbol: order.symbol, side: order.side, volume: order.volume, stopLoss: order.stopLoss, takeProfit: order.takeProfit, clientId: order.clientId };
      try {
        const result = await placeOrder(cfg, order);
        await audit(user.email, { ...entry, ok: result.ok, code: result.code, message: result.message, orderId: result.orderId });
        if (!result.ok) return res.status(422).json({ ok: false, error: result.message || `A corretora recusou a ordem (${result.stringCode || result.code || 'sem código'}).` });
        return res.status(200).json({ ok: true, orderId: result.orderId, positionId: result.positionId, message: result.message });
      } catch (error) {
        await audit(user.email, { ...entry, ok: false, unknown: error instanceof TradeError && error.unknown, message: error?.message });
        return failure(res, error);
      }
    }

    if (action === 'trade-close') {
      if (req.body?.confirm !== true) return res.status(400).json({ ok: false, error: 'Falta a confirmação.' });
      const positionId = String(req.body?.positionId || '');
      if (!POSITION_ID.test(positionId)) return res.status(400).json({ ok: false, error: 'Posição inválida.' });
      const limit = await rateLimit('trade-close', user.email, { limit: 10, windowSeconds: 60, failClosed: true });
      if (!limit.allowed) return sendRateLimited(res, limit);
      try {
        const result = await closePosition(cfg, positionId);
        await audit(user.email, { action: 'close', positionId, ok: result.ok, code: result.code, message: result.message });
        if (!result.ok) return res.status(422).json({ ok: false, error: result.message || 'A corretora recusou fechar a posição.' });
        return res.status(200).json({ ok: true, message: result.message });
      } catch (error) {
        await audit(user.email, { action: 'close', positionId, ok: false, unknown: error instanceof TradeError && error.unknown, message: error?.message });
        return failure(res, error);
      }
    }

    return res.status(404).json({ ok: false, error: 'Ação desconhecida.' });
  } catch (error) {
    console.error('[TRADE]', error?.message || error);
    return res.status(503).json({ ok: false, error: 'Execução indisponível.' });
  }
}
