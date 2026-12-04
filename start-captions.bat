@echo off
pushd "%~dp0" || exit /b 1
set "caption_python=python"
if exist ".build\venv\Scripts\python.exe" set "caption_python=.build\venv\Scripts\python.exe"
"%caption_python%" -B server.py --open
set "result=%errorlevel%"
popd
if not "%result%"=="0" pause
exit /b %result%
