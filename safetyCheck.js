/**
 * safetyCheck.js — FILTER PRE-BUY buat nolak token busuk SEBELUM beli.
 * =====================================================================
 * Ingat prinsip pentingnya: rug KERAS nggak bisa dikeluarin pas udah kejadian
 * (pool kosong dalam 1 tx, sell order lu nggak akan ke-fill). Jadi satu-satunya
 * pertahanan = NYARING sebelum masuk. Modul ini nggak bikin bot profit — dia
 * cuma bikin bot nolak token yang jelas-jelas jebakan.
 *
 * 6 CEK:
 *  1. Mint authority   -> RPC (definitif). Kalau masih aktif, dev bisa cetak token tak terbatas.
 *  2. Freeze authority -> RPC (definitif). Kalau masih aktif, dev bisa mbekuin wallet-mu = honeypot.
 *  3. LP locked/burned -> RugCheck. Kalau LP nggak dikunci/dibakar, dev bisa cabut likuiditas.
 *  4. Konsentrasi holder-> RugCheck (utama) / RPC (fallback kasar). Top-10 megang banyak = gampang di-dump.
 *  5. Bundle / insider  -> RugCheck. Banyak wallet terkoordinasi = launch sniper/insider.
 *  6. Simulasi jual     -> Jupiter. Cek ada rute JUAL apa nggak (nangkep token tanpa likuiditas/route).
 *
 * BATASAN JUJUR:
 *  - Cek 1,2,6 jalan sendiri tanpa RugCheck (tahan banting). Cek 3,4,5 butuh RugCheck;
 *    kalau RugCheck down / butuh key, cek itu di-skip (default: cuma warning, bot tetep jalan).
 *  - Sell-sim di sini pakai Jupiter QUOTE = nangkep token "nggak ada rute jual / likuiditas nol".
 *    Dia NGGAK nangkep honeypot yang blokir transfer di level token program (transfer hook).
 *    Buat itu, cek freeze authority (#2) + flag honeypot RugCheck yang nanggung. Versi "simulate
 *    transaksi beneran" bisa ditambah nanti kalau mau (lebih berat, butuh public key wallet).
 *  - getMint di sini buat SPL standar (pump.fun = standar). Token-2022 butuh programId khusus.
 */

'use strict';

const { Connection, PublicKey } = require('@solana/web3.js');
const { getMint } = require('@solana/spl-token');

const SOL_MINT = 'So11111111111111111111111111111111111111112';

const DEFAULTS = {
  enabled: true,

  checkMintAuthority: true,
  checkFreezeAuthority: true,
  checkLpLocked: true,
  checkHolderConcentration: true,
  checkBundle: true,
  checkSellSim: true,

  maxTop10HolderPct: 80,    // tolak kalau top-10 wallet megang lebih dari ini (%)
  minLpLockedPct: 50,       // minimal LP kekunci/kebakar (%) biar dianggap aman
  maxInsiderWallets: 5,     // tolak kalau insider/bundle terdeteksi lebih dari ini

  treatUnknownAsBlock: false, // data nggak ketemu -> blokir (true) atau lolosin + warning (false)
  requestTimeoutMs: 8000,

  // --- GANTI nama env di bawah biar cocok sama .env kamu yang udah ada ---
  rpcUrl: process.env.RPC_URL || process.env.HELIUS_RPC || process.env.SOLANA_RPC || '',
  jupiterApiKey: process.env.JUPITER_API_KEY || process.env.JUP_API_KEY || '',
  rugcheckApiKey: process.env.RUGCHECK_API_KEY || '', // opsional, tapi lebih bagus ada

  rugcheckBaseUrl: 'https://api.rugcheck.xyz',
  jupiterQuoteUrl: 'https://api.jup.ag/swap/v1/quote',
};

// ---------- util: fetch JSON + timeout ----------
async function fetchJson(url, { headers = {}, timeoutMs = 8000 } = {}) {
  if (typeof fetch === 'undefined') {
    throw new Error('fetch nggak ada — pakai Node 18+ (atau install node-fetch dan require di atas file).');
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers, signal: ctrl.signal });
    let data = null;
    try { data = await res.json(); } catch (_) { data = null; }
    return { ok: res.ok, status: res.status, data };
  } catch (e) {
    return { ok: false, status: 0, data: null, error: String((e && e.message) || e) };
  } finally {
    clearTimeout(timer);
  }
}

