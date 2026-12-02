@echo off
rem Embeds the newest image in assets\ as the portrait, then opens the app.
cd /d "%~dp0"
python tools\set_portrait.py
if errorlevel 1 pause
start "" "%~dp0index.html"
