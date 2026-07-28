/**
 * TRADER — wallet loading + eksekusi swap via Jupiter Aggregator.
 * Semua transaksi asli diblokir kalau config.DRY_RUN === true.
 */
const { Connection, Keypair, VersionedTransaction } = require('@solana/web3.js');
const bs58pkg = require('bs58');
const bs58 = bs58pkg.default || bs58pkg; // kompatibel untuk bs58 v4 (CJS) maupun v5+ (ESM)
const axios = require('axios');

const JUPITER_QUOTE_API = 'https://api.jup.ag/swap/v1/quote';
const JUPITER_SWAP_API = 'https://api.jup.ag/swap/v1/swap';
const JUPITER_API_KEY = process.env.JUPITER_API_KEY;
const SOL_MINT = 'So11111111111111111111111111111111111111112';

function jupiterHeaders() {
  if (!JUPITER_API_KEY) {
    console.warn('[trader] JUPITER_API_KEY belum diisi di .env — request ke Jupiter kemungkinan ditolak.');
    return {};
  }
  return { 'x-api-key': JUPITER_API_KEY };
}

function loadWallet() {
  const pk = process.env.PRIVATE_KEY;
  if (!pk) throw new Error('PRIVATE_KEY belum di-set di .env');
  return Keypair.fromSecretKey(bs58.decode(pk));
}

async function getQuote(inputMint, outputMint, amountLamports, slippageBps = 150) {
  const { data } = await axios.get(JUPITER_QUOTE_API, {
    params: { inputMint, outputMint, amount: amountLamports, slippageBps },
    headers: jupiterHeaders(),
  });
  return data;
}

async function executeSwap(connection, wallet, quoteResponse, dryRun) {
  if (dryRun) {
    console.log('🔒 DRY_RUN — swap disimulasikan, tidak dikirim ke chain.');
    return { simulated: true, outAmount: quoteResponse.outAmount };
  }

  const { data: swapData } = await axios.post(JUPITER_SWAP_API, {
    quoteResponse,
    userPublicKey: wallet.publicKey.toString(),
    wrapAndUnwrapSol: true,
  }, {
    headers: jupiterHeaders(),
  });

  const tx = VersionedTransaction.deserialize(Buffer.from(swapData.swapTransaction, 'base64'));
  tx.sign([wallet]);

  const txid = await connection.sendRawTransaction(tx.serialize(), {
    skipPreflight: true,
    maxRetries: 2,
  });
  await connection.confirmTransaction(txid, 'confirmed');
  console.log(`✅ TX confirmed: https://solscan.io/tx/${txid}`);
  return { txid, outAmount: quoteResponse.outAmount };
}

/** Beli token pakai SOL. amountSol dalam satuan SOL (bukan lamports). */
async function buyToken(connection, wallet, tokenMint, amountSol, dryRun) {
  const amountLamports = Math.round(amountSol * 1_000_000_000);
  const quote = await getQuote(SOL_MINT, tokenMint, amountLamports);
  return executeSwap(connection, wallet, quote, dryRun);
}

/**
 * Jual token balik ke SOL. amountTokenRaw = jumlah token dalam unit terkecil (raw, sesuai decimals).
 * Di DRY_RUN, ini boleh dipanggil dengan estimasi karena tidak benar2 cek saldo on-chain.
 */
async function sellToken(connection, wallet, tokenMint, amountTokenRaw, dryRun) {
  const quote = await getQuote(tokenMint, SOL_MINT, amountTokenRaw);
  return executeSwap(connection, wallet, quote, dryRun);
}

/**
 * HONEYPOT / SELL-TAX CHECK (heuristik, bukan jaminan)
 * Simulasi: quote beli kecil -> quote jual balik token itu ke SOL.
 * Kalau nggak ada rute jual balik sama sekali = sinyal kuat honeypot.
 * Kalau rugi round-trip kelewat gede (di luar slippage+fee wajar) = sell tax
 * tinggi / liquidity tipis banget, tetap dianggap berisiko.
 *
 * PENTING: ini heuristik, bukan deteksi pasti. Token yang lolos check ini
 * TETAP bisa di-rug kemudian (developer narik liquidity belakangan), atau
 * kontrak yang cuma blokir wallet/jumlah tertentu bisa lolos simulasi kecil
 * ini. Jangan dianggap jaminan aman.
 */
async function checkRoundTrip(mint, testAmountSol = 0.01) {
  try {
    const solInLamports = Math.round(testAmountSol * 1_000_000_000);
    const buyQuote = await getQuote(SOL_MINT, mint, solInLamports);
    if (!buyQuote || !buyQuote.outAmount) {
      return { safe: false, reason: 'no_buy_route' };
    }

    const sellQuote = await getQuote(mint, SOL_MINT, buyQuote.outAmount);
    if (!sellQuote || !sellQuote.outAmount) {
      return { safe: false, reason: 'no_sell_route_possible_honeypot' };
    }

    const solOut = Number(sellQuote.outAmount);
    const roundTripLossPct = ((solInLamports - solOut) / solInLamports) * 100;

    if (roundTripLossPct > 30) {
      return { safe: false, reason: `round_trip_loss_${roundTripLossPct.toFixed(1)}pct_too_high`, roundTripLossPct };
    }

    return { safe: true, reason: 'round_trip_ok', roundTripLossPct };
  } catch (err) {
    return { safe: false, reason: `check_error: ${err.message}` };
  }
}

module.exports = { loadWallet, getQuote, executeSwap, buyToken, sellToken, checkRoundTrip, SOL_MINT };
