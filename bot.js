/**
 * MAIN BOT — loop otonom: discovery token baru + watchlist manual ->
 * analisis entry -> buy -> monitor posisi terbuka -> trailing/hard stop -> sell.
 *
 * Jalanin: node bot.js
 * Stop: Ctrl+C
 */
const { Connection, PublicKey } = require('@solana/web3.js');
const fs = require('fs');
const path = require('path');
const config = require('./config');
const { getTokenMarketData } = require('./dataFeed');
const { evaluateEntry } = require('./strategy');
const { PositionManager } = require('./positionManager');
const { loadWallet, buyToken, sellToken, checkRoundTrip } = require('./trader');
const { discoverNewTokens } = require('./discovery');
const stateWriter = require('./stateWriter');
const { checkToken } = require('./safetyCheck'); // filter rug/honeypot pre-buy

const connection = new Connection(config.RPC_URL, 'confirmed');
const positionManager = new PositionManager(config);
const CONTROL_FILE = path.join(__dirname, 'control.json');
const LOCK_FILE = path.join(__dirname, 'bot.lock');

// ---- ANTI-DOBEL: lock file biar bot nggak jalan 2x ----
function isProcessRunning(pid) {
  try {
    process.kill(pid, 0); // signal 0 = cuma cek proses ada apa nggak, nggak matiin
    return true;
  } catch (e) {
    return e.code === 'EPERM'; // EPERM = proses ada (tapi beda user); ESRCH = nggak ada
  }
}

function acquireLock() {
  if (fs.existsSync(LOCK_FILE)) {
    const existingPid = parseInt(String(fs.readFileSync(LOCK_FILE, 'utf8')).trim(), 10);
    if (existingPid && existingPid !== process.pid && isProcessRunning(existingPid)) {
      console.error(`\n❌ BOT SUDAH JALAN di proses lain (PID ${existingPid}).`);
      console.error(`   Nggak boleh jalan dobel — proses ini berhenti sendiri.`);
      console.error(`   Kalau yakin nggak ada bot lain yang jalan, hapus file "bot.lock" lalu coba lagi.\n`);
      process.exit(1);
    }
    // Lock basi (proses lama udah mati) -> timpa aja
  }
  fs.writeFileSync(LOCK_FILE, String(process.pid));
  console.log(`🔒 Lock diambil (PID ${process.pid}) — dijamin cuma 1 bot yang jalan.`);
}

function releaseLock() {
  try {
    if (fs.existsSync(LOCK_FILE)) {
      const pid = parseInt(String(fs.readFileSync(LOCK_FILE, 'utf8')).trim(), 10);
      if (pid === process.pid) fs.unlinkSync(LOCK_FILE);
    }
  } catch (e) { /* abaikan */ }
}

// Lepas lock pas bot mati (normal exit / Ctrl+C / PM2 stop)
process.on('exit', releaseLock);
process.on('SIGINT', () => { releaseLock(); process.exit(0); });
process.on('SIGTERM', () => { releaseLock(); process.exit(0); });

let tickCount = 0;

// Cooldown cache: mint -> timestamp terakhir dicek, biar nggak spam re-evaluasi
// token yang sama tiap tick (hemat API call & log nggak banjir)
const lastCheckedAt = new Map();

function log(msg) {
  console.log(`[${new Date().toLocaleTimeString('id-ID')}] ${msg}`);
}

// Kill switch + reset: dashboard nulis control.json. Bot baca tiap tick.
// { paused:true } -> stop buka posisi baru. { reset:true } -> nol-in semua statistik.
function readControl() {
  try {
    if (!fs.existsSync(CONTROL_FILE)) return { paused: false, reset: false };
    const c = JSON.parse(fs.readFileSync(CONTROL_FILE, 'utf-8'));
    return { paused: !!c.paused, reset: !!c.reset };
  } catch {
    return { paused: false, reset: false };
  }
}

function writeControl(obj) {
  try {
    fs.writeFileSync(CONTROL_FILE, JSON.stringify(obj, null, 2));
  } catch (e) {}
}

