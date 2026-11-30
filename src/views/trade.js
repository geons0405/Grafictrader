import { $, $$, api, escapeHtml } from '../lib/dom.js';
import { openSheet, closeSheet } from './sheet.js';

// Order ticket for the MetaTrader 5 feed. The server decides who can use it
// (TRADE_EXEC_EMAILS) and re-checks every order; this file only collects the
// order and asks for a second tap before anything is sent.

const ARM_MS = 6000;

let hooks = null;
let enabled = null; // null = not asked yet
let maxLot = 0.1;
let side = 'BUY';
let clientId = '';
let armTimer = null;
let sending = false;

const newId = () => {
  const random = globalThis.crypto?.randomUUID ? crypto.randomUUID().replace(/-/g, '').slice(0, 16) : Math.random().toString(36).slice(2, 18).padEnd(16, '0');
  return 'gt-' + random;
};

const digits = () => hooks?.context().digits ?? 5;
const fmt = v => (Number.isFinite(Number(v)) ? Number(v).toFixed(digits()) : '—');
const money = (v, currency) => (Number.isFinite(Number(v)) ? Number(v).toFixed(2) + (currency ? ' ' + currency : '') : '—');
const fmtSide = s => (s === 'BUY' ? 'COMPRA' : 'VENDA');

function refPrice() {
  const c = hooks.context();
  const px = side === 'BUY' ? (c.ask || c.last) : (c.bid || c.last);
  return Number.isFinite(Number(px)) ? Number(px) : null;
}

function message(text, tone = 'down') {
  const el = $('#tradeMessage');
  el.textContent = text || '';
  el.style.color = tone === 'up' ? 'var(--up)' : '';
}

function disarm() {
  clearTimeout(armTimer);
  armTimer = null;
  const btn = $('#tradeSend');
  btn.dataset.armed = '';
  btn.textContent = 'Enviar ordem';
}

function readTicket() {
  const num = id => {
    const raw = $(id).value.trim().replace(',', '.');
    return raw === '' ? null : Number(raw);
  };
  return { volume: num('#tradeLot'), stopLoss: num('#tradeSl'), takeProfit: num('#tradeTp') };
}

function localCheck(t, price) {
  if (!Number.isFinite(price)) return 'Sem preço ao vivo do MT5. Espera que o gráfico atualize.';
  if (!hooks.context().live) return 'O MT5 está sem ticks recentes. Confirma que a ponte está ligada.';
  if (!Number.isFinite(t.volume) || t.volume <= 0) return 'Indica o lote.';
  if (t.volume > maxLot + 1e-9) return `Lote acima do limite de segurança (${maxLot}).`;
  if (!Number.isFinite(t.stopLoss)) return 'O stop loss é obrigatório.';
  if (side === 'BUY' ? t.stopLoss >= price : t.stopLoss <= price) return side === 'BUY' ? 'Numa compra o stop loss fica abaixo do preço.' : 'Numa venda o stop loss fica acima do preço.';
  if (Number.isFinite(t.takeProfit) && (side === 'BUY' ? t.takeProfit <= price : t.takeProfit >= price)) return side === 'BUY' ? 'Numa compra o take profit fica acima do preço.' : 'Numa venda o take profit fica abaixo do preço.';
  return '';
}

function renderPrice() {
  const c = hooks.context();
  $('#tradeSymbol').textContent = c.symbol || '—';
  $('#tradePrice').textContent = c.bid && c.ask ? `bid ${fmt(c.bid)} · ask ${fmt(c.ask)}` : fmt(c.last);
}

function setSide(next) {
  side = next;
  $$('#tradeSide [data-side]').forEach(b => b.classList.toggle('active', b.dataset.side === side));
  const send = $('#tradeSend');
  send.dataset.side = side === 'BUY' ? 'up' : 'down';
  disarm();
}

function fillFromAi() {
  const ai = hooks.context().ai;
  if (!ai || !Number.isFinite(ai.stop)) return false;
  setSide(ai.side === 'BUY' || ai.side === 1 ? 'BUY' : 'SELL');
  $('#tradeSl').value = fmt(ai.stop);
  $('#tradeTp').value = Number.isFinite(ai.target) ? fmt(ai.target) : '';
  disarm();
  return true;
}

function renderPositions(list, currency) {
  const box = $('#tradePositions');
  if (!list?.length) {
    box.innerHTML = '<p class="muted-line">Sem posições abertas.</p>';
    return;
  }
  box.innerHTML = list.map(p => `
    <div class="op">
      <span class="op-side" data-side="${p.side === 'BUY' ? 'up' : 'down'}">${fmtSide(p.side)}</span>
      <span class="op-prices">${escapeHtml(p.symbol)} · ${p.volume ?? '—'} lote<small>entrada ${p.openPrice ?? '—'} · SL ${p.stopLoss ?? '—'} · TP ${p.takeProfit ?? '—'}</small></span>
      <b data-sign="${(p.profit ?? 0) >= 0 ? 'up' : 'down'}">${money(p.profit, currency)}</b>
      <button class="btn btn-soft btn-sm trade-close" type="button" data-close-position="${escapeHtml(p.id)}">Fechar</button>
    </div>`).join('');
}

