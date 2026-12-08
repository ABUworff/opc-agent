@echo off
rem Relay 2.0 cargo wrapper: cargo PATH + vcvars64 + workspace cwd + cargo %*
set "PATH=%USERPROFILE%\.cargo\bin;%PATH%"
call "E:\toolchains\VSBuildTools\VC\Auxiliary\Build\vcvars64.bat" >nul 2>&1
if errorlevel 1 ( echo [cargo-env] vcvars failed & exit /b 90 )
cd /d "D:\desktop\Relay-2.0.0-integrated"
cargo %*
exit /b %ERRORLEVEL%