// Ambil saldo SOL wallet dari RPC (cuma sesekali biar nggak boros RPC call).
async function fetchWalletBalance(wallet) {
  try {
    const lamports = await connection.getBalance(wallet.publicKey);
    stateWriter.setWalletSol(lamports / 1_000_000_000);
  } catch (err) {
    stateWriter.recordApiError('rpc_balance', err.message);
  }
}

function isOnCooldown(mint) {
  const last = lastCheckedAt.get(mint);
  if (!last) return false;
  const minutesSince = (Date.now() - last) / 60000;
  return minutesSince < config.DISCOVERY.RECHECK_COOLDOWN_MIN;
}

async function getCandidateMints() {
  const candidates = new Set(config.WATCHLIST); // manual watchlist tetap dihormati
  let discoveredCount = 0;

  if (config.DISCOVERY.ENABLED) {
    const discovered = await discoverNewTokens(config.DISCOVERY.POLL_LIMIT);
    discovered.forEach(mint => candidates.add(mint));
    discoveredCount = discovered.length;
    log(`Discovery: ${discovered.length} token baru ditemukan dari pump.fun`);
  }

  return { candidates: [...candidates], discoveredCount };
}

async function scanForEntries(wallet) {
  const { candidates, discoveredCount } = await getCandidateMints();
  let withData = 0;
  let buySignals = 0;
  const radar = []; // token menarik buat dilihat MANUSIA (bukan auto-buy)

  for (const mint of candidates) {
    if (positionManager.hasPosition(mint)) continue;
    if (isOnCooldown(mint)) continue;

    lastCheckedAt.set(mint, Date.now());

    const marketData = await getTokenMarketData(mint);
    if (!marketData) {
      // Wajar buat token pump.fun yang belum graduate ke Raydium -> belum ada data DexScreener
      continue;
    }
    withData++;

    // RADAR: kumpulin token yang "layak dilihat" (filter longgar buat mata manusia).
    // Ini TIDAK beli apa-apa — cuma nyajiin kandidat biar kamu yang nilai.
    if (passesRadar(marketData, config)) {
      const risk = riskScore(marketData);
      radar.push({
        symbol: marketData.symbol,
        mint,
        priceUsd: marketData.priceUsd,
        m5: marketData.priceChange.m5,
        h1: marketData.priceChange.h1,
        volumeH1: marketData.volumeUsd.h1,
        liquidityUsd: marketData.liquidityUsd,
        ageMinutes: marketData.ageMinutes,
        url: marketData.pairUrl || null,
        riskRating: risk.rating,
        riskFlags: risk.flags,
      });
    }

    const { shouldBuy, reason: entryReason } = evaluateEntry(marketData, config);

    log(`SCAN ${marketData.symbol} | price $${marketData.priceUsd} | 5m ${marketData.priceChange.m5}% | vol1h $${marketData.volumeUsd.h1} | liq $${marketData.liquidityUsd} | age ${marketData.ageMinutes ? marketData.ageMinutes.toFixed(0) : '?'}m -> ${shouldBuy ? 'BUY' : 'hold'} (${entryReason})`);
    stateWriter.addScanLog(`${marketData.symbol} $${marketData.priceUsd} 5m:${marketData.priceChange.m5}% -> ${shouldBuy ? 'BUY' : 'hold'} (${entryReason})`);

    if (shouldBuy) {
      buySignals++;
      // Gate auto-buy: kalau posisi penuh / circuit breaker kena, lewati BELI-nya
      // (tapi token tetap muncul di radar buat kamu lihat manual).
      const { allowed, reason } = positionManager.canOpenNewPosition();
      if (!allowed) {
        log(`Auto-buy ${marketData.symbol} dilewati (${reason}) - tetap muncul di radar`);
        continue;
      }

      const safetyCheck = await checkRoundTrip(mint);
      if (!safetyCheck.safe) {
        log(`SKIP BUY ${marketData.symbol} - gagal safety check: ${safetyCheck.reason}`);
        if (safetyCheck.reason && safetyCheck.reason.startsWith('check_error')) {
          stateWriter.recordApiError('jupiter_quote', `${marketData.symbol}: ${safetyCheck.reason}`);
        }
        continue;
      }
      log(`Safety check OK ${marketData.symbol} - round trip loss ${safetyCheck.roundTripLossPct?.toFixed(1)}%`);

      // --- Filter rug/honeypot pre-buy (safetyCheck.js): mint & freeze authority,
      //     LP lock, konsentrasi holder, bundle/insider, simulasi jual Jupiter ---
      const rugGuard = await checkToken(mint, {
        connection,
        jupiterApiKey: config.JUPITER_API_KEY || process.env.JUPITER_API_KEY,
        rugcheckApiKey: config.RUGCHECK_API_KEY || process.env.RUGCHECK_API_KEY,
        ...(config.safety || {}),
      });
      if (!rugGuard.safe) {
        log(`SKIP BUY ${marketData.symbol} - rug filter: ${rugGuard.reasons.join(' | ')}`);
        stateWriter.addScanLog(`SKIP ${marketData.symbol}: ${rugGuard.reasons.join(' | ')}`);
        continue;
      }
      if (rugGuard.warnings.length) log(`  (warn) ${marketData.symbol}: ${rugGuard.warnings.join(' | ')}`);

      try {
        const result = await buyToken(connection, wallet, mint, config.POSITION_SIZE_SOL, config.DRY_RUN);
        positionManager.openPosition(
          mint,
          marketData.symbol,
          marketData.priceUsd,
          config.POSITION_SIZE_SOL,
          result.outAmount,
          marketData.liquidityUsd
        );
        stateWriter.addTrade('BUY', marketData.symbol, mint, marketData.priceUsd, null, null, null);
        stateWriter.updatePositions(positionManager.openPositions);
      } catch (err) {
        log(`Gagal buy ${marketData.symbol}: ${err.message}`);
        stateWriter.recordApiError('jupiter_buy', `${marketData.symbol}: ${err.message}`);
      }
    }
  }

  stateWriter.setCandidates(radar);
  stateWriter.updateDiscoveryStats({ discovered: discoveredCount, withData, buySignals });
}

