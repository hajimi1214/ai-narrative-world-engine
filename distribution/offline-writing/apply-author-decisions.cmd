@echo off
setlocal DisableDelayedExpansion
pushd "%~dp0" >nul 2>nul
if errorlevel 1 exit /b 2
if "%~1"=="" goto usage
python -c "import sys; raise SystemExit(0 if sys.version_info >= (3,10) else 1)" >nul 2>&1
if not errorlevel 1 goto run_python
py -3 -c "import sys; raise SystemExit(0 if sys.version_info >= (3,10) else 1)" >nul 2>&1
if not errorlevel 1 goto run_py
echo Python 3.10 or newer is required. 1>&2
exit /b 2
:run_python
python apply_author_decisions.py %*
exit /b %ERRORLEVEL%
:run_py
py -3 apply_author_decisions.py %*
exit /b %ERRORLEVEL%
:usage
echo Usage: apply-author-decisions.cmd prepare SOURCE_ZIP WORKSPACE_DIR 1>&2
echo        apply-author-decisions.cmd apply SOURCE_ZIP DECISIONS_JSON OUTPUT_DIR 1>&2
exit /b 2

