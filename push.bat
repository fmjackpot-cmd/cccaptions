@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
cd /d "%~dp0" || goto failed
setlocal EnableDelayedExpansion

set "branch="
for /f "delims=" %%B in ('git branch --show-current') do set "branch=%%B"
if not "!branch!"=="main" (
    echo ERROR: Switch to the main branch first.
    goto failed
)

echo [1/4] Pulling from GitHub...
git pull --ff-only origin main || goto failed

echo [2/4] Changed files:
git status --short || goto failed

echo [3/4] Committing...
git add -A || goto failed
git diff --cached --quiet
if errorlevel 2 goto failed
if not errorlevel 1 goto push

set "msg="
set /p "msg=Commit message: "
if not defined msg (
    echo ERROR: Enter a commit message.
    goto failed
)
git -c user.name=fmjackpot-cmd -c user.email=fmjackpot@gmail.com commit -m "!msg!" || goto failed

:push
echo [4/4] Pushing to GitHub...
git push -u origin main || goto failed

echo ===== PUSH OK =====
pause
exit /b 0

:failed
echo ===== FAILED - See the error above =====
pause
exit /b 1
