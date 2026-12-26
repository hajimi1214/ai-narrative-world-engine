@echo off
setlocal DisableDelayedExpansion
if "%~1"=="" goto usage_error
set "TOOLKIT_DIR=%~dp0"
set "ARCHIVE=%~f1"
shift
set "RECEIPT="
set "SUMMARY="
set "LEGACY_RECEIPT="

:parse_arguments
if "%~1"=="" goto arguments_ready
if /i "%~1"=="--receipt" goto parse_receipt
if /i "%~1"=="--summary-output" goto parse_summary
if defined LEGACY_RECEIPT goto usage_error
set "LEGACY_RECEIPT=%~f1"
shift
goto parse_arguments

:parse_receipt
if defined RECEIPT goto usage_error
shift
if "%~1"=="" goto usage_error
set "RECEIPT=%~f1"
shift
goto parse_arguments

:parse_summary
if defined SUMMARY goto usage_error
shift
if "%~1"=="" goto usage_error
set "SUMMARY=%~f1"
shift
goto parse_arguments

:arguments_ready
if defined LEGACY_RECEIPT (
    if defined RECEIPT goto usage_error
    set "RECEIPT=%LEGACY_RECEIPT%"
)
pushd "%TOOLKIT_DIR%" >nul 2>nul
if errorlevel 1 goto package_error
if not exist "validate_offline_delivery.py" goto validator_error

python -c "import sys; raise SystemExit(0 if sys.version_info >= (3,10) else 1)" >nul 2>&1
if not errorlevel 1 goto run_python
py -3 -c "import sys; raise SystemExit(0 if sys.version_info >= (3,10) else 1)" >nul 2>&1
if not errorlevel 1 goto run_py
goto python_error

:run_python
set "PYTHON_COMMAND=python"
goto run_validator

:run_py
set "PYTHON_COMMAND=py -3"
goto run_validator

:run_validator
if defined RECEIPT goto run_with_receipt
if defined SUMMARY goto run_with_summary
%PYTHON_COMMAND% validate_offline_delivery.py "%ARCHIVE%"
goto capture_result

:run_with_receipt
if defined SUMMARY goto run_with_both
%PYTHON_COMMAND% validate_offline_delivery.py "%ARCHIVE%" --receipt "%RECEIPT%"
goto capture_result

:run_with_summary
%PYTHON_COMMAND% validate_offline_delivery.py "%ARCHIVE%" --summary-output "%SUMMARY%"
goto capture_result

:run_with_both
%PYTHON_COMMAND% validate_offline_delivery.py "%ARCHIVE%" --receipt "%RECEIPT%" --summary-output "%SUMMARY%"

:capture_result
set "RESULT=%ERRORLEVEL%"
goto finish

:usage_error
echo Usage: validate-delivery.cmd "delivery ZIP" [--receipt "receipt JSON"] [--summary-output "summary JSON"] 1>&2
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
