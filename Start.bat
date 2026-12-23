@echo off
REM VLAM 启动脚本（开发模式）
cd /d "%~dp0"
node --import tsx src/server.ts
