@echo off
setlocal DisableDelayedExpansion
if "%~1"=="" goto usage_error
set "ARCHIVE=%~f1"
set "RECEIPT=%~f2"
pushd "%~dp0" >nul 2>nul
if errorlevel 1 goto package_error
if not exist "%~dp0validate_offline_delivery.py" goto validator_error
set "NWE_PORTABLE_ARCHIVE=%ARCHIVE%"
set "NWE_PORTABLE_RECEIPT="
if not "%RECEIPT%"=="" set "NWE_PORTABLE_RECEIPT=%RECEIPT%"

python -c "import sys; raise SystemExit(0 if sys.version_info >= (3,10) else 1)" >nul 2>&1
if not errorlevel 1 goto run_python
py -3 -c "import sys; raise SystemExit(0 if sys.version_info >= (3,10) else 1)" >nul 2>&1
if not errorlevel 1 goto run_py
goto python_error

:run_python
python -c "import os,runpy,sys; p='validate_offline_delivery.py'; r=os.environ.get('NWE_PORTABLE_RECEIPT'); sys.argv=[p, os.environ['NWE_PORTABLE_ARCHIVE']] + (['--receipt',r] if r else []); runpy.run_path(p,run_name='__main__')"
set "RESULT=%ERRORLEVEL%"
goto finish

:run_py
py -3 -c "import os,runpy,sys; p='validate_offline_delivery.py'; r=os.environ.get('NWE_PORTABLE_RECEIPT'); sys.argv=[p, os.environ['NWE_PORTABLE_ARCHIVE']] + (['--receipt',r] if r else []); runpy.run_path(p,run_name='__main__')"
set "RESULT=%ERRORLEVEL%"
goto finish

:usage_error
echo Usage: validate-delivery.cmd "full path to delivery ZIP" ["paired provenance receipt JSON"] 1>&2
exit /b 2

:validator_error
echo Offline validator is missing. Extract the complete toolkit again. 1>&2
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