// ---------- CEK 1 & 2: baca mint (authority) via RPC ----------
async function readMint(connection, mintPubkey) {
  const info = await getMint(connection, mintPubkey);
  return {
    mintAuthority: info.mintAuthority ? info.mintAuthority.toBase58() : null,
    freezeAuthority: info.freezeAuthority ? info.freezeAuthority.toBase58() : null,
    decimals: info.decimals,
    supply: info.supply, // BigInt (base units)
  };
}

// ---------- CEK 6: simulasi jual via Jupiter ----------
async function sellSimulation(mint, decimals, cfg) {
  const amount = (10n ** BigInt(decimals)).toString(); // 1 token utuh sebagai probe
  const url = `${cfg.jupiterQuoteUrl}?inputMint=${mint}&outputMint=${SOL_MINT}&amount=${amount}&slippageBps=1500`;
  const headers = { Accept: 'application/json' };
  if (cfg.jupiterApiKey) headers['x-api-key'] = cfg.jupiterApiKey;
  const { ok, data, status, error } = await fetchJson(url, { headers, timeoutMs: cfg.requestTimeoutMs });
  const hasRoute = ok && data && (data.outAmount || (Array.isArray(data.routePlan) && data.routePlan.length > 0));
  if (hasRoute) return { verdict: 'sellable', status };
  const errText = String((data && (data.error || data.errorCode)) || error || '').toLowerCase();
  // Jupiter balikin 400 + "route/not found" kalau emang nggak ada jalur JUAL = sinyal beneran -> block
  if (status === 400 && /route|not.?found/.test(errText)) return { verdict: 'no_route', status, error: errText };
  // selain itu (401 auth / 429 limit / timeout / 5xx) = NGGAK PASTI -> jangan nge-block
  return { verdict: 'unknown', status, error: errText || `http ${status}` };
}

// ---------- CEK 3,4,5: RugCheck report ----------
async function rugcheckReport(mint, cfg) {
  const url = `${cfg.rugcheckBaseUrl}/v1/tokens/${mint}/report`;
  const headers = { Accept: 'application/json' };
  if (cfg.rugcheckApiKey) headers['X-API-KEY'] = cfg.rugcheckApiKey;
  const { ok, data, status, error } = await fetchJson(url, { headers, timeoutMs: cfg.requestTimeoutMs });
  if (!ok || !data) return { available: false, status, error };
  return { available: true, status, report: data };
}

function top10PctFromReport(report) {
  const holders = Array.isArray(report.topHolders) ? report.topHolders : null;
  if (!holders || holders.length === 0) return null;
  let sum = 0;
  for (const h of holders.slice(0, 10)) {
    const p = (typeof h.pct === 'number') ? h.pct
            : (typeof h.percentage === 'number') ? h.percentage : 0;
    sum += p;
  }
  if (sum > 0 && sum <= 1.0) sum *= 100; // jaga-jaga kalau RugCheck kirim fraksi bukan persen
  return sum;
}

function lpLockedPctFromReport(report) {
  let best = null;
  const markets = Array.isArray(report.markets) ? report.markets : [];
  for (const m of markets) {
    const lp = m && m.lp ? m.lp : null;
    const cands = [lp && lp.lpLockedPct, lp && lp.lockedPct, m && m.lpLockedPct]
      .filter((x) => typeof x === 'number');
    for (const c of cands) if (best === null || c > best) best = c;
  }
  return best; // null kalau nggak kebaca
}

// fallback konsentrasi holder via RPC (KASAR: masih ngitung pool LP sbg holder)
async function top10PctFromRpc(connection, mintPubkey, supplyBigInt) {
  const res = await connection.getTokenLargestAccounts(mintPubkey);
  const vals = (res && res.value) ? res.value : [];
  if (vals.length === 0 || !supplyBigInt || supplyBigInt === 0n) return null;
  let sumRaw = 0n;
  for (const a of vals.slice(0, 10)) {
    try { sumRaw += BigInt(a.amount); } catch (_) {}
  }
  return Number((sumRaw * 10000n) / supplyBigInt) / 100; // persen
}

/**
 * checkToken(mint, opts)
 * @returns {Promise<{mint:string, safe:boolean, reasons:string[], warnings:string[], details:object}>}
 * safe=false artinya JANGAN beli. reasons = alasan hard-fail. warnings = catatan non-blocking.
 */
