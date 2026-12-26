@echo off
setlocal

set EXT_ID=com.artofufuk.tinta
set SCRIPT_DIR=%~dp0
for %%I in ("%SCRIPT_DIR%..") do set PROJECT_DIR=%%~fI
set CEP_DIR=%APPDATA%\Adobe\CEP\extensions
set TARGET_DIR=%CEP_DIR%\%EXT_ID%

echo Installing Tinta for Adobe Illustrator (Windows)...

for %%V in (9 10 11 12 13 14 15) do (
  reg add "HKCU\Software\Adobe\CSXS.%%V" /v PlayerDebugMode /t REG_SZ /d 1 /f >nul 2>&1
)

if not exist "%CEP_DIR%" mkdir "%CEP_DIR%"
if exist "%TARGET_DIR%" rmdir /s /q "%TARGET_DIR%"

mklink /J "%TARGET_DIR%" "%PROJECT_DIR%" >nul 2>&1
if errorlevel 1 (
  xcopy /E /I /Y "%PROJECT_DIR%" "%TARGET_DIR%" >nul
)

echo.
echo Tinta installed successfully!
echo Next steps:
echo   1. Restart Adobe Illustrator.
echo   2. Open: Window ^> Extensions ^(legacy^) ^> Tinta
pause
