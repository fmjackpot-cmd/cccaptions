@echo off
pushd "%~dp0" || exit /b 1
python -B server.py --open
set "result=%errorlevel%"
popd
if not "%result%"=="0" pause
exit /b %result%
