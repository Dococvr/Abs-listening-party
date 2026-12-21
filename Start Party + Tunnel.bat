@echo off
setlocal
cd /d "%~dp0"
title Listening Party + Cloudflare Tunnel
set ABS_URL=http://localhost:13378
set PORT=8080

rem Find cloudflared: next to this file first, then on PATH (MSI install)
set "CF="
if exist "%~dp0cloudflared.exe" set "CF=%~dp0cloudflared.exe"
if exist "%~dp0cloudflared-windows-amd64.exe" set "CF=%~dp0cloudflared-windows-amd64.exe"
if not defined CF (
  where cloudflared >nul 2>nul && set "CF=cloudflared"
)
if not defined CF (
  echo cloudflared was not found.
  echo.
  echo Download cloudflared-windows-amd64.exe from:
  echo   https://github.com/cloudflare/cloudflared/releases/latest
  echo Put it in this same folder as this file, then double-click this again.
  echo.
  pause
  exit /b 1
)

echo Starting the listening party on http://localhost:8080 ...
start "Listening Party" cmd /k "set ABS_URL=http://localhost:13378&& set PORT=8080&& node server.js"
timeout /t 3 /nobreak >nul

echo.
echo Starting the Cloudflare tunnel.
echo In a few seconds a https://....trycloudflare.com address will appear below.
echo Share that address plus your room code with your friends.
echo Leave BOTH windows open while you host. Close this window to end the tunnel.
echo.
"%CF%" tunnel --url http://localhost:8080
pause
