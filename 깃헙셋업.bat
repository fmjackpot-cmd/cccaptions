@echo off
chcp 65001 >nul
cd /d "C:\Users$private_person]\Desktop\구영모 와서한거\프로젝트\의회자막"

echo [1/5] git init...
git init

echo.
echo [2/5] connect remote...
git remote remove origin 2>nul
git remote add origin https://github.com/fmjackpot-cmd/cccaptions.git

echo.
echo [3/5] set branch main...
git branch -M main

echo.
echo [4/5] fetch from GitHub...
git fetch origin
git reset origin/main

echo.
echo [5/5] status check...
git status

echo.
echo ===== SETUP DONE =====
pause
