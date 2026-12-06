@echo off
setlocal
cd /d "%~dp0"
if not exist ".runtime\venv\Scripts\python.exe" (
    python -m venv ".runtime\venv"
    if errorlevel 1 goto failed
)
if not exist ".runtime\dependencies-v1" (
    ".runtime\venv\Scripts\python.exe" -m pip install --disable-pip-version-check -r requirements.txt
    if errorlevel 1 goto failed
    type nul > ".runtime\dependencies-v1"
)
".runtime\venv\Scripts\python.exe" engine.py
if errorlevel 1 goto failed
exit /b 0
:failed
echo Karaoke could not start. Check the message above.
pause
exit /b 1
