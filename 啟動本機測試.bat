@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在啟動德安台灣本機叫件測試伺服器...
python local_booking_server.py --open
pause
