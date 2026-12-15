@echo off
setlocal DisableDelayedExpansion
if "%~3"=="" goto usage
set "SOURCE=%~f1"
set "WORKSPACE=%~f2"
set "OUTPUT=%~f3"
if not exist "%WORKSPACE%" goto workspace_error
if exist "%OUTPUT%" goto output_error
mkdir "%OUTPUT%" >nul 2>nul
if errorlevel 1 goto output_error
pushd "%~dp0" >nul 2>nul
if errorlevel 1 exit /b 2
call apply-author-decisions.cmd apply "%SOURCE%" "%WORKSPACE%" "%OUTPUT%\candidate-output"
set "RESULT=%ERRORLEVEL%"
if not "%RESULT%"=="0" goto finish
if not exist "%OUTPUT%\candidate-output\decision-result.json" goto missing_result
call apply-author-decisions.cmd verify-output "%OUTPUT%\candidate-output"
set "RESULT=%ERRORLEVEL%"
if not "%RESULT%"=="0" goto invalid_result
goto finish
:usage
echo Usage: run-author-decision-flow.cmd SOURCE_ZIP WORKSPACE_ZIP OUTPUT_ROOT 1>&2
exit /b 2
:workspace_error
echo Decision workspace ZIP is missing. Export it from the author workbench first. 1>&2
exit /b 2
:output_error
echo Output root must be a new writable directory. 1>&2
exit /b 2
:missing_result
echo AUTHOR_FLOW_OUTPUT_MISSING_QUALITY_NOT_GRANTED 1>&2
set "RESULT=2"
goto finish
:recorded
echo DECISIONS_RECORDED_NO_CANDIDATE_QUALITY_NOT_GRANTED
set "RESULT=0"
goto finish
:invalid_result
echo AUTHOR_FLOW_OUTPUT_INVALID_QUALITY_NOT_GRANTED 1>&2
set "RESULT=2"
:finish
popd
exit /b %RESULT%
