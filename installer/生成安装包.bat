@echo off
setlocal
cd /d "%~dp0.."

rem Inno Setup 6 compiler. Override by setting the ISCC environment variable.
if "%ISCC%"=="" (
  for /f "delims=" %%I in ('where iscc 2^>nul') do (
    if "%ISCC%"=="" set "ISCC=%%I"
  )
)
if "%ISCC%"=="" if exist "%LOCALAPPDATA%\Programs\Inno Setup 6\ISCC.exe" set "ISCC=%LOCALAPPDATA%\Programs\Inno Setup 6\ISCC.exe"
if "%ISCC%"=="" if exist "%ProgramFiles(x86)%\Inno Setup 6\ISCC.exe" set "ISCC=%ProgramFiles(x86)%\Inno Setup 6\ISCC.exe"
if "%ISCC%"=="" if exist "%ProgramFiles%\Inno Setup 6\ISCC.exe" set "ISCC=%ProgramFiles%\Inno Setup 6\ISCC.exe"

if "%ISCC%"=="" goto :no_iscc
if not exist "%ISCC%" goto :no_iscc

echo.
echo [1/2] Rebuilding the app folder...
call npm run dist
if errorlevel 1 goto :failed

echo.
echo [2/2] Building the installer...
"%ISCC%" "installer\FolioPrism.iss"
if errorlevel 1 goto :failed

echo.
echo Done!
echo Installer output: %CD%\dist\release\
dir /b "dist\release\*setup.exe" 2>nul
pause
exit /b 0

:no_iscc
echo.
echo ERROR: Inno Setup 6 (ISCC.exe) was not found.
echo Install Inno Setup 6 or set the ISCC environment variable, e.g.
echo   set ISCC=C:\Program Files (x86)\Inno Setup 6\ISCC.exe
pause
exit /b 1

:failed
echo.
echo FAILED. Please read the messages above.
pause
exit /b 1
