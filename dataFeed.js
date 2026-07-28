/**
 * DATA FEED — sumber data buat strategi: harga, volume, liquidity, umur token.
 * Pakai DexScreener public API (gratis, no API key, tapi ada rate limit wajar).
 */
const axios = require('axios');

const DEXSCREENER_API = 'https://api.dexscreener.com/latest/dex/tokens';

/**
 * Ambil data pasar terkini untuk satu token mint di Solana.
 * Return null kalau token nggak ketemu / belum ada pair aktif.
 */
async function getTokenMarketData(mintAddress) {
  try {
    const { data } = await axios.get(`${DEXSCREENER_API}/${mintAddress}`, { timeout: 8000 });
    if (!data.pairs || data.pairs.length === 0) return null;

    // Ambil pair Solana dengan liquidity tertinggi (kalau token punya beberapa pool)
    const solanaPairs = data.pairs.filter(p => p.chainId === 'solana');
    if (solanaPairs.length === 0) return null;

    const pair = solanaPairs.reduce((best, p) =>
      (p.liquidity?.usd || 0) > (best.liquidity?.usd || 0) ? p : best
    );

    const ageMinutes = pair.pairCreatedAt
      ? (Date.now() - pair.pairCreatedAt) / 60000
      : null;

    return {
      mint: mintAddress,
      symbol: pair.baseToken?.symbol || '???',
      priceUsd: parseFloat(pair.priceUsd || 0),
      priceChange: {
        m5: pair.priceChange?.m5 ?? null,
        h1: pair.priceChange?.h1 ?? null,
        h6: pair.priceChange?.h6 ?? null,
        h24: pair.priceChange?.h24 ?? null,
      },
      volumeUsd: {
        h1: pair.volume?.h1 ?? 0,
        h24: pair.volume?.h24 ?? 0,
      },
      liquidityUsd: pair.liquidity?.usd ?? 0,
      fdv: pair.fdv ?? null,                  // fully diluted valuation
      marketCap: pair.marketCap ?? null,
      txns: {                                  // jumlah transaksi (buat deteksi honeypot/wash)
        h1: {
          buys: pair.txns?.h1?.buys ?? null,
          sells: pair.txns?.h1?.sells ?? null,
        },
      },
      ageMinutes,
      pairUrl: pair.url,
    };
  } catch (err) {
    console.error(`[dataFeed] Gagal fetch data ${mintAddress}: ${err.message}`);
    return null;
  }
}

module.exports = { getTokenMarketData };
