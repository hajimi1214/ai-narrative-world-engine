@echo off
setlocal DisableDelayedExpansion
if "%~3"=="" goto usage
set "SOURCE=%~f1"
set "DECISIONS=%~f2"
set "OUTPUT=%~f3"
if not exist "%DECISIONS%" goto decisions_error
if exist "%OUTPUT%" goto output_error
mkdir "%OUTPUT%" >nul 2>nul
if errorlevel 1 goto output_error
pushd "%~dp0" >nul 2>nul
if errorlevel 1 exit /b 2
call apply-author-decisions.cmd prepare "%SOURCE%" "%OUTPUT%\decision-workspace"
if errorlevel 1 exit /b %ERRORLEVEL%
call apply-author-decisions.cmd apply "%SOURCE%" "%DECISIONS%" "%OUTPUT%\candidate-output"
if errorlevel 1 exit /b %ERRORLEVEL%
if not exist "%OUTPUT%\candidate-output\candidate.zip" goto recorded
call validate-delivery.cmd "%OUTPUT%\candidate-output\candidate.zip"
if errorlevel 1 exit /b %ERRORLEVEL%
echo CANDIDATE_STRUCTURALLY_CHECKED_QUALITY_NOT_GRANTED
exit /b 0
:recorded
echo DECISIONS_RECORDED_NO_CANDIDATE_QUALITY_NOT_GRANTED
exit /b 0
:usage
echo Usage: run-author-decision-flow.cmd SOURCE_ZIP DECISIONS_JSON OUTPUT_ROOT 1>&2
exit /b 2
:decisions_error
echo Decisions JSON is missing. Export and save the author decision workspace first. 1>&2
exit /b 2

:output_error
echo Output root must be a new writable directory. 1>&2
exit /b 2
