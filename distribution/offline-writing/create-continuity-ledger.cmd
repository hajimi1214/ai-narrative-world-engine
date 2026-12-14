@echo off
setlocal DisableDelayedExpansion
if "%~1"=="" goto usage_error
if "%~2"=="" goto usage_error
if not "%~3"=="" goto usage_error
set "NWE_PORTABLE_ARCHIVE=%~f1"
set "NWE_PORTABLE_OUTPUT=%~f2"
pushd "%~dp0" >nul 2>nul
if errorlevel 1 goto package_error
if not exist "%~dp0create_continuity_ledger.py" goto creator_error
if not exist "%~dp0validate_continuity_ledger.py" goto creator_error
if not exist "%~dp0validate_offline_delivery.py" goto creator_error

python -c "import sys; raise SystemExit(0 if sys.version_info >= (3,10) else 1)" >nul 2>&1
if not errorlevel 1 goto run_python
py -3 -c "import sys; raise SystemExit(0 if sys.version_info >= (3,10) else 1)" >nul 2>&1
if not errorlevel 1 goto run_py
goto python_error

:run_python
python -c "import os,runpy,sys; p='create_continuity_ledger.py'; sys.argv=[p,os.environ['NWE_PORTABLE_ARCHIVE'],os.environ['NWE_PORTABLE_OUTPUT']]; runpy.run_path(p,run_name='__main__')" 2>nul
set "RESULT=%ERRORLEVEL%"
goto create_result

:run_py
py -3 -c "import os,runpy,sys; p='create_continuity_ledger.py'; sys.argv=[p,os.environ['NWE_PORTABLE_ARCHIVE'],os.environ['NWE_PORTABLE_OUTPUT']]; runpy.run_path(p,run_name='__main__')" 2>nul
set "RESULT=%ERRORLEVEL%"

goto create_result

:create_result
if not "%RESULT%"=="0" echo Ledger template was not created. Check the candidate ZIP and choose a new output filename. 1>&2
goto finish

:usage_error
echo Usage: create-continuity-ledger.cmd "candidate ZIP" "new ledger CSV" 1>&2
exit /b 2

:creator_error
echo Offline ledger tools are missing. Extract the complete toolkit again. 1>&2
set "RESULT=2"
goto finish

:python_error
echo Python 3.10 or newer is required. Install Python and try again. 1>&2
set "RESULT=2"
goto finish

:package_error
echo Cannot open the offline toolkit directory. 1>&2
exit /b 2

:finish
popd
exit /b %RESULT%
