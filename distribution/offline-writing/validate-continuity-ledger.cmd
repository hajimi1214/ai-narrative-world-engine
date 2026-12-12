@echo off
setlocal DisableDelayedExpansion
if "%~1"=="" goto usage_error
if "%~2"=="" goto usage_error
if not "%~3"=="" goto usage_error
set "NWE_PORTABLE_ARCHIVE=%~f1"
set "NWE_PORTABLE_LEDGER=%~f2"
pushd "%~dp0" >nul 2>nul
if errorlevel 1 goto package_error
if not exist "%~dp0validate_continuity_ledger.py" goto validator_error
if not exist "%~dp0validate_offline_delivery.py" goto validator_error

python -c "import sys; raise SystemExit(0 if sys.version_info >= (3,10) else 1)" >nul 2>&1
if not errorlevel 1 goto run_python
py -3 -c "import sys; raise SystemExit(0 if sys.version_info >= (3,10) else 1)" >nul 2>&1
if not errorlevel 1 goto run_py
goto python_error

:run_python
python -c "import os,runpy,sys; p='validate_continuity_ledger.py'; sys.argv=[p,os.environ['NWE_PORTABLE_ARCHIVE'],os.environ['NWE_PORTABLE_LEDGER']]; runpy.run_path(p,run_name='__main__')" 2>nul
set "RESULT=%ERRORLEVEL%"
goto validate_result

:run_py
py -3 -c "import os,runpy,sys; p='validate_continuity_ledger.py'; sys.argv=[p,os.environ['NWE_PORTABLE_ARCHIVE'],os.environ['NWE_PORTABLE_LEDGER']]; runpy.run_path(p,run_name='__main__')" 2>nul
set "RESULT=%ERRORLEVEL%"

:validate_result
if not "%RESULT%"=="0" echo Continuity ledger validation failed. Check the candidate and ledger inputs. 1>&2
goto finish

:usage_error
echo Usage: validate-continuity-ledger.cmd "candidate ZIP" "review ledger CSV" 1>&2
exit /b 2

:validator_error
echo Offline validators are missing. Extract the complete toolkit again. 1>&2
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
