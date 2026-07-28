/**
 * POSITION MANAGER — nyimpen state posisi yang lagi terbuka (in-memory),
 * ngecek kapan harus exit (trailing stop / hard stop loss), dan jaga
 * circuit breaker kerugian harian.
 *
 * NOTE: in-memory artinya kalau bot restart, state posisi hilang. Buat
 * versi serius, ini perlu dipindah ke file JSON atau database kecil
 * (mis. SQLite) biar persistent.
 */

class PositionManager {
  constructor(config) {
    this.config = config;
    this.openPositions = new Map(); // mint -> { entryPrice, peakPrice, sizeSol, openedAt, symbol }
    this.dailyPnlSol = 0;
    this.dailyResetAt = this._startOfDay();
  }

  _startOfDay() {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }

  _maybeResetDaily() {
    if (this._startOfDay() !== this.dailyResetAt) {
      console.log(`📅 Hari baru — reset daily PnL tracker (kemarin: ${this.dailyPnlSol.toFixed(4)} SOL)`);
      this.dailyPnlSol = 0;
      this.dailyResetAt = this._startOfDay();
    }
  }

  canOpenNewPosition() {
    this._maybeResetDaily();
    if (this.openPositions.size >= this.config.MAX_OPEN_POSITIONS) {
      return { allowed: false, reason: 'max_open_positions_reached' };
    }
    if (this.dailyPnlSol <= -Math.abs(this.config.DAILY_LOSS_CAP_SOL)) {
      return { allowed: false, reason: 'daily_loss_cap_reached' };
    }
    return { allowed: true };
  }

  openPosition(mint, symbol, entryPrice, sizeSol, tokenAmountRaw, entryLiquidity) {
    this.openPositions.set(mint, {
      symbol,
      entryPrice,
      peakPrice: entryPrice,
      sizeSol,                          // size SISA (SOL) — berkurang tiap scale-out
      originalSizeSol: sizeSol,         // size awal
      tokenAmountRaw,                   // token sisa (raw) buat sell
      originalTokenAmountRaw: tokenAmountRaw,
      entryLiquidity: entryLiquidity || null, // likuiditas saat beli (buat deteksi rug)
      scaleOutsTaken: [],               // level scale-out yang udah diambil
      openedAt: Date.now(),
    });
    console.log(`📈 OPEN  ${symbol} (${mint}) @ $${entryPrice} | size ${sizeSol} SOL | liq $${entryLiquidity || '?'}`);
  }

  getPosition(mint) {
    return this.openPositions.get(mint);
  }

  hasPosition(mint) {
    return this.openPositions.has(mint);
  }

