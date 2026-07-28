/**
 * DASHBOARD SERVER — web server kecil yang serve dashboard bot.
 * Jalanin: node dashboard.js
 * Buka browser: http://localhost:3000
 *
 * Bisa jalan bareng bot (bot.js) sekaligus, nggak perlu stop bot dulu.
 */
const express = require('express');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json());
const PORT = process.env.DASHBOARD_PORT || 3000;
const STATE_FILE = path.join(__dirname, 'state.json');
const TRADE_LOG = path.join(__dirname, 'trades.jsonl');
const CONTROL_FILE = path.join(__dirname, 'control.json');

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8'));
  } catch {
    return null;
  }
}

function readTradeLog() {
  try {
    if (!fs.existsSync(TRADE_LOG)) return [];
    return fs.readFileSync(TRADE_LOG, 'utf-8')
      .split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  } catch { return []; }
}

function computeAnalytics() {
  const trades = readTradeLog(); // kronologis: lama -> baru
  const n = trades.length;
  if (n === 0) return { empty: true };

  const wins = trades.filter(t => (t.pnlPct ?? 0) >= 0);
  const losses = trades.filter(t => (t.pnlPct ?? 0) < 0);

  const sum = arr => arr.reduce((a, b) => a + b, 0);
  const mean = arr => arr.length ? sum(arr) / arr.length : 0;

  const avgWinPct = mean(wins.map(t => t.pnlPct || 0));
  const avgLossPct = mean(losses.map(t => t.pnlPct || 0));

  const pnlSols = trades.map(t => t.pnlSol || 0);
  const totalPnlSol = sum(pnlSols);
  const grossProfit = sum(pnlSols.filter(x => x > 0));
  const grossLoss = Math.abs(sum(pnlSols.filter(x => x < 0)));
  const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : (grossProfit > 0 ? Infinity : 0);
  const expectancySol = totalPnlSol / n;

  // Best & worst trade (by %)
  let best = trades[0], worst = trades[0];
  for (const t of trades) {
    if ((t.pnlPct ?? -Infinity) > (best.pnlPct ?? -Infinity)) best = t;
    if ((t.pnlPct ?? Infinity) < (worst.pnlPct ?? Infinity)) worst = t;
  }

  // Per-token aggregation
  const tokenMap = {};
  for (const t of trades) {
    const k = t.symbol || t.mint || '???';
    if (!tokenMap[k]) tokenMap[k] = { symbol: k, count: 0, wins: 0, totalPnlSol: 0 };
    tokenMap[k].count++;
    if ((t.pnlPct ?? 0) >= 0) tokenMap[k].wins++;
    tokenMap[k].totalPnlSol += (t.pnlSol || 0);
  }
  const perToken = Object.values(tokenMap).map(x => ({
    ...x,
    winRate: x.count ? Math.round(x.wins / x.count * 100) : 0,
  }));
  const mostTraded = [...perToken].sort((a, b) => b.count - a.count).slice(0, 8);
  const worstTokens = [...perToken].sort((a, b) => a.totalPnlSol - b.totalPnlSol).slice(0, 5);

  // Equity curve (cumulative pnl SOL) + max drawdown
  const equity = [];
  let running = 0, peak = 0, maxDrawdown = 0;
  for (const x of pnlSols) {
    running += x;
    equity.push(running);
    if (running > peak) peak = running;
    const dd = peak - running;
    if (dd > maxDrawdown) maxDrawdown = dd;
  }

  // Current streak (dari trade terbaru ke belakang)
  let currentStreak = 0, streakType = null;
  for (let i = trades.length - 1; i >= 0; i--) {
    const isWin = (trades[i].pnlPct ?? 0) >= 0;
    if (streakType === null) { streakType = isWin ? 'win' : 'loss'; currentStreak = 1; }
    else if ((streakType === 'win') === isWin) currentStreak++;
    else break;
  }

  // Hold time (menit), cuma dari trade yang punya holdMs
  const holds = trades.filter(t => t.holdMs != null).map(t => t.holdMs / 60000);
  const avgHoldMin = holds.length ? mean(holds) : null;

  // Profit per jam (jam lokal mesin dashboard, dari closedAt)
  const byHour = Array.from({ length: 24 }, (_, h) => ({ hour: h, count: 0, wins: 0, pnlSol: 0 }));
  for (const t of trades) {
    if (!t.closedAt) continue;
    const h = new Date(t.closedAt).getHours();
    if (h < 0 || h > 23) continue;
    byHour[h].count++;
    if ((t.pnlPct ?? 0) >= 0) byHour[h].wins++;
    byHour[h].pnlSol += (t.pnlSol || 0);
  }
  let bestHour = null, worstHour = null;
  for (const b of byHour) {
    if (b.count === 0) continue;
    if (bestHour === null || b.pnlSol > byHour[bestHour].pnlSol) bestHour = b.hour;
    if (worstHour === null || b.pnlSol < byHour[worstHour].pnlSol) worstHour = b.hour;
  }

  // Semua token (buat heatmap), urut paling sering, cap 40
  const allTokens = [...perToken].sort((a, b) => b.count - a.count).slice(0, 40);

  return {
    empty: false,
    n, winCount: wins.length, lossCount: losses.length,
    winRate: Math.round(wins.length / n * 100),
    avgWinPct, avgLossPct,
    totalPnlSol, grossProfit, grossLoss,
    profitFactor: profitFactor === Infinity ? null : profitFactor,
    expectancySol,
    best: { symbol: best.symbol, pnlPct: best.pnlPct },
    worst: { symbol: worst.symbol, pnlPct: worst.pnlPct },
    mostTraded, worstTokens, allTokens,
    equity, maxDrawdown,
    currentStreak, streakType,
    avgHoldMin,
    byHour, bestHour, worstHour,
  };
}

