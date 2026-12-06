@echo off
setlocal
cd /d "%~dp0"
if not exist ".runtime\hd-venv\Scripts\python.exe" goto setup
if not exist ".runtime\hd-dependencies-v1" goto setup
if not exist ".runtime\six-dependencies-v2" goto setup_six
goto run
:setup
echo First run: setting up the HD Python environment.
python -m venv ".runtime\hd-venv"
if errorlevel 1 goto failed
".runtime\hd-venv\Scripts\python.exe" -m pip install --disable-pip-version-check numpy scipy onnxruntime-directml "websockets>=15,<18"
if errorlevel 1 goto failed
type nul > ".runtime\hd-dependencies-v1"
:setup_six
echo Preparing six-stem acceleration packages (onnx, openvino)...
".runtime\hd-venv\Scripts\python.exe" -m pip install --disable-pip-version-check onnx openvino
if errorlevel 1 goto failed
type nul > ".runtime\six-dependencies-v2"
:run
".runtime\hd-venv\Scripts\python.exe" six_engine.py
if errorlevel 1 goto failed
exit /b 0
:failed
echo Six-stem mixer could not start. Check the message above.
pause
exit /b 1
