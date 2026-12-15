@echo off
rem Launcher of the self-contained synacl-gateway build for Windows (bin\sgw.cmd and
rem bin\synacl-gateway.cmd): runs the bundled node.exe on the bundled package, and passes the
rem name it was called by on in SYNACL_GATEWAY_ARGV0, so help text can say "sgw" when that is
rem what the user typed. scripts/build-dist.js writes it with CRLF line endings, which cmd.exe
rem needs to find the labels below.
rem
rem Its own folder and name are read in a subroutine, where they are right even when the file
rem was started by a quoted name found on PATH. The last line ends this batch file before node
rem starts (a goto to a label that does not exist), as npm's own .cmd shims do: Ctrl-C then stops
rem the gateway without cmd asking "Terminate batch job (Y/N)?", and node's exit code is the
rem command's. In a cmd.exe window SYNACL_GATEWAY_ARGV0 stays set afterwards; only this
rem program reads it.
goto start
:find_self
set "dp0=%~dp0"
set "name=%~n0"
exit /b
:start
setlocal
call :find_self
endlocal & set "SYNACL_GATEWAY_ARGV0=%name%" & goto #_undefined_# 2>nul || title %COMSPEC% & "%dp0%node.exe" "%dp0%..\lib\bin\synacl-gateway.js" %*
