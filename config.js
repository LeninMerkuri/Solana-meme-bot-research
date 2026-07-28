/**
 * CONFIG — semua parameter strategi ada di sini, biar gampang di-tune
 * tanpa ngutak-ngatik logic di file lain.
 */
require('dotenv').config();

module.exports = {
  // ---------- SAFETY ----------
  DRY_RUN: process.env.DRY_RUN !== 'false', // default TRUE, harus eksplisit "false" buat live
  RPC_URL: process.env.RPC_URL || 'https://api.mainnet-beta.solana.com',

  // ---------- MODE BOT ----------
  // RADAR_MODE = true  -> bot TIDAK beli sendiri. Dia cuma nyaring token dari
  //   scam/sampah, terus nyajiin "shortlist" ke kamu di dashboard. KAMU yang
  //   mutusin mana yang menarik (pakai mata/insting kamu). Ini make edge manusia.
  // RADAR_MODE = false -> bot beli/jual otomatis sendiri (mode lama).
  RADAR_MODE: true,

  // ---------- WATCHLIST (opsional, manual) ----------
  // Kalau DISCOVERY.ENABLED true, ini cuma jadi tambahan, bukan satu2nya sumber token.
  WATCHLIST: (process.env.WATCHLIST || '').split(',').map(s => s.trim()).filter(Boolean),

  // ---------- AUTO DISCOVERY ----------
  DISCOVERY: {
    ENABLED: process.env.DISCOVERY_ENABLED !== 'false', // default ON
    POLL_LIMIT: 30,           // ambil berapa token terbaru tiap scan
    RECHECK_COOLDOWN_MIN: 5,  // jangan re-evaluasi token yang sama dalam X menit (kurangin noise & API hits)
  },

  // ---------- MODAL & POSITION SIZING ----------
  POSITION_SIZE_SOL: parseFloat(process.env.POSITION_SIZE_SOL || '0.05'), // besar tiap entry
  MAX_OPEN_POSITIONS: parseInt(process.env.MAX_OPEN_POSITIONS || '3'),   // max posisi nyala bersamaan
  DAILY_LOSS_CAP_SOL: parseFloat(process.env.DAILY_LOSS_CAP_SOL || '0.2'), // circuit breaker harian

  // ---------- ENTRY RULES (semua harus terpenuhi / AND) ----------
  // "v2.1" — angka tengah. Lebih selektif dari v1 awal, tapi nggak se-ekstrem
  // v2 (yang bikin 0 sinyal karena kelewat ketat). Tujuannya dapet cukup trade
  // buat dievaluasi. Kolom komentar = nilai v1 (longgar) & v2 (ketat) buat patokan.
  ENTRY: {
    MIN_MOMENTUM_PCT_5M: 6,      // v1:5  v2:8   -> sedikit di atas v1
    MIN_VOLUME_USD_1H: 8000,     // v1:5k v2:20k -> minat lumayan, bukan token mati
    MIN_LIQUIDITY_USD: 15000,    // v1:10k v2:30k -> pool cukup dalam tapi nggak langka
    MIN_AGE_MINUTES: 20,         // v1:15 v2:30
    MAX_AGE_HOURS: 72,           // balik ke 72 biar pool token lebih luas
  },

  // ---------- EXIT RULES — LENGKAP (semua metode) ----------
  // Take-profit penuh MATI (let winners run). Selain trailing & hard stop,
  // ada 4 metode exit tambahan di bawah. EKSPEKTASI JUJUR: ini nambah "jaring
  // pengaman" & variasi exit, TAPI nggak bikin strategi jadi profit — masalah
  // biaya + telat + rug instan masih ada. Yang #2 (liquidity) bisa ngurangin
  // SEBAGIAN loss rug (yang bertahap), bukan semua.
  EXIT: {
    TAKE_PROFIT_PCT: 0,      // 0 = mati (let winners run). Diganti scale-out di bawah.
    TRAILING_STOP_PCT: 35,   // jual kalau turun 35% dari puncak
    HARD_STOP_LOSS_PCT: 25,  // jual kalau turun 25% dari harga beli

    // (1) TIME STOP — buang posisi "nyangkut" yang nggak gerak
    TIME_STOP_MINUTES: 45,      // kalau dipegang > 45 menit...
    TIME_STOP_MAX_PNL_PCT: 12,  // ...DAN masih di bawah +12% -> jual (dianggap nyangkut)

    // (2) LIQUIDITY EXIT — deteksi rug BERTAHAP (paling berguna lawan rug)
    LIQUIDITY_DROP_EXIT_PCT: 30, // kalau likuiditas turun 30% dari saat beli -> JUAL
                                 // (rug instan tetep lolos, tapi rug bertahap ketangkep)

    // (3) MOMENTUM DECAY EXIT — keluar pas momentum berbalik tajam
    MOMENTUM_EXIT_PCT: -18,      // kalau harga 5m turun <= -18% -> jual (reversal)

    // (4) SCALE-OUT — ambil profit bertahap, sisanya dibiarin lari
    SCALE_OUT: [
      { atPct: 40, fraction: 0.4 },   // di +40%: jual 40% posisi (kunci sebagian untung)
      { atPct: 120, fraction: 0.3 },  // di +120%: jual 30% posisi lagi
      // sisa 30% dibiarin lari, di-lock sama trailing stop
    ],
  },
  safety: {
  enabled: true,
  checkMintAuthority: true,
  checkFreezeAuthority: true,
  checkLpLocked: true,
  checkHolderConcentration: true,
  checkBundle: true,
  checkSellSim: true,
  maxTop10HolderPct: 80,
  minLpLockedPct: 50,
  maxInsiderWallets: 5,
  treatUnknownAsBlock: false,
},

  // ---------- SIMULASI BIAYA (DRY RUN) ----------
  // Tiap trade di dunia nyata kena biaya yang dry-run polos NGGAK ngitung:
  // fee swap (~0.25-1% per sisi), priority fee Solana, dan SLIPPAGE (paling
  // gede di token tipis likuiditas — harga jual nyata jauh di bawah harga
  // "tengah" DexScreener). Angka di bawah ini dipotong dari PnL tiap trade
  // PAS DRY RUN doang, biar hasilnya realistis & bisa dipercaya.
  //
  // 3% itu masih OPTIMIS buat meme coin (round-trip beli+jual). Di token yang
  // likuiditasnya kecil, biaya nyata bisa 5-10%+. Naikin angka ini buat
  // stress-test (liat strateginya tahan di kondisi mahal apa nggak).
  SIMULATED_ROUNDTRIP_COST_PCT: 3,

  // ---------- RADAR (buat MATA kamu, bukan auto-buy) ----------
  // Bot nyaring token "layak dilihat" pakai filter longgar di bawah, terus
  // nyajiin ke dashboard. KAMU yang nilai mana yang menarik pakai feeling.
  // Ini nggak beli apa-apa — cuma buang token sampah biar kamu hemat waktu.
  RADAR: {
    ENABLED: true,
    MIN_LIQUIDITY_USD: 8000,   // lebih longgar dari entry auto-buy
    MIN_VOLUME_USD_1H: 3000,
    MIN_AGE_MINUTES: 10,
    MAX_AGE_HOURS: 48,
    MAX_SHOWN: 15,             // maksimal token yang ditampilin di radar
  },

  SCAN_INTERVAL_MS: 30000, // tiap berapa lama bot scan ulang watchlist
};