  /**
   * Cek exit untuk satu posisi. marketData opsional (liquidity, momentum).
   * Return { action: 'hold'|'sell'|'partial', reason, pnlFromEntryPct, ... }
   */
  evaluateExit(mint, currentPrice, marketData = {}) {
    const pos = this.openPositions.get(mint);
    if (!pos) return null;

    if (currentPrice > pos.peakPrice) pos.peakPrice = currentPrice;

    const pnlFromEntryPct = ((currentPrice - pos.entryPrice) / pos.entryPrice) * 100;
    const dropFromPeakPct = ((pos.peakPrice - currentPrice) / pos.peakPrice) * 100;
    const E = this.config.EXIT;
    const holdMin = pos.openedAt ? (Date.now() - pos.openedAt) / 60000 : 0;
    const curLiq = marketData.liquidityUsd;
    const m5 = marketData.priceChange ? marketData.priceChange.m5 : null;
    const hold = (reason) => ({ action: 'hold', reason, pnlFromEntryPct });
    const sell = (reason) => ({ action: 'sell', reason, pnlFromEntryPct });

    // (2) LIQUIDITY EXIT — deteksi rug bertahap. Prioritas paling tinggi.
    if (E.LIQUIDITY_DROP_EXIT_PCT && pos.entryLiquidity && curLiq != null && pos.entryLiquidity > 0) {
      const liqDropPct = ((pos.entryLiquidity - curLiq) / pos.entryLiquidity) * 100;
      if (liqDropPct >= E.LIQUIDITY_DROP_EXIT_PCT) return sell('liquidity_drop');
    }

    // Hard stop loss
    if (pnlFromEntryPct <= -E.HARD_STOP_LOSS_PCT) return sell('hard_stop_loss');

    // Take-profit penuh (kalau diaktifin; default 0 = mati)
    if (E.TAKE_PROFIT_PCT && E.TAKE_PROFIT_PCT > 0 && pnlFromEntryPct >= E.TAKE_PROFIT_PCT) {
      return sell('take_profit');
    }

    // (3) MOMENTUM DECAY — keluar pas reversal tajam
    if (E.MOMENTUM_EXIT_PCT != null && m5 != null && m5 <= E.MOMENTUM_EXIT_PCT) {
      return sell('momentum_exit');
    }

    // (4) SCALE-OUT — jual sebagian di level profit tertentu (yang belum diambil)
    if (Array.isArray(E.SCALE_OUT)) {
      for (const lvl of E.SCALE_OUT) {
        if (pnlFromEntryPct >= lvl.atPct && !pos.scaleOutsTaken.includes(lvl.atPct)) {
          return { action: 'partial', reason: 'scale_out', atPct: lvl.atPct, fraction: lvl.fraction, pnlFromEntryPct };
        }
      }
    }

    // (1) TIME STOP — buang posisi nyangkut
    if (E.TIME_STOP_MINUTES && holdMin >= E.TIME_STOP_MINUTES && pnlFromEntryPct < (E.TIME_STOP_MAX_PNL_PCT ?? 9999)) {
      return sell('time_stop');
    }

    // Trailing stop
    if (dropFromPeakPct >= E.TRAILING_STOP_PCT) return sell('trailing_stop');

    return hold('holding');
  }

  // Jual sebagian posisi (scale-out). Kurangin size sisa & update daily PnL.
  applyPartialSell(mint, atPct, fraction, pnlSol) {
    const pos = this.openPositions.get(mint);
    if (!pos) return;
    const sizeSold = (pos.originalSizeSol || pos.sizeSol) * fraction;
    const tokensSold = Number(pos.originalTokenAmountRaw || pos.tokenAmountRaw || 0) * fraction;
    pos.sizeSol = Math.max(0, pos.sizeSol - sizeSold);
    pos.tokenAmountRaw = Math.max(0, Number(pos.tokenAmountRaw || 0) - tokensSold);
    pos.scaleOutsTaken.push(atPct);
    this.dailyPnlSol += pnlSol;
    console.log(`✂️  SCALE-OUT ${pos.symbol} ${(fraction * 100).toFixed(0)}% @ +${atPct}% | sisa size ${pos.sizeSol.toFixed(4)} SOL | PnL bagian ${pnlSol.toFixed(4)} SOL`);
  }

  closePosition(mint, exitPrice, reason, netPnlSol) {
    const pos = this.openPositions.get(mint);
    if (!pos) return;

    const pnlPct = ((exitPrice - pos.entryPrice) / pos.entryPrice) * 100;
    // Pakai netPnlSol dari caller (udah dipotong biaya) biar daily PnL konsisten
    // sama trade log. Kalau nggak dikasih, hitung dari size sisa (fallback).
    const pnlSol = (netPnlSol != null) ? netPnlSol : (pos.sizeSol * (pnlPct / 100));
    this.dailyPnlSol += pnlSol;

    console.log(
      `📉 CLOSE ${pos.symbol} (${mint}) @ $${exitPrice} | reason: ${reason} | ` +
      `PnL: ${pnlPct.toFixed(2)}% (${pnlSol.toFixed(4)} SOL) | daily PnL: ${this.dailyPnlSol.toFixed(4)} SOL`
    );

    this.openPositions.delete(mint);
  }

  getOpenMints() {
    return [...this.openPositions.keys()];
  }
}

module.exports = { PositionManager };
