@echo off
cd /d "%~dp0"
echo ========================================================
echo   SA CHAOS PES Series - Build ^& Upload Sidecars to S3
echo ========================================================
echo.
call npm run publish:pes-sidecars
if %errorlevel% neq 0 (
    echo.
    echo [ERROR] Build atau upload sidecar gagal!
    pause
    exit /b %errorlevel%
)
echo.
echo [SUKSES] Semua sidecar PES berhasil di-build dan di-upload ke S3!
pause
