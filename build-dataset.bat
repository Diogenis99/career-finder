@echo off
chcp 65001 >nul
title Career-Ops - Update study dataset
cd /d "%~dp0"
echo.
echo   Reads your study folders (dataset\config.json) and updates the evidence cards.
echo   Only folders that changed are sent to DeepSeek again.
echo.
node build-dataset.mjs
echo.
pause
