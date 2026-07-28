/**
 * STATE WRITER — bot nulis state realtime ke state.json,
 * biar bisa dibaca oleh dashboard server tanpa coupling langsung.
 */
const fs = require('fs');
const path = require('path');

const STATE_FILE = path.join(__dirname, 'state.json');
const TRADE_LOG = path.join(__dirname, 'trades.jsonl'); // 1 trade per baris (JSON Lines), buat analytics

let state = {
  startedAt: new Date().toISOString(),
  wallet: '',
  mode: 'DRY_RUN',
  openPositions: [],
  recentTrades: [],
  dailyPnlSol: 0,
  totalTrades: 0,
  winCount: 0,
  lossCount: 0,
  scanLog: [],
  lastScanAt: null,
  // telemetry tambahan
  walletSol: null,        // saldo SOL wallet (dari RPC)
  paused: false,          // status pause/kill-switch yang udah diakui bot
  discoveryStats: null,   // { discovered, withData, buySignals, at }
  apiErrors: [],          // 20 error API terakhir
  apiErrorCount: 0,       // total error API sejak start
  candidates: [],         // RADAR: token menarik buat dilihat manusia
};

// Load existing state dari file kalau ada (biar data nggak hilang pas restart)
try {
  if (fs.existsSync(STATE_FILE)) {
    const existing = JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8'));
    // Carry over stats & trade history, tapi reset open positions
    // (karena posisi in-memory hilang pas restart, nggak bisa dilanjut)
    state.recentTrades = existing.recentTrades || [];
    state.totalTrades = existing.totalTrades || 0;
    state.winCount = existing.winCount || 0;
    state.lossCount = existing.lossCount || 0;
    // Daily PnL: reset kalau hari beda, carry over kalau hari sama
    const savedDate = existing.startedAt ? new Date(existing.startedAt).toDateString() : null;
    const todayDate = new Date().toDateString();
    if (savedDate === todayDate) {
      state.dailyPnlSol = existing.dailyPnlSol || 0;
    }
  }
} catch (e) {
  // Kalau gagal baca, mulai fresh — nggak masalah
}

// Seed trades.jsonl dari recentTrades yang udah kekumpul (kalau file log belum ada).
// recentTrades urutannya terbaru-dulu, jadi dibalik biar log-nya kronologis (lama->baru).
try {
  if (!fs.existsSync(TRADE_LOG) && state.recentTrades.length > 0) {
    const sells = state.recentTrades
      .filter(t => t.type === 'SELL')
      .slice()
      .reverse()
      .map(t => JSON.stringify({
        symbol: t.symbol,
        mint: t.mint,
        entryPrice: null,
        exitPrice: t.price ?? null,
        pnlPct: t.pnlPct ?? null,
        pnlSol: t.pnlSol ?? null,
        reason: t.reason ?? null,
        openedAt: null,
        closedAt: t.at,
        holdMs: null,
      }));
    if (sells.length > 0) fs.writeFileSync(TRADE_LOG, sells.join('\n') + '\n');
  }
} catch (e) {
  // seed gagal, nggak masalah — log bakal keisi dari trade baru
}

function save() {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  } catch (e) {
    // silent fail, jangan sampai crash bot karena dashboard
  }
}

function init(wallet, mode) {
  state.wallet = wallet;
  state.mode = mode;
  save();
}

function updatePositions(openPositionsMap) {
  state.openPositions = [...openPositionsMap.entries()].map(([mint, pos]) => ({
    mint,
    symbol: pos.symbol,
    entryPrice: pos.entryPrice,
    peakPrice: pos.peakPrice,
    currentPrice: pos.currentPrice ?? null, // harga terkini, diisi pas bot monitor posisi
    sizeSol: pos.sizeSol,
    openedAt: pos.openedAt,
  }));
  state.lastScanAt = new Date().toISOString();
  save();
}

