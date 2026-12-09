@echo off
REM Cowboy Meats - READ ONLY: back up every label format, graphic and PLU off the
REM Hobart scales into a new backup-scales-<date> folder. Sends nothing to a scale.
REM Double-click for all scales, or pass one IP. Safe to run with the watcher open.
cd /d "%~dp0"
if exist "%~dp0node\node.exe" (
  "%~dp0node\node.exe" label-copy.mjs read %*
) else (
  node label-copy.mjs read %*
)
echo.
pause