// API endpoint — polling tiap beberapa detik dari frontend
app.get('/api/state', (req, res) => {
  const state = readState();
  if (!state) return res.json({ error: 'Bot belum jalan atau state.json belum dibuat' });
  res.json(state);
});

app.get('/api/analytics', (req, res) => {
  res.json(computeAnalytics());
});

// Kill switch: baca & set status pause. Bot baca control.json tiap tick.
app.get('/api/control', (req, res) => {
  try {
    if (!fs.existsSync(CONTROL_FILE)) return res.json({ paused: false });
    res.json(JSON.parse(fs.readFileSync(CONTROL_FILE, 'utf-8')));
  } catch { res.json({ paused: false }); }
});

app.post('/api/control', (req, res) => {
  const paused = !!(req.body && req.body.paused);
  try {
    fs.writeFileSync(CONTROL_FILE, JSON.stringify({ paused }, null, 2));
    res.json({ ok: true, paused });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Export semua trade ke CSV (buat dibuka di Excel)
app.get('/api/export.csv', (req, res) => {
  const trades = readTradeLog();
  const headers = ['closedAt', 'symbol', 'mint', 'entryPrice', 'exitPrice', 'pnlPct', 'pnlSol', 'reason', 'holdMs'];
  const esc = v => {
    if (v == null) return '';
    const s = String(v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const rows = trades.map(t => headers.map(h => esc(t[h])).join(','));
  const csv = headers.join(',') + '\n' + rows.join('\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="meme-bot-trades.csv"');
  res.send(csv);
});

// Dashboard HTML
app.get('/', (req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Meme Bot Dashboard</title>
<style>
  @import url('https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@400;500;600;700&family=Space+Mono:wght@400;700&display=swap');

  :root {
    --bg: #0a0a0f;
    --surface: #12121a;
    --surface2: #1a1a26;
    --border: #2a2a3d;
    --green: #00ff88;
    --red: #ff4466;
    --blue: #4488ff;
    --yellow: #ffcc00;
    --text: #e0e0f0;
    --muted: #6666aa;
  }

  * { box-sizing: border-box; margin: 0; padding: 0; }

  body {
    background: var(--bg);
    color: var(--text);
    font-family: 'Space Grotesk', sans-serif;
    min-height: 100vh;
    padding: 24px;
  }

  .mono { font-family: 'Space Mono', monospace; }

  header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 28px;
    padding-bottom: 16px;
    border-bottom: 1px solid var(--border);
  }

  .logo {
    font-size: 20px;
    font-weight: 700;
    letter-spacing: -0.5px;
  }

  .logo span { color: var(--green); }

  .status-badge {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 13px;
    font-weight: 600;
    padding: 6px 14px;
    border-radius: 20px;
    background: var(--surface2);
    border: 1px solid var(--border);
  }

  .dot {
    width: 8px; height: 8px;
    border-radius: 50%;
    background: var(--green);
    animation: pulse 2s infinite;
  }

  .dot.offline { background: var(--red); animation: none; }

  @keyframes pulse {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.3; }
  }

  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
    gap: 12px;
    margin-bottom: 24px;
  }

  .card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 18px;
  }

  .card-label {
    font-size: 11px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 1px;
    color: var(--muted);
    margin-bottom: 8px;
  }

  .card-value {
    font-size: 26px;
    font-weight: 700;
    font-family: 'Space Mono', monospace;
  }

  .card-value.green { color: var(--green); }
  .card-value.red { color: var(--red); }
  .card-value.blue { color: var(--blue); }
  .card-value.yellow { color: var(--yellow); }

  .card-sub {
    font-size: 12px;
    color: var(--muted);
    margin-top: 4px;
  }

  .section-title {
    font-size: 13px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 1px;
    color: var(--muted);
    margin-bottom: 12px;
  }

  .two-col {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 16px;
    margin-bottom: 24px;
  }

  @media (max-width: 700px) { .two-col { grid-template-columns: 1fr; } }

  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 13px;
  }

  th {
    text-align: left;
    padding: 8px 12px;
    font-size: 11px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.8px;
    color: var(--muted);
    border-bottom: 1px solid var(--border);
  }

  td {
    padding: 10px 12px;
    border-bottom: 1px solid var(--border);
    font-family: 'Space Mono', monospace;
    font-size: 12px;
  }

  tr:last-child td { border-bottom: none; }
  tr:hover td { background: var(--surface2); }

  .badge {
    display: inline-block;
    padding: 2px 8px;
    border-radius: 4px;
    font-size: 11px;
    font-weight: 700;
  }

  .badge.buy { background: rgba(0,255,136,0.15); color: var(--green); }
  .badge.sell-win { background: rgba(0,255,136,0.15); color: var(--green); }
  .badge.sell-loss { background: rgba(255,68,102,0.15); color: var(--red); }
  .badge.holding { background: rgba(68,136,255,0.15); color: var(--blue); }

  .empty {
    text-align: center;
    padding: 32px;
    color: var(--muted);
    font-size: 13px;
  }

  .wallet-addr {
    font-family: 'Space Mono', monospace;
    font-size: 12px;
    color: var(--muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 300px;
  }

  .mode-live {
    color: var(--red);
    font-weight: 700;
  }

  .mode-dry {
    color: var(--yellow);
    font-weight: 700;
  }

  .log-box {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 16px;
    max-height: 280px;
    overflow-y: auto;
    margin-bottom: 24px;
  }

  .log-line {
    font-family: 'Space Mono', monospace;
    font-size: 11px;
    color: var(--muted);
    padding: 3px 0;
    border-bottom: 1px solid rgba(255,255,255,0.03);
    line-height: 1.5;
  }

  .log-line .time { color: var(--border); margin-right: 8px; }
  .log-line.buy { color: var(--green); }
  .log-line.sell { color: var(--red); }

  .last-update {
    text-align: right;
    font-size: 11px;
    color: var(--muted);
    margin-top: 16px;
    font-family: 'Space Mono', monospace;
  }

  #toast-wrap {
    position: fixed;
    bottom: 20px;
    right: 20px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    z-index: 9999;
  }
  .toast {
    background: var(--surface2);
    border: 1px solid var(--border);
    border-left: 3px solid var(--blue);
    border-radius: 10px;
    padding: 12px 16px;
    min-width: 220px;
    font-size: 13px;
    box-shadow: 0 8px 24px rgba(0,0,0,0.4);
    animation: slidein 0.25s ease;
  }
  .toast.win { border-left-color: var(--green); }
  .toast.loss { border-left-color: var(--red); }
  .toast .t-title { font-weight: 700; margin-bottom: 2px; }
  .toast .t-sub { color: var(--muted); font-size: 11px; font-family: 'Space Mono', monospace; }
  @keyframes slidein { from { transform: translateX(40px); opacity: 0; } to { transform: translateX(0); opacity: 1; } }

  .heatcell {
    border-radius: 8px;
    padding: 10px;
    text-align: center;
    border: 1px solid var(--border);
  }
  .heatcell .hc-sym { font-size: 12px; font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .heatcell .hc-sub { font-size: 10px; font-family: 'Space Mono', monospace; opacity: 0.8; margin-top: 2px; }
</style>
</head>
<body>

<header>
  <div class="logo">meme<span>bot</span></div>
  <div style="display:flex;align-items:center;gap:12px">
    <button id="kill-btn" onclick="togglePause()" style="background:var(--surface2);border:1px solid var(--border);color:var(--text);border-radius:20px;padding:6px 14px;cursor:pointer;font-size:13px;font-weight:600;font-family:inherit">⏸️ Pause</button>
    <div class="wallet-addr" id="wallet">–</div>
    <div class="status-badge">
      <div class="dot" id="status-dot"></div>
      <span id="status-text">Connecting...</span>
    </div>
  </div>
</header>

<div class="grid">
  <div class="card">
    <div class="card-label">Mode</div>
    <div class="card-value" id="mode" style="font-size:18px">–</div>
  </div>
  <div class="card">
    <div class="card-label">Daily PnL</div>
    <div class="card-value" id="daily-pnl">0.0000</div>
    <div class="card-sub">SOL</div>
  </div>
  <div class="card">
    <div class="card-label">Open Positions</div>
    <div class="card-value blue" id="open-pos">0</div>
    <div class="card-sub">max 3</div>
  </div>
  <div class="card">
    <div class="card-label">Total Trades</div>
    <div class="card-value" id="total-trades">0</div>
  </div>
  <div class="card">
    <div class="card-label">Win / Loss</div>
    <div class="card-value" id="winloss">0 / 0</div>
    <div class="card-sub" id="winrate">–</div>
  </div>
  <div class="card">
    <div class="card-label">Wallet SOL</div>
    <div class="card-value" id="wallet-sol" style="font-size:20px">–</div>
    <div class="card-sub">saldo on-chain</div>
  </div>
  <div class="card">
    <div class="card-label">Uptime</div>
    <div class="card-value" id="uptime" style="font-size:20px">–</div>
    <div class="card-sub">sejak start terakhir</div>
  </div>
</div>

<div class="card" style="margin-bottom:24px;display:flex;flex-wrap:wrap;gap:24px;align-items:center;font-size:13px">
  <div><span style="color:var(--muted)">Discovery terakhir:</span> <b id="disc-found">–</b> ditemukan · <b id="disc-data">–</b> ada data · <b id="disc-signal" style="color:var(--green)">–</b> sinyal BUY</div>
  <div style="margin-left:auto"><span style="color:var(--muted)">API error:</span> <b id="api-errcount" style="color:var(--yellow)">0</b> total <span id="api-errlast" style="color:var(--muted)"></span></div>
</div>

<div class="two-col">
  <div>
    <div class="section-title" style="display:flex;align-items:center;justify-content:space-between">
  <span>📡 Radar — Token Menarik <span style="color:var(--muted);font-weight:400;font-size:12px">(bot nyaring, KAMU yang nilai)</span></span>
  <span id="radar-count" style="color:var(--muted);font-size:12px"></span>
</div>
<div class="card" style="padding:0;overflow:hidden;margin-bottom:24px">
  <table>
    <thead>
      <tr>
        <th>Token</th>
        <th>Harga</th>
        <th>5m</th>
        <th>1h</th>
        <th>Vol 1h</th>
        <th>Liquidity</th>
        <th>Umur</th>
        <th>Risk</th>
        <th>Lihat</th>
      </tr>
    </thead>
    <tbody id="radar-body">
      <tr><td colspan="9" class="empty">Belum ada kandidat — bot lagi nyaring...</td></tr>
    </tbody>
  </table>
</div>

<div class="section-title">Posisi Aktif</div>
    <div class="card" style="padding:0;overflow:hidden">
      <table>
        <thead>
          <tr>
            <th>Token</th>
            <th>Entry</th>
            <th>Now</th>
            <th>PnL</th>
            <th>Peak</th>
            <th>Size</th>
            <th>Nilai</th>
          </tr>
        </thead>
        <tbody id="positions-body">
          <tr><td colspan="7" class="empty">Belum ada posisi terbuka</td></tr>
        </tbody>
      </table>
    </div>
  </div>

  <div>
    <div class="section-title">Trade Terakhir</div>
    <div class="card" style="padding:0;overflow:hidden">
      <table>
        <thead>
          <tr>
            <th>Token</th>
            <th>Type</th>
            <th>PnL</th>
            <th>Reason</th>
          </tr>
        </thead>
        <tbody id="trades-body">
          <tr><td colspan="4" class="empty">Belum ada trade</td></tr>
        </tbody>
      </table>
    </div>
  </div>
</div>

<div class="section-title" style="display:flex;align-items:center;justify-content:space-between">
  <span>Analytics</span>
  <span style="display:flex;gap:8px">
    <button id="mute-btn" onclick="toggleMute()" style="background:var(--surface2);border:1px solid var(--border);color:var(--muted);border-radius:6px;padding:4px 10px;cursor:pointer;font-size:12px;font-family:inherit">🔔 Notif: ON</button>
    <a href="/api/export.csv" style="background:var(--surface2);border:1px solid var(--border);color:var(--text);border-radius:6px;padding:4px 10px;font-size:12px;text-decoration:none;font-family:inherit">⬇️ Export CSV</a>
  </span>
</div>
<div id="analytics-empty" class="card" style="margin-bottom:24px;display:none">
  <div class="empty">Belum cukup data trade buat analytics. Biarin bot jalan dulu.</div>
</div>

<div id="analytics-wrap" style="display:none">
  <div class="grid">
    <div class="card">
      <div class="card-label">Total PnL (semua)</div>
      <div class="card-value" id="a-totalpnl">–</div>
      <div class="card-sub">SOL · <span id="a-ntrades">0</span> trade</div>
    </div>
    <div class="card">
      <div class="card-label">Avg Win</div>
      <div class="card-value green" id="a-avgwin">–</div>
    </div>
    <div class="card">
      <div class="card-label">Avg Loss</div>
      <div class="card-value red" id="a-avgloss">–</div>
    </div>
    <div class="card">
      <div class="card-label">Profit Factor</div>
      <div class="card-value" id="a-pf">–</div>
      <div class="card-sub">gross profit ÷ gross loss</div>
    </div>
    <div class="card">
      <div class="card-label">Expectancy</div>
      <div class="card-value" id="a-exp">–</div>
      <div class="card-sub">SOL / trade</div>
    </div>
    <div class="card">
      <div class="card-label">Max Drawdown</div>
      <div class="card-value red" id="a-dd">–</div>
      <div class="card-sub">SOL</div>
    </div>
    <div class="card">
      <div class="card-label">Streak Sekarang</div>
      <div class="card-value" id="a-streak">–</div>
    </div>
    <div class="card">
      <div class="card-label">Avg Hold Time</div>
      <div class="card-value" id="a-hold" style="font-size:20px">–</div>
    </div>
  </div>

  <div class="section-title">Equity Curve (cumulative PnL)</div>
  <div class="card" style="margin-bottom:24px">
    <div id="equity-chart" style="width:100%;height:200px"></div>
  </div>

  <div class="two-col">
    <div>
      <div class="section-title" style="display:flex;justify-content:space-between">
        <span>Best & Worst Trade</span>
      </div>
      <div class="card" style="padding:0;overflow:hidden">
        <table>
          <thead><tr><th>Token</th><th>PnL %</th><th>Tipe</th></tr></thead>
          <tbody id="bestworst-body"></tbody>
        </table>
      </div>
      <div class="section-title" style="margin-top:20px">Token Paling Rugi (total)</div>
      <div class="card" style="padding:0;overflow:hidden">
        <table>
          <thead><tr><th>Token</th><th>Total PnL</th><th>Trade</th></tr></thead>
          <tbody id="worsttoken-body"></tbody>
        </table>
      </div>
    </div>
    <div>
      <div class="section-title">Per-Token (paling sering di-trade)</div>
      <div class="card" style="padding:0;overflow:hidden">
        <table>
          <thead><tr><th>Token</th><th>Trade</th><th>Winrate</th><th>Total PnL</th></tr></thead>
          <tbody id="pertoken-body"></tbody>
        </table>
      </div>
    </div>
  </div>

  <div class="section-title" style="margin-top:8px">Profit per Jam <span id="besthour-note" style="color:var(--muted);font-weight:400;font-size:12px"></span></div>
  <div class="card" style="margin-bottom:24px">
    <div id="hour-chart" style="display:flex;align-items:flex-end;gap:3px;height:120px"></div>
    <div style="display:flex;justify-content:space-between;font-size:10px;color:var(--muted);margin-top:6px;font-family:'Space Mono',monospace">
      <span>00:00</span><span>06:00</span><span>12:00</span><span>18:00</span><span>23:00</span>
    </div>
  </div>

  <div class="section-title">Token Heatmap <span style="color:var(--muted);font-weight:400;font-size:12px">(warna = total PnL per token)</span></div>
  <div class="card" style="margin-bottom:24px">
    <div id="heatmap" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(90px,1fr));gap:8px"></div>
  </div>
</div>

<div class="section-title" style="display:flex;align-items:center;justify-content:space-between">
  <span>Scan Log</span>
  <button id="toggle-log" onclick="toggleLog()" style="background:var(--surface2);border:1px solid var(--border);color:var(--muted);border-radius:6px;padding:4px 10px;cursor:pointer;font-size:12px;display:flex;align-items:center;gap:6px;font-family:inherit">
    <span id="eye-icon">👁️</span>
    <span id="toggle-text">Sembunyikan</span>
  </button>
</div>
<div class="log-box" id="scan-log"></div>

<div class="last-update">Last update: <span id="last-update">–</span></div>

<div id="toast-wrap"></div>

<script>
  function fmt(v, d=4) { return Number(v).toFixed(d); }

  // ---- Notifikasi trade baru ----
  let notifMuted = false;
  let lastTradeKey = null; // buat deteksi trade baru
  let notifReady = false;  // skip notif pas load pertama

  function toggleMute() {
    notifMuted = !notifMuted;
    document.getElementById('mute-btn').textContent = notifMuted ? '🔕 Notif: OFF' : '🔔 Notif: ON';
  }

  function beep() {
    if (notifMuted) return;
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.connect(g); g.connect(ctx.destination);
      o.frequency.value = 660; g.gain.value = 0.05;
      o.start(); o.stop(ctx.currentTime + 0.15);
    } catch (e) {}
  }

  function showToast(trade) {
    if (notifMuted) return;
    const wrap = document.getElementById('toast-wrap');
    const isSell = trade.type === 'SELL';
    const isWin = (trade.pnlPct ?? 0) >= 0;
    const cls = isSell ? (isWin ? 'win' : 'loss') : '';
    const pnlStr = trade.pnlPct != null ? ((isWin ? '+' : '') + fmt(trade.pnlPct, 2) + '%') : '';
    const div = document.createElement('div');
    div.className = 'toast ' + cls;
    div.innerHTML = \`<div class="t-title">\${trade.type === 'BUY' ? '🟢 BUY' : (isWin ? '✅ SELL' : '🔴 SELL')} \${trade.symbol}</div>
      <div class="t-sub">\${trade.type === 'BUY' ? ('@ $' + fmt(trade.price, 8)) : (pnlStr + ' · ' + (trade.reason || ''))}</div>\`;
    wrap.appendChild(div);
    setTimeout(() => { div.style.transition = 'opacity 0.4s'; div.style.opacity = '0'; setTimeout(() => div.remove(), 400); }, 5000);
  }

  function checkNewTrade(state) {
    const latest = (state.recentTrades && state.recentTrades[0]) ? state.recentTrades[0] : null;
    if (!latest) return;
    const key = latest.type + '|' + latest.symbol + '|' + latest.at;
    if (lastTradeKey === null) { lastTradeKey = key; return; } // load pertama, jangan notif
    if (key !== lastTradeKey) {
      lastTradeKey = key;
      if (notifReady) { showToast(latest); beep(); }
    }
  }

  let currentPaused = false;
  async function togglePause() {
    const target = !currentPaused;
    if (target && !confirm('Pause bot? Bot bakal berhenti buka posisi baru. Posisi yang udah kebuka tetap dimonitor buat exit.')) return;
    try {
      await fetch('/api/control', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paused: target }),
      });
      currentPaused = target;
      refresh();
    } catch (e) {
      alert('Gagal ubah status pause: ' + e.message);
    }
  }

  let logVisible = true;
  function toggleLog() {    logVisible = !logVisible;
    const box = document.getElementById('scan-log');
    const eye = document.getElementById('eye-icon');
    const txt = document.getElementById('toggle-text');
    if (logVisible) {
      box.style.display = 'block';
      eye.textContent = '👁️';
      txt.textContent = 'Sembunyikan';
    } else {
      box.style.display = 'none';
      eye.textContent = '🙈';
      txt.textContent = 'Tampilkan';
    }
  }

  function timeAgo(iso) {
    const diff = (Date.now() - new Date(iso)) / 1000;
    if (diff < 60) return Math.round(diff) + 's ago';
    if (diff < 3600) return Math.round(diff/60) + 'm ago';
    return Math.round(diff/3600) + 'h ago';
  }

  function shortTime(iso) {
    return new Date(iso).toLocaleTimeString('id-ID');
  }

  async function refresh() {
    try {
      const res = await fetch('/api/state');
      const s = await res.json();
      if (s.error) {
        document.getElementById('status-dot').className = 'dot offline';
        document.getElementById('status-text').textContent = 'Bot offline';
        return;
      }

      document.getElementById('status-dot').className = 'dot';
      document.getElementById('status-text').textContent = 'Live';
      document.getElementById('wallet').textContent = s.wallet || '–';

      checkNewTrade(s); // deteksi & notif trade baru

      const modeEl = document.getElementById('mode');
      if (s.mode === 'LIVE') {
        modeEl.innerHTML = '<span class="mode-live">🔴 LIVE</span>';
      } else {
        modeEl.innerHTML = '<span class="mode-dry">🟡 DRY RUN</span>';
      }

      const pnl = s.dailyPnlSol || 0;
      const pnlEl = document.getElementById('daily-pnl');
      pnlEl.textContent = (pnl >= 0 ? '+' : '') + fmt(pnl);
      pnlEl.className = 'card-value ' + (pnl >= 0 ? 'green' : 'red');

      document.getElementById('open-pos').textContent = (s.openPositions || []).length;
      document.getElementById('total-trades').textContent = s.totalTrades || 0;

      const w = s.winCount || 0, l = s.lossCount || 0;
      document.getElementById('winloss').textContent = w + ' / ' + l;
      const wr = w + l > 0 ? Math.round(w / (w + l) * 100) : 0;
      document.getElementById('winrate').textContent = 'Winrate: ' + wr + '%';

      // Wallet SOL
      document.getElementById('wallet-sol').textContent = s.walletSol == null ? '–' : fmt(s.walletSol, 4);

      // Uptime
      if (s.startedAt) {
        const secs = (Date.now() - new Date(s.startedAt)) / 1000;
        const h = Math.floor(secs / 3600), m = Math.floor((secs % 3600) / 60);
        document.getElementById('uptime').textContent = h + 'j ' + m + 'm';
      }

      // Discovery stats
      const ds = s.discoveryStats;
      document.getElementById('disc-found').textContent = ds ? ds.discovered : '–';
      document.getElementById('disc-data').textContent = ds ? ds.withData : '–';
      document.getElementById('disc-signal').textContent = ds ? ds.buySignals : '–';

      // API errors
      document.getElementById('api-errcount').textContent = s.apiErrorCount || 0;
      const lastErr = (s.apiErrors && s.apiErrors[0]) ? s.apiErrors[0] : null;
      document.getElementById('api-errlast').textContent = lastErr ? \`· terakhir: \${lastErr.source}\` : '';

      // Pause button state
      currentPaused = !!s.paused;
      const killBtn = document.getElementById('kill-btn');
      if (s.paused) {
        killBtn.textContent = '▶️ Resume';
        killBtn.style.background = 'rgba(255,68,102,0.15)';
        killBtn.style.borderColor = 'var(--red)';
        killBtn.style.color = 'var(--red)';
      } else {
        killBtn.textContent = '⏸️ Pause';
        killBtn.style.background = 'var(--surface2)';
        killBtn.style.borderColor = 'var(--border)';
        killBtn.style.color = 'var(--text)';
      }

      // RADAR — token menarik buat dilihat manusia
      const rb = document.getElementById('radar-body');
      const cands = s.candidates || [];
      document.getElementById('radar-count').textContent = cands.length ? \`\${cands.length} kandidat\` : '';
      if (cands.length === 0) {
        rb.innerHTML = '<tr><td colspan="9" class="empty">Belum ada kandidat — bot lagi nyaring...</td></tr>';
      } else {
        rb.innerHTML = cands.slice(0, 15).map(c => {
          const m5 = c.m5 == null ? '–' : (c.m5 >= 0 ? '+' : '') + fmt(c.m5, 1) + '%';
          const h1 = c.h1 == null ? '–' : (c.h1 >= 0 ? '+' : '') + fmt(c.h1, 1) + '%';
          const m5c = c.m5 == null ? 'var(--muted)' : (c.m5 >= 0 ? 'var(--green)' : 'var(--red)');
          const h1c = c.h1 == null ? 'var(--muted)' : (c.h1 >= 0 ? 'var(--green)' : 'var(--red)');
          const age = c.ageMinutes == null ? '–' : (c.ageMinutes < 60 ? Math.round(c.ageMinutes) + 'm' : (c.ageMinutes/60).toFixed(1) + 'j');
          const link = c.url ? \`<a href="\${c.url}" target="_blank" style="color:var(--blue);text-decoration:none">buka ↗</a>\` : '–';
          // Risk badge
          const rr = c.riskRating || 'LOW';
          const riskMap = { LOW: ['🟢','var(--green)','aman'], CAUTION: ['🟡','var(--yellow)','hati2'], HIGH: ['🔴','var(--red)','bahaya'] };
          const [emoji, rcol, rlabel] = riskMap[rr] || riskMap.LOW;
          const flags = (c.riskFlags && c.riskFlags.length) ? c.riskFlags.join('&#10;') : 'Nggak ada tanda bahaya kedeteksi';
          const riskCell = \`<span title="\${flags}" style="color:\${rcol};font-weight:700;cursor:help">\${emoji} \${rlabel}</span>\`;
          return \`
          <tr>
            <td><span class="badge holding">\${c.symbol}</span></td>
            <td>$\${fmt(c.priceUsd, 8)}</td>
            <td style="color:\${m5c};font-weight:700">\${m5}</td>
            <td style="color:\${h1c}">\${h1}</td>
            <td>$\${Math.round(c.volumeH1 || 0).toLocaleString()}</td>
            <td>$\${Math.round(c.liquidityUsd || 0).toLocaleString()}</td>
            <td>\${age}</td>
            <td>\${riskCell}</td>
            <td>\${link}</td>
          </tr>\`;
        }).join('');
      }

      // Positions (dengan PnL realtime)
      const pb = document.getElementById('positions-body');
      if (!s.openPositions || s.openPositions.length === 0) {
        pb.innerHTML = '<tr><td colspan="7" class="empty">Belum ada posisi terbuka</td></tr>';
      } else {
        pb.innerHTML = s.openPositions.map(p => {
          const cur = p.currentPrice;
          const livePnl = (cur != null && p.entryPrice) ? ((cur - p.entryPrice) / p.entryPrice * 100) : null;
          const pnlColor = livePnl == null ? 'var(--muted)' : (livePnl >= 0 ? 'var(--green)' : 'var(--red)');
          const pnlStr = livePnl == null ? '–' : (livePnl >= 0 ? '+' : '') + fmt(livePnl, 2) + '%';
          // Nilai posisi sekarang = modal awal disesuaikan pergerakan harga token
          const curValue = (cur != null && p.entryPrice) ? p.sizeSol * (cur / p.entryPrice) : p.sizeSol;
          const valColor = (cur != null && p.entryPrice)
            ? (curValue >= p.sizeSol ? 'var(--green)' : 'var(--red)')
            : 'var(--text)';
          return \`
          <tr>
            <td><span class="badge holding">\${p.symbol}</span></td>
            <td>$\${fmt(p.entryPrice, 8)}</td>
            <td>\${cur == null ? '–' : '$' + fmt(cur, 8)}</td>
            <td style="color:\${pnlColor};font-weight:700">\${pnlStr}</td>
            <td>$\${fmt(p.peakPrice, 8)}</td>
            <td style="color:var(--muted)">\${p.sizeSol} SOL</td>
            <td style="color:\${valColor};font-weight:700">\${fmt(curValue, 4)} SOL</td>
          </tr>\`;
        }).join('');
      }

      // Trades
      const tb = document.getElementById('trades-body');
      const trades = (s.recentTrades || []).slice(0, 15);
      if (trades.length === 0) {
        tb.innerHTML = '<tr><td colspan="4" class="empty">Belum ada trade</td></tr>';
      } else {
        tb.innerHTML = trades.map(t => {
          const isWin = t.pnlPct >= 0;
          const badge = t.type === 'BUY' ? 'buy' : (isWin ? 'sell-win' : 'sell-loss');
          const pnlStr = t.pnlPct != null ? (isWin ? '+' : '') + fmt(t.pnlPct, 2) + '%' : '–';
          return \`
            <tr>
              <td>\${t.symbol}</td>
              <td><span class="badge \${badge}">\${t.type}</span></td>
              <td style="color:\${t.pnlPct == null ? 'inherit' : (isWin ? 'var(--green)' : 'var(--red)') }">\${pnlStr}</td>
              <td style="font-size:10px;color:var(--muted)">\${t.reason || '–'}</td>
            </tr>
          \`;
        }).join('');
      }

      // Scan log
      const sl = document.getElementById('scan-log');
      sl.innerHTML = (s.scanLog || []).slice(0, 50).map(l => {
        const isBuy = l.msg.includes('-> BUY');
        const isSell = l.msg.includes('CLOSE');
        return \`<div class="log-line \${isBuy ? 'buy' : ''} \${isSell ? 'sell' : ''}">
          <span class="time">\${shortTime(l.at)}</span>\${l.msg}
        </div>\`;
      }).join('');

      document.getElementById('last-update').textContent = new Date().toLocaleTimeString('id-ID');
      notifReady = true; // mulai notif dari trade berikutnya
    } catch(e) {
      document.getElementById('status-dot').className = 'dot offline';
      document.getElementById('status-text').textContent = 'Error';
    }
  }

  function drawEquityCurve(equity) {
    const el = document.getElementById('equity-chart');
    if (!equity || equity.length < 2) { el.innerHTML = '<div class="empty">Belum cukup data</div>'; return; }
    const W = el.clientWidth || 700, H = 200, pad = 8;
    const min = Math.min(...equity, 0), max = Math.max(...equity, 0);
    const range = (max - min) || 1;
    const x = i => pad + (i / (equity.length - 1)) * (W - 2 * pad);
    const y = v => H - pad - ((v - min) / range) * (H - 2 * pad);
    const pts = equity.map((v, i) => \`\${x(i).toFixed(1)},\${y(v).toFixed(1)}\`).join(' ');
    const last = equity[equity.length - 1];
    const color = last >= 0 ? 'var(--green)' : 'var(--red)';
    const zeroY = y(0);
    // area fill polygon
    const area = \`\${pad},\${zeroY} \${pts} \${(W-pad).toFixed(1)},\${zeroY}\`;
    el.innerHTML = \`
      <svg viewBox="0 0 \${W} \${H}" width="100%" height="\${H}" preserveAspectRatio="none">
        <line x1="\${pad}" y1="\${zeroY}" x2="\${W-pad}" y2="\${zeroY}" stroke="var(--border)" stroke-width="1" stroke-dasharray="4 4"/>
        <polygon points="\${area}" fill="\${color}" opacity="0.08"/>
        <polyline points="\${pts}" fill="none" stroke="\${color}" stroke-width="2" stroke-linejoin="round"/>
      </svg>\`;
  }

  async function refreshAnalytics() {
    try {
      const res = await fetch('/api/analytics');
      const a = await res.json();
      const wrap = document.getElementById('analytics-wrap');
      const emptyEl = document.getElementById('analytics-empty');
      if (a.empty) { wrap.style.display = 'none'; emptyEl.style.display = 'block'; return; }
      wrap.style.display = 'block'; emptyEl.style.display = 'none';

      const tp = document.getElementById('a-totalpnl');
      tp.textContent = (a.totalPnlSol >= 0 ? '+' : '') + fmt(a.totalPnlSol);
      tp.className = 'card-value ' + (a.totalPnlSol >= 0 ? 'green' : 'red');
      document.getElementById('a-ntrades').textContent = a.n;
      document.getElementById('a-avgwin').textContent = '+' + fmt(a.avgWinPct, 1) + '%';
      document.getElementById('a-avgloss').textContent = fmt(a.avgLossPct, 1) + '%';
      document.getElementById('a-pf').textContent = a.profitFactor == null ? '∞' : fmt(a.profitFactor, 2);
      const exp = document.getElementById('a-exp');
      exp.textContent = (a.expectancySol >= 0 ? '+' : '') + fmt(a.expectancySol, 5);
      exp.className = 'card-value ' + (a.expectancySol >= 0 ? 'green' : 'red');
      document.getElementById('a-dd').textContent = '-' + fmt(a.maxDrawdown);
      document.getElementById('a-streak').textContent = a.currentStreak + ' ' + (a.streakType === 'win' ? '🟢 W' : '🔴 L');
      document.getElementById('a-hold').textContent = a.avgHoldMin == null ? '–' : fmt(a.avgHoldMin, 1) + ' min';

      drawEquityCurve(a.equity);

      // Best & worst
      const bw = document.getElementById('bestworst-body');
      bw.innerHTML = \`
        <tr><td>\${a.best.symbol}</td><td style="color:var(--green)">+\${fmt(a.best.pnlPct,1)}%</td><td><span class="badge sell-win">BEST</span></td></tr>
        <tr><td>\${a.worst.symbol}</td><td style="color:var(--red)">\${fmt(a.worst.pnlPct,1)}%</td><td><span class="badge sell-loss">WORST</span></td></tr>\`;

      // Worst tokens
      const wt = document.getElementById('worsttoken-body');
      wt.innerHTML = a.worstTokens.map(t => \`
        <tr><td>\${t.symbol}</td><td style="color:\${t.totalPnlSol>=0?'var(--green)':'var(--red)'}">\${t.totalPnlSol>=0?'+':''}\${fmt(t.totalPnlSol)}</td><td>\${t.count}</td></tr>\`).join('');

      // Per token
      const pt = document.getElementById('pertoken-body');
      pt.innerHTML = a.mostTraded.map(t => \`
        <tr>
          <td>\${t.symbol}</td>
          <td>\${t.count}</td>
          <td style="color:\${t.winRate>=50?'var(--green)':'var(--muted)'}">\${t.winRate}%</td>
          <td style="color:\${t.totalPnlSol>=0?'var(--green)':'var(--red)'}">\${t.totalPnlSol>=0?'+':''}\${fmt(t.totalPnlSol)}</td>
        </tr>\`).join('');

      // Profit per jam (bar chart)
      const hc = document.getElementById('hour-chart');
      const maxAbs = Math.max(...a.byHour.map(b => Math.abs(b.pnlSol)), 0.0001);
      hc.innerHTML = a.byHour.map(b => {
        const hgt = Math.round(Math.abs(b.pnlSol) / maxAbs * 100);
        const col = b.pnlSol >= 0 ? 'var(--green)' : 'var(--red)';
        const title = \`\${String(b.hour).padStart(2,'0')}:00 — \${b.count} trade, PnL \${b.pnlSol>=0?'+':''}\${fmt(b.pnlSol)} SOL\`;
        return \`<div title="\${title}" style="flex:1;display:flex;flex-direction:column;justify-content:flex-end;height:100%">
          <div style="background:\${col};height:\${Math.max(hgt,2)}%;border-radius:2px;opacity:\${b.count?0.9:0.15}"></div>
        </div>\`;
      }).join('');
      const bhNote = document.getElementById('besthour-note');
      if (a.bestHour != null) {
        bhNote.textContent = \`· terbaik jam \${String(a.bestHour).padStart(2,'0')}:00, terburuk jam \${String(a.worstHour).padStart(2,'0')}:00\`;
      } else bhNote.textContent = '';

      // Token heatmap
      const hm = document.getElementById('heatmap');
      const maxTok = Math.max(...a.allTokens.map(t => Math.abs(t.totalPnlSol)), 0.0001);
      hm.innerHTML = a.allTokens.map(t => {
        const intensity = Math.min(Math.abs(t.totalPnlSol) / maxTok, 1);
        const base = t.totalPnlSol >= 0 ? '0,255,136' : '255,68,102';
        const bg = \`rgba(\${base},\${(0.12 + intensity * 0.5).toFixed(2)})\`;
        return \`<div class="heatcell" style="background:\${bg}">
          <div class="hc-sym">\${t.symbol}</div>
          <div class="hc-sub">\${t.totalPnlSol>=0?'+':''}\${fmt(t.totalPnlSol,3)}</div>
          <div class="hc-sub">\${t.count}x · \${t.winRate}%</div>
        </div>\`;
      }).join('');
    } catch(e) { /* abaikan, coba lagi tick berikutnya */ }
  }

  refresh();
  refreshAnalytics();
  setInterval(refresh, 5000); // auto-refresh tiap 5 detik
  setInterval(refreshAnalytics, 10000); // analytics agak berat, refresh tiap 10 detik
</script>
</body>
</html>`);
});

app.listen(PORT, () => {
  console.log(`Dashboard jalan di http://localhost:${PORT}`);
});
