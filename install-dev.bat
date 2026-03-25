@echo off
setlocal

set "EXT_DIR=%USERPROFILE%\.vscode\extensions\local.vscode-terminal-mcp-0.1.0"
set "SRC_DIR=%~dp0"
:: Remove trailing backslash from SRC_DIR
if "%SRC_DIR:~-1%"=="\" set "SRC_DIR=%SRC_DIR:~0,-1%"

if exist "%EXT_DIR%" (
  echo Junction already exists at %EXT_DIR%
  echo To reinstall, delete it first: rmdir "%EXT_DIR%"
  goto :done
)

mklink /J "%EXT_DIR%" "%SRC_DIR%"
if %errorlevel% equ 0 (
  echo.
  echo Done! Restart VS Code for the extension to load.
  echo To auto-rebuild on save, run: npm run watch
) else (
  echo Failed to create junction.
)

:done
pause
