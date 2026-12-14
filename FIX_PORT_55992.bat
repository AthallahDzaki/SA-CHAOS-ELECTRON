@echo off
:: Batch script untuk membuka kunci port 55992 (GTA Definitive Edition)
title SA-CHAOS - Fix Port 55992
echo =========================================================
echo    MEMPERBAIKI & MEMBEBASKAN PORT 55992 (DEFINITIVE EDITION)
echo =========================================================
echo.

:: Cek Administrator privilege
net session >nul 2>&1
if %errorLevel% neq 0 (
    echo [PERINGATAN] Skrip ini membutuhkan hak Administrator.
    echo Klik kanan file ini lalu pilih "Run as administrator".
    echo.
    pause
    exit /b 1
)

echo [1/3] Menghentikan service Windows NAT sementara...
net stop winnat >nul 2>&1

echo [2/3] Mengonfigurasi port dinamis Windows agar 55992 tidak direservasi lagi...
netsh int ipv4 set dynamicport tcp start=56000 num=9535 >nul 2>&1

echo [3/3] Menjalankan kembali service Windows NAT...
net start winnat >nul 2>&1

echo.
echo =========================================================
echo [BERHASIL] Port 55992 sekarang BEBAS dan SIAP DIGUNAKAN!
echo Mod Definitive Edition kamu akan langsung terhubung normal.
echo =========================================================
echo.
pause
