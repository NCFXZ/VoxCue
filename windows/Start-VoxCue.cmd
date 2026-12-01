@echo off
setlocal EnableExtensions DisableDelayedExpansion
cd /d "%~dp0" || exit /b 1
set "VOXCUE_ELECTRON=%~dp0node_modules\electron\dist\electron.exe"
if not exist "%VOXCUE_ELECTRON%" (
  echo Electron is missing. Install the frozen project dependencies in windows first.
  pause
  exit /b 1
)
for %%F in ("dist\index.html" "dist\mobile.html" "dist\.vite\manifest.json" "dist-electron\shared\electron\main.js" "dist-electron\shared\electron\preload.js") do (
  if not exist "%%~F" goto missingBuild
  if "%%~zF"=="0" goto missingBuild
)
set "ELECTRON_RUN_AS_NODE=1"
"%VOXCUE_ELECTRON%" -e "const source=require('../shared/package.json'), app=require('./package.json'); if (app.version !== source.version || process.versions.electron !== source.devDependencies.electron) process.exit(1); console.log('Starting VoxCue ' + app.version + ' with Electron ' + process.versions.electron);"
if errorlevel 1 goto versionMismatch
for %%F in ("native\bin\VoxCue.Audio.exe" "native\bin\VoxCue.Cpu.exe") do (
  if not exist "%%~F" goto repairAudio
  if "%%~zF"=="0" goto repairAudio
)
goto checkWindowHelpers
:repairAudio
"%VOXCUE_ELECTRON%" scripts\build-audio.mjs --missing-only
if errorlevel 1 goto repairFailed
:checkWindowHelpers
rem The helper builder also replaces stale binaries after an in-place source upgrade.
"%VOXCUE_ELECTRON%" scripts\prepare-silero.mjs --cache-only
if errorlevel 1 goto repairFailed
"%VOXCUE_ELECTRON%" scripts\build-window-helpers.mjs
if errorlevel 1 goto repairFailed
set "ELECTRON_RUN_AS_NODE="
set "VITE_DEV_SERVER_URL="
start "" "%VOXCUE_ELECTRON%" .
exit /b %errorlevel%
:versionMismatch
echo The Windows app or Electron runtime does not match shared\package.json.
echo Sync the workspace, install the frozen Windows dependencies and rebuild.
pause
exit /b 1
:missingBuild
echo Required build output is missing or empty: "%~dp0dist" or "%~dp0dist-electron".
echo Run the Windows build before starting VoxCue.
pause
exit /b 1
:repairFailed
echo A required Windows helper could not be built. See the error above.
pause
exit /b 1
