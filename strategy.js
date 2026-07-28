/**
 * STRATEGY — logic keputusan ENTRY (buy). Exit/trailing-stop ada di positionManager.js
 * karena exit butuh state posisi (entry price, peak price), bukan cuma snapshot pasar.
 *
 * Semua kondisi di bawah ini AND (harus semua terpenuhi). Gampang di-tweak: tinggal
 * ubah angkanya di config.js, atau tambah/kurangi kondisi di sini.
 */

function evaluateEntry(marketData, config) {
  if (!marketData) {
    return { shouldBuy: false, reason: 'no_market_data' };
  }

  const { ENTRY } = config;
  const reasons = [];

  // 1. Momentum check: harga harus lagi naik dalam jangka pendek
  const momentum5m = marketData.priceChange.m5;
  if (momentum5m === null || momentum5m < ENTRY.MIN_MOMENTUM_PCT_5M) {
    reasons.push(`momentum 5m (${momentum5m}%) di bawah threshold (${ENTRY.MIN_MOMENTUM_PCT_5M}%)`);
  }

  // 2. Volume check: harus ada aktivitas trading nyata, bukan token sepi
  if (marketData.volumeUsd.h1 < ENTRY.MIN_VOLUME_USD_1H) {
    reasons.push(`volume 1h ($${marketData.volumeUsd.h1}) di bawah threshold ($${ENTRY.MIN_VOLUME_USD_1H})`);
  }

  // 3. Liquidity check: pool harus cukup dalam, hindari token yang gampang dimanipulasi
  if (marketData.liquidityUsd < ENTRY.MIN_LIQUIDITY_USD) {
    reasons.push(`liquidity ($${marketData.liquidityUsd}) di bawah threshold ($${ENTRY.MIN_LIQUIDITY_USD})`);
  }

  // 4. Umur token: hindari yang baru BANGET (rug-pull risk tinggi) atau yang udah lama mati
  if (marketData.ageMinutes === null) {
    reasons.push('umur token tidak diketahui');
  } else if (marketData.ageMinutes < ENTRY.MIN_AGE_MINUTES) {
    reasons.push(`umur token (${marketData.ageMinutes.toFixed(1)}m) terlalu baru, minimal ${ENTRY.MIN_AGE_MINUTES}m`);
  } else if (marketData.ageMinutes > ENTRY.MAX_AGE_HOURS * 60) {
    reasons.push(`umur token (${(marketData.ageMinutes / 60).toFixed(1)}h) sudah lewat batas ${ENTRY.MAX_AGE_HOURS}h`);
  }

  const shouldBuy = reasons.length === 0;
  return {
    shouldBuy,
    reason: shouldBuy ? 'semua kondisi entry terpenuhi' : reasons.join('; '),
  };
}

module.exports = { evaluateEntry };