// Filter RADAR — longgar, buat nyaring token yang "layak dilihat manusia".
// Bukan kriteria auto-buy. Tujuannya buang token sampah/tipis biar kamu nggak
// buang waktu, sisanya kamu yang nilai pakai feeling.
function passesRadar(md, config) {
  const r = config.RADAR;
  if (!r || !r.ENABLED) return false;
  if ((md.liquidityUsd || 0) < r.MIN_LIQUIDITY_USD) return false;
  if ((md.volumeUsd.h1 || 0) < r.MIN_VOLUME_USD_1H) return false;
  if (md.ageMinutes == null) return false;
  if (md.ageMinutes < r.MIN_AGE_MINUTES) return false;
  if (md.ageMinutes > r.MAX_AGE_HOURS * 60) return false;

  // Buang honeypot yang jelas: ada yang beli tapi NGGAK ADA yang bisa jual (1h)
  const buys = md.txns?.h1?.buys, sells = md.txns?.h1?.sells;
  if (buys != null && sells != null && buys >= 8 && sells === 0) return false;

  return true;
}

// RISK SCORE — deteksi TANDA BAHAYA (bukan deteksi "bakal booming", itu mustahil).
// Semua dari data DexScreener yang udah kita punya, jadi nggak nambah API call.
// Return { rating: 'LOW'|'CAUTION'|'HIGH', flags: [...] }.
function riskScore(md) {
  const flags = [];
  let high = false;

  const buys = md.txns?.h1?.buys, sells = md.txns?.h1?.sells;
  const liq = md.liquidityUsd || 0;
  const vol1h = md.volumeUsd?.h1 || 0;
  const fdv = md.fdv || md.marketCap || null;

  // HIGH: indikasi honeypot — banyak beli, sangat sedikit/0 jual
  if (buys != null && sells != null && buys >= 5 && sells <= 1) {
    flags.push('🚩 Hampir nggak ada transaksi jual (1h) — bisa honeypot');
    high = true;
  }
  // HIGH: likuiditas super tipis dibanding market cap -> gampang di-rug
  if (fdv && liq > 0 && (liq / fdv) < 0.02) {
    flags.push('🚩 Likuiditas sangat tipis vs market cap — rawan rug');
    high = true;
  }
  // CAUTION: likuiditas rendah absolut
  if (liq < 12000) flags.push('⚠️ Likuiditas rendah (<$12k)');
  // CAUTION: volume jauh di atas likuiditas -> bisa wash trading / pump kilat
  if (liq > 0 && vol1h / liq > 15) flags.push('⚠️ Volume jauh di atas likuiditas — bisa wash/pump cepat');
  // CAUTION: beli >> jual (tapi jual masih ada)
  if (buys != null && sells != null && sells > 1 && buys / sells > 4) {
    flags.push('⚠️ Beli jauh lebih banyak dari jual — hati-hati di puncak');
  }
  // CAUTION: udah anjlok dari puncak (post-pump)
  if (md.priceChange?.h6 != null && md.priceChange.h6 < -40) {
    flags.push('⚠️ Udah turun banyak dari 6 jam terakhir — kemungkinan post-pump');
  }
  // CAUTION: sangat baru
  if (md.ageMinutes != null && md.ageMinutes < 25) flags.push('⚠️ Token masih sangat baru');

  let rating = 'LOW';
  if (high) rating = 'HIGH';
  else if (flags.length >= 1) rating = 'CAUTION';
  return { rating, flags };
}