async function checkToken(mint, opts = {}) {
  // buang key yg undefined biar nggak nimpa default (mis. fallback env) — penting!
  const cleanOpts = Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined));
  const cfg = { ...DEFAULTS, ...cleanOpts };
  const reasons = [];
  const warnings = [];
  const details = {};
  let safe = true;

  if (!cfg.enabled) return { mint, safe: true, reasons: [], warnings: ['safety check dimatiin'], details };

  let mintPubkey;
  try {
    mintPubkey = new PublicKey(mint);
  } catch (_) {
    return { mint, safe: false, reasons: ['mint address nggak valid'], warnings, details };
  }

  const connection = cfg.connection || (cfg.rpcUrl ? new Connection(cfg.rpcUrl, 'confirmed') : null);
  if (!connection) warnings.push('RPC kosong — set RPC_URL di .env atau lempar { connection } ke opts');

  // ---- CEK 1 & 2 ----
  let mintData = null;
  if (connection) {
    try {
      mintData = await readMint(connection, mintPubkey);
      details.mintAuthority = mintData.mintAuthority;
      details.freezeAuthority = mintData.freezeAuthority;
      details.decimals = mintData.decimals;

      if (cfg.checkMintAuthority && mintData.mintAuthority) {
        safe = false;
        reasons.push(`mint authority masih aktif (${mintData.mintAuthority.slice(0, 4)}..) — dev bisa cetak token tak terbatas`);
      }
      if (cfg.checkFreezeAuthority && mintData.freezeAuthority) {
        safe = false;
        reasons.push(`freeze authority masih aktif (${mintData.freezeAuthority.slice(0, 4)}..) — dev bisa mbekuin wallet-mu (honeypot)`);
      }
    } catch (e) {
      warnings.push(`gagal baca mint account: ${String((e && e.message) || e)}`);
      if (cfg.treatUnknownAsBlock) { safe = false; reasons.push('nggak bisa verifikasi authority'); }
    }
  } else if (cfg.treatUnknownAsBlock) {
    safe = false; reasons.push('nggak ada RPC buat cek authority');
  }

  const decimals = (mintData && typeof mintData.decimals === 'number') ? mintData.decimals : 6;

  // ---- jalanin RugCheck + sell-sim paralel ----
  const needRugcheck = cfg.checkLpLocked || cfg.checkHolderConcentration || cfg.checkBundle;
  const [rcSettled, sellSettled] = await Promise.allSettled([
    needRugcheck ? rugcheckReport(mint, cfg) : Promise.resolve({ available: false, skipped: true }),
    cfg.checkSellSim ? sellSimulation(mint, decimals, cfg) : Promise.resolve({ sellable: true, skipped: true }),
  ]);

  // ---- CEK 6 ----
  if (cfg.checkSellSim) {
    const sell = sellSettled.status === 'fulfilled' ? sellSettled.value : { verdict: 'unknown', error: 'sim gagal jalan' };
    if (!sell.skipped) {
      details.sellVerdict = sell.verdict;
      if (sell.verdict === 'no_route') {
        safe = false;
        reasons.push('nggak ada rute JUAL di Jupiter — kemungkinan honeypot / likuiditas nol');
      } else if (sell.verdict === 'unknown') {
        warnings.push(`sell-sim nggak pasti (${sell.error}) — nggak nge-block. Kalau muncul terus, cek Jupiter API key.`);
        if (cfg.treatUnknownAsBlock) { safe = false; reasons.push('sell-sim nggak bisa dipastikan'); }
      }
    }
  }

  // ---- CEK 3,4,5 ----
  const rc = rcSettled.status === 'fulfilled' ? rcSettled.value : { available: false, error: 'rugcheck error' };
  details.rugcheckAvailable = !!rc.available;

  if (rc.available && rc.report) {
    const report = rc.report;

    if (report.rugged === true) {
      safe = false;
      reasons.push('RugCheck: token ini UDAH ditandai RUGGED');
    }

    const dangers = Array.isArray(report.risks)
      ? report.risks.filter((r) => r && r.level === 'danger').map((r) => r.name)
      : [];
    if (dangers.length) details.rugcheckDangers = dangers;
    if (typeof report.score === 'number') details.rugcheckScore = report.score;

    // CEK 4
    if (cfg.checkHolderConcentration) {
      const top10 = top10PctFromReport(report);
      if (typeof top10 === 'number') {
        details.top10HolderPct = Math.round(top10 * 100) / 100;
        if (top10 > cfg.maxTop10HolderPct) {
          safe = false;
          reasons.push(`top-10 holder megang ${details.top10HolderPct}% (batas ${cfg.maxTop10HolderPct}%) — gampang di-dump`);
        }
      } else {
        warnings.push('data holder RugCheck kosong');
      }
    }

    // CEK 3
    if (cfg.checkLpLocked) {
      const lpPct = lpLockedPctFromReport(report);
      if (typeof lpPct === 'number') {
        details.lpLockedPct = Math.round(lpPct * 100) / 100;
        if (lpPct < cfg.minLpLockedPct) {
          safe = false;
          reasons.push(`LP cuma ${details.lpLockedPct}% kekunci/kebakar (min ${cfg.minLpLockedPct}%) — dev bisa cabut likuiditas`);
        }
      } else {
        warnings.push('status LP lock nggak kebaca dari RugCheck');
        if (cfg.treatUnknownAsBlock) { safe = false; reasons.push('status LP lock nggak diketahui'); }
      }
    }

    // CEK 5
    if (cfg.checkBundle) {
      const insiders = (typeof report.graphInsidersDetected === 'number') ? report.graphInsidersDetected : null;
      const insiderHolders = Array.isArray(report.topHolders)
        ? report.topHolders.filter((h) => h && h.insider === true).length : 0;
      const insiderCount = (insiders !== null) ? insiders : insiderHolders;
      details.insidersDetected = insiderCount;
      if (insiderCount > cfg.maxInsiderWallets) {
        safe = false;
        reasons.push(`${insiderCount} wallet insider/bundle kedeteksi (batas ${cfg.maxInsiderWallets}) — launch terkoordinasi`);
      }
    }
  } else if (!rc.skipped) {
    warnings.push(`RugCheck nggak kejawab (status ${rc.status || '?'}${rc.error ? ', ' + rc.error : ''}) — cek 3/4/5 di-skip. Ambil RUGCHECK_API_KEY gratis di rugcheck.xyz biar aktif.`);
    if (cfg.treatUnknownAsBlock) { safe = false; reasons.push('RugCheck nggak tersedia (LP/holder/bundle nggak kecek)'); }

    // fallback holder concentration via RPC (kasar -> cuma warning, nggak nge-block)
    if (cfg.checkHolderConcentration && connection && mintData && mintData.supply) {
      try {
        const top10 = await top10PctFromRpc(connection, mintPubkey, mintData.supply);
        if (typeof top10 === 'number') {
          details.top10HolderPct = Math.round(top10 * 100) / 100;
          details.top10Source = 'rpc (kasar, termasuk pool LP)';
          if (top10 > cfg.maxTop10HolderPct) {
            warnings.push(`top-10 (kasar) ${details.top10HolderPct}% > ${cfg.maxTop10HolderPct}% — tapi angka RPC termasuk pool LP, jadi cuma warning`);
          }
        }
      } catch (e) {
        warnings.push('fallback holder RPC gagal: ' + String((e && e.message) || e));
      }
    }
  }

  return { mint, safe, reasons, warnings, details };
}

module.exports = { checkToken, DEFAULTS };

/* ------------------------------------------------------------------
   CONTOH PAKAI (di bot.js, PAS udah dapet sinyal BUY, SEBELUM beli):

   const { checkToken } = require('./safetyCheck');

   const safety = await checkToken(candidate.mint, {
     connection,                                  // Connection yg udah ada di bot-mu
     jupiterApiKey: process.env.JUPITER_API_KEY,  // samain sama yg dipakai trader.js
     rugcheckApiKey: process.env.RUGCHECK_API_KEY,
     ...config.safety,                            // ambil threshold dari config.js
   });

   if (!safety.safe) {
     console.log(`SKIP ${candidate.symbol}: ${safety.reasons.join(' | ')}`);
     continue; // JANGAN beli
   }
   if (safety.warnings.length) console.log('  (warn)', safety.warnings.join(' | '));
   // ... lanjut trader.buy(...)
------------------------------------------------------------------- */