async function loadAccount() {
  try {
    const data = await api('/api/mt5?action=trade-status');
    if (!data.enabled) { enabled = false; closeSheet('#tradeSheet'); syncButton(false); return; }
    maxLot = data.maxLot || maxLot;
    $('#tradeLotMax').textContent = `máx. ${maxLot}`;
    if (data.unavailable) {
      $('#tradeAccount').textContent = 'Conta indisponível: ' + data.unavailable;
      renderPositions([], '');
      return;
    }
    const a = data.account;
    $('#tradeAccount').textContent = `Saldo ${money(a.balance, a.currency)} · capital ${money(a.equity, a.currency)}${a.tradeAllowed ? '' : ' · a corretora não permite operar'}`;
    renderPositions(data.positions, a.currency);
  } catch (error) {
    $('#tradeAccount').textContent = 'Não deu para ler a conta: ' + error.message;
  }
}

async function send() {
  if (sending) return;
  const btn = $('#tradeSend');
  const ticket = readTicket();
  const price = refPrice();
  const problem = localCheck(ticket, price);
  if (problem) { disarm(); message(problem); return; }
  message('');

  // First tap arms the button; only a second tap within a few seconds sends.
  if (btn.dataset.armed !== '1') {
    btn.dataset.armed = '1';
    btn.textContent = `Confirmar ${fmtSide(side)} ${ticket.volume} ${hooks.context().symbol}`;
    clearTimeout(armTimer);
    armTimer = setTimeout(disarm, ARM_MS);
    return;
  }
  disarm();
  sending = true;
  btn.disabled = true;
  btn.textContent = 'A enviar…';
  try {
    const result = await api('/api/mt5?action=trade-order', {
      method: 'POST',
      body: { confirm: true, clientId, symbol: hooks.context().symbol, side, volume: ticket.volume, price, stopLoss: ticket.stopLoss, takeProfit: ticket.takeProfit },
      timeoutMs: 30_000
    });
    message(`Ordem enviada${result.orderId ? ' (nº ' + result.orderId + ')' : ''}.`, 'up');
    clientId = newId();
    await loadAccount();
  } catch (error) {
    // After a timeout nobody knows if the broker got it: keep the same ticket id so a retry cannot double up.
    if (!error.data?.unknown) clientId = newId();
    message(error.message);
    if (error.data?.unknown) loadAccount();
  } finally {
    sending = false;
    btn.disabled = false;
    btn.textContent = 'Enviar ordem';
  }
}

async function closePosition(btn) {
  if (btn.dataset.armed !== '1') {
    btn.dataset.armed = '1';
    btn.textContent = 'Confirmar';
    setTimeout(() => { if (btn.isConnected) { btn.dataset.armed = ''; btn.textContent = 'Fechar'; } }, ARM_MS);
    return;
  }
  btn.disabled = true;
  btn.textContent = '…';
  try {
    await api('/api/mt5?action=trade-close', { method: 'POST', body: { confirm: true, positionId: btn.dataset.closePosition }, timeoutMs: 30_000 });
    message('Posição fechada.', 'up');
  } catch (error) {
    message(error.message);
  }
  await loadAccount();
}

async function pickLevel(field) {
  if (!hooks.context().canPick) { message('Para marcar no gráfico usa a fonte MetaTrader 5 (gráfico próprio).'); return; }
  closeSheet('#tradeSheet');
  const price = await hooks.pickPrice();
  openSheet('#tradeSheet');
  if (price != null) {
    $(field).value = fmt(price);
    disarm();
  }
}

function syncButton(visible) {
  $('#tradeOpen').hidden = !(visible && enabled);
}

/** Called by the chart when the MetaTrader 5 feed starts (true) or another source takes over (false). */
export async function setTradeAvailable(visible) {
  if (!hooks) return;
  if (!visible) { syncButton(false); return; }
  if (enabled === null) {
    try {
      const data = await api('/api/mt5?action=trade-status&light=1');
      enabled = Boolean(data.enabled);
      maxLot = data.maxLot || maxLot;
    } catch (error) {
      // Signed out: ask again later. Local mode or no server: the button just stays hidden.
      enabled = error.status === 401 ? null : false;
    }
  }
  syncButton(true);
}

/** Keeps the ticket's price in step with the chart while the sheet is open. */
export function tradeTick() {
  if (hooks && !$('#tradeSheet').hidden) renderPrice();
}

export function initTrade(h) {
  hooks = h;
  $('#tradeOpen').onclick = () => {
    clientId = newId();
    disarm();
    message('');
    $('#tradeLot').value = '0.01';
    $('#tradeSl').value = '';
    $('#tradeTp').value = '';
    renderPrice();
    const hasAi = fillFromAi();
    $('#tradeAi').hidden = !hasAi;
    $('#tradeAccount').textContent = 'A ligar à conta…';
    openSheet('#tradeSheet');
    loadAccount();
  };
  $$('#tradeSide [data-side]').forEach(b => { b.onclick = () => setSide(b.dataset.side); });
  $('#tradeAi').onclick = fillFromAi;
  $('#tradeSend').onclick = send;
  $('#tradePickSl').onclick = () => pickLevel('#tradeSl');
  $('#tradePickTp').onclick = () => pickLevel('#tradeTp');
  ['#tradeLot', '#tradeSl', '#tradeTp'].forEach(id => $(id).addEventListener('input', () => { disarm(); message(''); }));
  $('#tradePositions').addEventListener('click', event => {
    const btn = event.target.closest('[data-close-position]');
    if (btn) closePosition(btn);
  });
}