async function monitorOpenPositions(wallet) {
  for (const mint of positionManager.getOpenMints()) {
    const marketData = await getTokenMarketData(mint);
    if (!marketData) continue;

    // Simpan harga terkini ke posisi -> dipakai dashboard buat PnL realtime
    const posRef = positionManager.getPosition(mint);
    if (posRef) posRef.currentPrice = marketData.priceUsd;

    const exitCheck = positionManager.evaluateExit(mint, marketData.priceUsd, marketData);
    log(`HOLD ${marketData.symbol} | price $${marketData.priceUsd} | PnL ${exitCheck.pnlFromEntryPct.toFixed(2)}% -> ${exitCheck.reason}`);

    const costPct = config.DRY_RUN ? (config.SIMULATED_ROUNDTRIP_COST_PCT || 0) : 0;
    const pnlPct = exitCheck.pnlFromEntryPct - costPct;

    // --- SCALE-OUT (jual sebagian, posisi tetap terbuka) ---
    if (exitCheck.action === 'partial') {
      const pos = positionManager.getPosition(mint);
      try {
        const tokensToSell = Number(pos.originalTokenAmountRaw || pos.tokenAmountRaw || 0) * exitCheck.fraction;
        await sellToken(connection, wallet, mint, tokensToSell, config.DRY_RUN);
        const sizeSold = (pos.originalSizeSol || pos.sizeSol) * exitCheck.fraction;
        const pnlSol = sizeSold * (pnlPct / 100);
        const entryPrice = pos.entryPrice;
        const openedAt = pos.openedAt ? new Date(pos.openedAt).toISOString() : null;
        const holdMs = pos.openedAt ? (Date.now() - pos.openedAt) : null;
        positionManager.applyPartialSell(mint, exitCheck.atPct, exitCheck.fraction, pnlSol);
        stateWriter.addTrade('SELL', marketData.symbol || mint, mint, marketData.priceUsd, pnlPct, pnlSol, `scale_out_${exitCheck.atPct}`, { entryPrice, openedAt, holdMs });
        stateWriter.updatePositions(positionManager.openPositions);
        stateWriter.updateDailyPnl(positionManager.dailyPnlSol);
      } catch (err) {
        log(`Gagal scale-out ${marketData.symbol}: ${err.message}`);
        stateWriter.recordApiError('jupiter_sell', `${marketData.symbol}: ${err.message}`);
      }
      continue;
    }

    // --- EXIT PENUH ---
    if (exitCheck.action === 'sell') {
      const pos = positionManager.getPosition(mint);
      try {
        await sellToken(connection, wallet, mint, pos.tokenAmountRaw, config.DRY_RUN);
        const pnlSol = pos.sizeSol * (pnlPct / 100); // pos.sizeSol = size SISA (kalau udah scale-out)
        const holdMs = pos.openedAt ? (Date.now() - pos.openedAt) : null;
        const entryPrice = pos.entryPrice;
        const openedAt = pos.openedAt ? new Date(pos.openedAt).toISOString() : null;
        positionManager.closePosition(mint, marketData.priceUsd, exitCheck.reason, pnlSol);
        stateWriter.addTrade('SELL', marketData.symbol || mint, mint, marketData.priceUsd, pnlPct, pnlSol, exitCheck.reason, { entryPrice, openedAt, holdMs });
        stateWriter.updatePositions(positionManager.openPositions);
        stateWriter.updateDailyPnl(positionManager.dailyPnlSol);
      } catch (err) {
        log(`Gagal sell ${marketData.symbol}: ${err.message}`);
        stateWriter.recordApiError('jupiter_sell', `${marketData.symbol}: ${err.message}`);
      }
    }
  }
}

