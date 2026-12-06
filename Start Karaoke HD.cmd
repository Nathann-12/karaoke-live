@echo off
setlocal
cd /d "%~dp0"
if not exist ".runtime\hd-venv\Scripts\python.exe" (
    python -m venv ".runtime\hd-venv"
    if errorlevel 1 goto failed
)
if not exist ".runtime\hd-dependencies-v1" (
    ".runtime\hd-venv\Scripts\python.exe" -m pip install --disable-pip-version-check numpy scipy onnxruntime-directml "websockets>=15,<18"
    if errorlevel 1 goto failed
    type nul > ".runtime\hd-dependencies-v1"
)
".runtime\hd-venv\Scripts\python.exe" hd_engine.py
if errorlevel 1 goto failed
exit /b 0
:failed
echo Karaoke HD could not start. Check the message above.
pause
exit /b 1
