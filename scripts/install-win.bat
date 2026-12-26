@echo off
setlocal

set EXT_ID=com.artofufuk.tinta
set SCRIPT_DIR=%~dp0
for %%I in ("%SCRIPT_DIR%..") do set PROJECT_DIR=%%~fI
set CEP_DIR=%APPDATA%\Adobe\CEP\extensions
set TARGET_DIR=%CEP_DIR%\%EXT_ID%

echo Installing Tinta for Adobe Illustrator (Windows)...

rem Build the C++20 native core when CMake and a compiler are available
where cmake >nul 2>&1
if errorlevel 1 (
  echo CMake not found; photos are graded in JavaScript.
) else (
  echo Building C++20 native core...
  cmake -S "%PROJECT_DIR%\core" -B "%PROJECT_DIR%\core\build\cmake" >nul && cmake --build "%PROJECT_DIR%\core\build\cmake" --config Release --target tinta-core >nul
  if errorlevel 1 echo Warning: native core build failed; photos are graded in JavaScript.
)

for %%V in (9 10 11 12 13 14 15) do (
  reg add "HKCU\Software\Adobe\CSXS.%%V" /v PlayerDebugMode /t REG_SZ /d 1 /f >nul 2>&1
)

if not exist "%CEP_DIR%" mkdir "%CEP_DIR%"
rem An earlier install can be a junction to this folder: a plain rmdir removes only the junction
if exist "%TARGET_DIR%" rmdir "%TARGET_DIR%" 2>nul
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
