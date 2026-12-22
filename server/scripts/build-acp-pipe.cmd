@echo off
setlocal
if "%~1"=="" exit /b 2
if /I not "%VSCMD_ARG_TGT_ARCH%"=="x64" if /I not "%VSCMD_ARG_TGT_ARCH%"=="arm64" exit /b 2
if not exist "%~1\%VSCMD_ARG_TGT_ARCH%\node.lib" exit /b 2
if not exist "%~1\include\node\node_api.h" exit /b 2
set "src=%~dp0..\src\engine\adapters\acp"
cl /nologo /std:c++17 /O2 /EHsc /MD /LD /W4 /I"%~1\include\node" "%src%\secure-pipe.cc" /link /OUT:"%src%\secure-pipe.node" "%~1\%VSCMD_ARG_TGT_ARCH%\node.lib" advapi32.lib
exit /b %errorlevel%
