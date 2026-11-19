@echo off
rem Guarded launcher for DeepSeek Harness.
rem
rem An official update replaces resources\app.asar wholesale, so the restart-menu
rem patch disappears every time the app updates. That archive has no supported
rem extension point to hook, so the patch cannot survive an update. What it can do
rem is come back on its own: point the desktop shortcut at this script and every
rem launch repairs the patch before starting the app.
rem
rem Two rules, and the second one used to be wrong:
rem   * never start a second instance while one is running;
rem   * never skip the patch check just because one is running. The updater starts
rem     the new build itself, so by the time the user next clicks the shortcut the
rem     app is already up — the old version of this script saw that and returned
rem     immediately, which is why the button stayed missing after an update.
setlocal

set "ELECTRON_RUN_AS_NODE="
set "TOOL=%~dp0"
set "DSH_EXE=D:\Dev Tools\DeepSeek Harness\DeepSeek Harness.exe"
set "LOG=%TEMP%\dsh-restart-guard.log"

if not exist "%DSH_EXE%" goto missing

rem `node` is not on PATH for a shortcut launched from Explorer, so prefer the
rem copy bundled with the application itself.
set "NODE=D:\Dev Tools\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
if not exist "%NODE%" set "NODE=node"

rem `verify` is read-only and passes only when both entries are the payload. It is
rem safe to run while the app is open: rewriting app.asar in place changes no
rem offsets, and the new menu appears on the next start.
"%NODE%" "%TOOL%lib\apply.cjs" verify >"%LOG%" 2>&1
if not errorlevel 1 goto check_running

echo [DSH] 重启按钮补丁不在当前版本里，正在重新安装...
"%NODE%" "%TOOL%lib\apply.cjs" apply >>"%LOG%" 2>&1
if errorlevel 1 echo [DSH] 补丁安装失败，应用仍会启动。日志：%LOG%

:check_running
rem Only now decide whether to start anything. Absolute paths: a shell that puts
rem its own find first on PATH would answer instead of the Windows one.
"%SystemRoot%\System32\tasklist.exe" /FI "IMAGENAME eq DeepSeek Harness.exe" /NH 2>nul | "%SystemRoot%\System32\find.exe" /I "DeepSeek Harness.exe" >nul
if not errorlevel 1 (
  echo [DSH] 应用已在运行：补丁已修好，重启后菜单生效。
  endlocal
  exit /b 0
)

start "" "%DSH_EXE%" %*
endlocal
exit /b 0

:missing
echo [DSH] 找不到 "%DSH_EXE%"
endlocal
exit /b 1
