@echo off
chcp 65001 >nul
title Career-Ops - Job finder
cd /d "%~dp0"
node find-jobs.mjs
echo.
pause
