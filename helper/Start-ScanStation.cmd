@echo off
title Scan Station helper
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0ScanStationHelper.ps1" %*
if errorlevel 1 pause