function addTrade(type, symbol, mint, price, pnlPct, pnlSol, reason, extra = {}) {
  const trade = {
    type,         // 'BUY' | 'SELL'
    symbol,
    mint,
    price,
    pnlPct: pnlPct ?? null,
    pnlSol: pnlSol ?? null,
    reason: reason || null,
    at: new Date().toISOString(),
  };
  state.recentTrades.unshift(trade);
  if (state.recentTrades.length > 50) state.recentTrades.pop();

  if (type === 'SELL') {
    state.totalTrades++;
    state.dailyPnlSol += (pnlSol || 0);
    if (pnlPct >= 0) state.winCount++;
    else state.lossCount++;

    // Persist ke trade log buat analytics (append, kronologis)
    try {
      const record = {
        symbol,
        mint,
        entryPrice: extra.entryPrice ?? null,
        exitPrice: price ?? null,
        pnlPct: pnlPct ?? null,
        pnlSol: pnlSol ?? null,
        reason: reason || null,
        openedAt: extra.openedAt ?? null,
        closedAt: trade.at,
        holdMs: extra.holdMs ?? null,
      };
      fs.appendFileSync(TRADE_LOG, JSON.stringify(record) + '\n');
    } catch (e) {
      // append gagal, nggak sampai crash bot
    }
  }
  save();
}

// Baca semua trade dari log (kronologis: lama -> baru). Return array of object.
function getTradeLog() {
  try {
    if (!fs.existsSync(TRADE_LOG)) return [];
    return fs.readFileSync(TRADE_LOG, 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map(line => { try { return JSON.parse(line); } catch { return null; } })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function addScanLog(msg) {
  state.scanLog.unshift({ msg, at: new Date().toISOString() });
  if (state.scanLog.length > 100) state.scanLog.pop();
  save();
}

function updateDailyPnl(pnl) {
  state.dailyPnlSol = pnl;
  save();
}

function setWalletSol(sol) {
  state.walletSol = sol;
  save();
}

function setPaused(paused) {
  state.paused = !!paused;
  save();
}

function updateDiscoveryStats(stats) {
  state.discoveryStats = { ...stats, at: new Date().toISOString() };
  save();
}

function recordApiError(source, msg) {
  state.apiErrorCount++;
  state.apiErrors.unshift({ source, msg: String(msg).slice(0, 120), at: new Date().toISOString() });
  if (state.apiErrors.length > 20) state.apiErrors.pop();
  save();
}

// Reset semua statistik ke 0 (dipakai tombol Reset di dashboard).
// Hapus juga trade log biar analytics ikut bersih. Wallet & mode tetap.
function resetStats() {
  state.openPositions = [];
  state.recentTrades = [];
  state.dailyPnlSol = 0;
  state.totalTrades = 0;
  state.winCount = 0;
  state.lossCount = 0;
  state.scanLog = [];
  state.discoveryStats = null;
  state.apiErrors = [];
  state.apiErrorCount = 0;
  state.candidates = [];
  state.startedAt = new Date().toISOString(); // uptime ikut reset
  try { if (fs.existsSync(TRADE_LOG)) fs.unlinkSync(TRADE_LOG); } catch (e) {}
  save();
}

// RADAR: gabung kandidat baru dgn yang lama (rolling window 10 menit),
// dedupe per mint, urut momentum 5m tertinggi. Biar radar nggak kedip2 tiap scan.
function setCandidates(newOnes) {
  const now = Date.now();
  const byMint = {};
  for (const c of state.candidates) {
    if (now - (c.seenAtMs || 0) < 10 * 60000) byMint[c.mint] = c;
  }
  for (const c of newOnes) {
    byMint[c.mint] = { ...c, seenAtMs: now };
  }
  const arr = Object.values(byMint);
  arr.sort((a, b) => (b.m5 ?? -999) - (a.m5 ?? -999));
  state.candidates = arr.slice(0, 30);
  save();
}

function getState() { return state; }

module.exports = {
  init, updatePositions, addTrade, addScanLog, updateDailyPnl, getState, getTradeLog,
  setWalletSol, setPaused, updateDiscoveryStats, recordApiError, resetStats, setCandidates,
};
