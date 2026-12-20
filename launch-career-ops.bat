@echo off
chcp 65001 >nul
title Career-Ops - CV and cover letter maker
cd /d "%~dp0"
node make-cv.mjs
if errorlevel 1 pause
