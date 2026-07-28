/**
 * DISCOVERY -- auto-nemu token baru, jadi nggak perlu kopas mint address manual.
 *
 * Sumber: DexScreener public API (domain sama yang dipakai dataFeed.js, jadi
 * udah terbukti reachable). Dua endpoint dikombinasikan:
 *  1. token-profiles/latest -- token yang baru aja bikin profil DexScreener
 *  2. token-boosts/latest   -- token yang baru di-boost/dipromosikan
 *
 * Catatan jujur: ini BUKAN feed "token baru launch on-chain" murni kayak
 * pump.fun (yang domainnya sekarang mati/DNS error). Token yang muncul di sini
 * udah ada yang bikin profil/promosi duluan, jadi sedikit lebih "matang" --
 * tapi tetap jauh lebih awal dari token yang udah viral/trending besar.
 * Tetap difilter lagi pakai strategy.js (momentum+volume+liquidity+umur).
 *
 * Kalau endpoint ini suatu saat juga berubah/down, gejalanya sama: error di
 * console, dan discoverNewTokens() return array kosong (bot tetap jalan,
 * cuma nggak nemu kandidat baru).
 */
const axios = require('axios');

const PROFILES_API = 'https://api.dexscreener.com/token-profiles/latest/v1';
const BOOSTS_API = 'https://api.dexscreener.com/token-boosts/latest/v1';

async function fetchList(url) {
  try {
    const { data } = await axios.get(url, { timeout: 8000 });
    if (!Array.isArray(data)) return [];
    return data;
  } catch (err) {
    if (err.response) {
      console.error(`[discovery] ${url} -> HTTP ${err.response.status}`);
    } else {
      console.error(`[discovery] ${url} -> ${err.message}`);
    }
    return [];
  }
}

/**
 * Ambil daftar mint address token Solana yang baru muncul di DexScreener
 * (lewat profil baru atau boost baru).
 * @param {number} limit - batas jumlah token yang dikembalikan
 * @returns {Promise<string[]>}
 */
async function discoverNewTokens(limit = 30) {
  const [profiles, boosts] = await Promise.all([
    fetchList(PROFILES_API),
    fetchList(BOOSTS_API),
  ]);

  const combined = [...profiles, ...boosts];

  const solanaMints = combined
    .filter(item => item.chainId === 'solana' && item.tokenAddress)
    .map(item => item.tokenAddress);

  // Dedupe
  const unique = [...new Set(solanaMints)];

  return unique.slice(0, limit);
}

module.exports = { discoverNewTokens };
