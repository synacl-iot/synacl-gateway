@echo off
rem Launcher of the self-contained synacl-gateway build for Windows (bin\sgw.cmd and
rem bin\synacl-gateway.cmd): runs the bundled runtime\node.exe on the bundled package (node.exe
rem is kept out of bin\, which is on the user's PATH), and passes the
rem name it was called by on in SYNACL_GATEWAY_ARGV0, so help text can say "sgw" when that is
rem what the user typed. scripts/build-dist.js writes it with CRLF line endings, which cmd.exe
rem needs to find the label below.
rem
rem Its own folder and name are read in a subroutine, where they are right even when the file
rem was started by a quoted name found on PATH. A plain batch file on purpose: it leaves the
rem console title and the caller's environment alone and returns node's exit code. The price is
rem that cmd asks "Terminate batch job (Y/N)?" after Ctrl-C has stopped the gateway.
setlocal
call :find_self
set "SYNACL_GATEWAY_ARGV0=%name%"
"%dp0%..\runtime\node.exe" "%dp0%..\lib\bin\synacl-gateway.js" %*
exit /b %ERRORLEVEL%

:find_self
set "dp0=%~dp0"
set "name=%~n0"
exit /b
