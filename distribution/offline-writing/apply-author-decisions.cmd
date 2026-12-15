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
set "RESULT=2"
goto finish
:run_python
set "PYTHON=python"
goto dispatch
:run_py
set "PYTHON=py -3"
:dispatch
if /i "%~1"=="prepare" goto prepare
if /i "%~1"=="apply" goto apply
if /i "%~1"=="verify-output" goto verify_output
goto usage
:prepare
%PYTHON% apply_author_decisions.py prepare "%~2" "%~3"
set "RESULT=%ERRORLEVEL%"
goto finish
:apply
%PYTHON% apply_author_decisions.py apply "%~2" "%~3" "%~4"
set "RESULT=%ERRORLEVEL%"
goto finish
:verify_output
%PYTHON% apply_author_decisions.py verify-output "%~2"
set "RESULT=%ERRORLEVEL%"
goto finish
:usage
echo Usage: apply-author-decisions.cmd prepare SOURCE_ZIP WORKSPACE_DIR 1>&2
echo        apply-author-decisions.cmd apply SOURCE_ZIP WORKSPACE_ZIP_OR_DECISIONS_JSON OUTPUT_DIR 1>&2
echo        apply-author-decisions.cmd verify-output OUTPUT_DIR 1>&2
set "RESULT=2"
:finish
popd
exit /b %RESULT%
