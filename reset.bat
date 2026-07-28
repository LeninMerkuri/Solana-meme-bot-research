@echo off
REM ============================================
REM  RESET BOT - hapus semua data, balik ke 0
REM  Taruh file ini di folder meme-bot, lalu dobel-klik.
REM ============================================
cd /d "%~dp0"

echo.
echo === Mau reset semua data bot ke 0? ===
echo Ini bakal hapus: state.json, trades.jsonl, control.json
echo (file strategi & code TIDAK kehapus, cuma data hasil trading)
echo.
pause

echo.
echo [1/3] Stop bot dulu biar datanya nggak ke-save ulang...
call pm2 stop meme-bot

echo [2/3] Hapus data lama...
if exist state.json   del /q state.json   && echo   - state.json terhapus
if exist trades.jsonl del /q trades.jsonl && echo   - trades.jsonl terhapus
if exist control.json del /q control.json && echo   - control.json terhapus

echo [3/3] Nyalain ulang bot & dashboard dengan data bersih...
call pm2 restart meme-bot
call pm2 restart meme-dashboard

echo.
echo ============================================
echo  RESET SELESAI - semua angka balik ke 0
echo  Refresh browser localhost:3000 buat liat.
echo ============================================
echo.
pause
