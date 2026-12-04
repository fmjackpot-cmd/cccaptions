@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo [1/4] pulling from GitHub...
git pull origin main

echo.
echo [2/4] changed files:
git status -s

echo.
set /p msg=Commit message: 

echo.
echo [3/4] committing...
git add .
git commit -m "%msg%"

echo.
echo [4/4] pushing to GitHub...
git push -u origin main

echo.
echo ===== DONE =====
pause
