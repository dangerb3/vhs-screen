#!/usr/bin/env bash
# Добавляет «VHS-экран» в меню приложений (GNOME/KDE и т. п.)
set -e
DIR="$(cd "$(dirname "$0")" && pwd)"
ELECTRON="$DIR/node_modules/electron/dist/electron"
[ -x "$ELECTRON" ] || { echo "Сначала: npm run setup"; exit 1; }
mkdir -p ~/.local/share/applications
cat > ~/.local/share/applications/vhs-screen.desktop <<DESK
[Desktop Entry]
Type=Application
Name=VHS-экран
Comment=Любое видео как старая VHS-кассета
Exec="$ELECTRON" "$DIR"
Icon=$DIR/icon.png
Terminal=false
Categories=AudioVideo;Video;Player;
StartupWMClass=vhs-screen
DESK
update-desktop-database ~/.local/share/applications 2>/dev/null || true
echo "Готово: VHS-экран появился в меню приложений"
