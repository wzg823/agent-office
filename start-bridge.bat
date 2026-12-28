@echo off
chcp 65001 >nul
title Agent Office Bridge (本地 Harness 状态服务)
cd /d "%~dp0"
echo 正在启动 Agent 办公室本地状态采集服务...
echo 监听地址: http://127.0.0.1:4789  (WebSocket: ws://127.0.0.1:4789)
echo 按 Ctrl+C 可停止服务；如果要无窗口后台运行，请双击 start-bridge-hidden.vbs
echo.
node bridge.mjs
pause
