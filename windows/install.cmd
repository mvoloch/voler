@echo off
rem Runs install.ps1 without changing the computer's script policy.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*
pause
