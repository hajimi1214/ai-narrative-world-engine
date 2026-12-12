@echo off
setlocal DisableDelayedExpansion
pushd "%~dp0" >nul 2>nul
if errorlevel 1 goto package_error

python -c "import sys; raise SystemExit(0 if sys.version_info >= (3,10) else 1)" >nul 2>&1
if not errorlevel 1 goto run_python
py -3 -c "import sys; raise SystemExit(0 if sys.version_info >= (3,10) else 1)" >nul 2>&1
if not errorlevel 1 goto run_py
goto python_error

:run_python
python -c "import runpy,sys; p='serve_offline.py'; sys.argv=[p]; runpy.run_path(p,run_name='__main__')"
set "RESULT=%ERRORLEVEL%"
goto finish

:run_py
py -3 -c "import runpy,sys; p='serve_offline.py'; sys.argv=[p]; runpy.run_path(p,run_name='__main__')"
set "RESULT=%ERRORLEVEL%"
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
