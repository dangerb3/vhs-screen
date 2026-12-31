#!/usr/bin/env bash
# Запускает локальный сервер и открывает VHS-экран в браузере
cd "$(dirname "$0")"
PORT="${PORT:-8080}"
(sleep 1; xdg-open "http://localhost:$PORT" >/dev/null 2>&1) &
exec python3 -m http.server "$PORT" --bind 127.0.0.1
