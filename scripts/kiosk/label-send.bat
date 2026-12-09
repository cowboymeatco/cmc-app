@echo off
REM Cowboy Meats - STEP 2: send My Green Earth format 425 + its no-claims graphic
REM to ONE scale, then read back and check. Changes no PLU, so nothing prints on
REM 425 until an item points at it. Run outside packing.
cd /d "%~dp0"
set /p S=Which scale? Type 190, 191 or 192 and press Enter: 
if exist "%~dp0node\node.exe" (
  "%~dp0node\node.exe" label-copy.mjs send 192.168.1.%S%
) else (
  node label-copy.mjs send 192.168.1.%S%
)
echo.
pause