async function tick(wallet) {
  try {
    tickCount++;
    const { paused } = readControl();
    stateWriter.setPaused(paused);

    await monitorOpenPositions(wallet); // exit posisi lama tetap jalan walau paused

    if (paused) {
      log('PAUSED - stop buka posisi baru (posisi lama tetap dimonitor)');
    } else {
      await scanForEntries(wallet);
    }

    // Saldo wallet: cek di awal, lalu tiap 4 tick (~2 menit) biar hemat RPC
    if (tickCount === 1 || tickCount % 4 === 0) {
      await fetchWalletBalance(wallet);
    }

    stateWriter.updatePositions(positionManager.openPositions); // update dashboard tiap tick
    stateWriter.updateDailyPnl(positionManager.dailyPnlSol);
  } catch (err) {
    log(`Error di tick: ${err.message}`);
  }
}

async function main() {
  acquireLock(); // cegah bot jalan dobel — kalau udah ada yang jalan, berhenti di sini
  const wallet = loadWallet();
  stateWriter.init(wallet.publicKey.toString(), config.DRY_RUN ? 'DRY_RUN' : 'LIVE');
  console.log('========================================');
  console.log(`Wallet     : ${wallet.publicKey.toString()}`);
  console.log(`Mode       : ${config.DRY_RUN ? 'DRY RUN (aman)' : 'LIVE TRADING'}`);
  console.log(`Discovery  : ${config.DISCOVERY.ENABLED ? 'ON (auto dari pump.fun)' : 'OFF (watchlist manual aja)'}`);
  console.log(`Watchlist  : ${config.WATCHLIST.length} token manual`);
  console.log(`Position   : ${config.POSITION_SIZE_SOL} SOL/trade, max ${config.MAX_OPEN_POSITIONS} posisi`);
  console.log(`Daily cap  : -${config.DAILY_LOSS_CAP_SOL} SOL`);
  console.log(`Trailing   : ${config.EXIT.TRAILING_STOP_PCT}% dari peak | Hard stop: -${config.EXIT.HARD_STOP_LOSS_PCT}%`);
  console.log('========================================');

  if (!config.DRY_RUN) {
    console.log('PERINGATAN: LIVE TRADING AKTIF. Dana asli akan dipakai. Ctrl+C dalam 5 detik kalau ini bukan maksud kamu...');
    await new Promise(r => setTimeout(r, 5000));
  }

  // Loop yang AMAN: scan berikutnya cuma dijadwalin SETELAH scan sekarang
  // selesai. Ini mencegah scan numpuk/overlap yang sebelumnya bikin posisi
  // diproses & dijual 2x (trade duplikat / di live = swap dobel).
  async function loop() {
    await tick(wallet);
    setTimeout(loop, config.SCAN_INTERVAL_MS);
  }
  loop();
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
