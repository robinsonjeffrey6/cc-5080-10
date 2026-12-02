#!/usr/bin/env bash
# Reproducible provisioning of the independent target runtime used by the
# animation-exchange acceptance tests on Debian 12 (bookworm), arm64/x64.
# Downloads Debian chromium + its library closure as .debs and extracts them
# into $MX_RUNTIME_DIR (default: <repo>/.runtime) WITHOUT root privileges.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUNTIME_DIR="${MX_RUNTIME_DIR:-$REPO_ROOT/.runtime}"
ROOT="$RUNTIME_DIR/root"
CHROME_BIN="$ROOT/usr/lib/chromium/chromium"

PKGS="chromium chromium-common \
 libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libatspi2.0-0 libcups2 libdrm2 \
 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libasound2 \
 libgtk-3-0 libxss1 libxtst6 libxi6 libxrender1 libxext6 libx11-6 libxcb1 libx11-xcb1 \
 libxcb-dri3-0 libxcb-present0 libxcb-sync1 libxcb-randr0 libxcb-shm0 libxcb-xfixes0 \
 libxshmfence1 libwayland-client0 libwayland-cursor0 libwayland-egl1 libwayland-server0 \
 libegl1 libgl1 libgdk-pixbuf-2.0-0 libpango-1.0-0 libpangocairo-1.0-0 libcairo2 \
 libglib2.0-0 libdbus-1-3 libexpat1 libfontconfig1 libfreetype6 libpng16-16 libjpeg62-turbo \
 libwebp7 libharfbuzz0b libharfbuzz-subset0 libpixman-1-0 libuuid1 libbsd0 libbrotli1 \
 libsystemd0 libudev1 libxkbfile1 libnotify4 libsecret-1-0 libpciaccess0 libxcb-util1 \
 libxcb-keysyms1 libxcb-image0 libxcb-render0 libxcb-render-util0 libxcb-composite0 \
 libxcb-cursor0 libxcb-xkb1 libxkbcommon-x11-0 libdatrie1 libthai0 libthai-data \
 libgraphite2-3 libglvnd0 libglx-mesa0 libgles2 libopengl0 \
 libflac12 libxnvctrl0 libavahi-client3 libavahi-common3 libdouble-conversion3 \
 libminizip1 libopenh264-7 libopus0 libpulse0 libogg0 libsndfile1 libvorbis0a \
 libvorbisenc2 libvorbisfile3 libasyncns0 libjson-c5 libmp3lame0 libmpg123-0"

if [[ -x "$CHROME_BIN" && "${1:-}" != "--force" ]]; then
  echo "[setup-runtime] chromium already provisioned at $CHROME_BIN"
  "$CHROME_BIN" --version || true
  exit 0
fi

if ! command -v apt-get >/dev/null 2>&1; then
  echo "[setup-runtime] apt-get not found; install Chromium manually and set MX_CHROME_BIN." >&2
  exit 1
fi

mkdir -p "$RUNTIME_DIR/apt/lists/partial" "$RUNTIME_DIR/apt/cache/archives/partial" \
         "$RUNTIME_DIR/debs" "$ROOT" "$RUNTIME_DIR/chrome-home"
APT_OPTS=(-o Dir::State::Lists="$RUNTIME_DIR/apt/lists"
          -o Dir::Cache="$RUNTIME_DIR/apt/cache"
          -o Debug::NoLocking=true)

echo "[setup-runtime] updating package indices (local apt state)..."
apt-get "${APT_OPTS[@]}" update

echo "[setup-runtime] downloading ${#PKGS} package names..."
( cd "$RUNTIME_DIR/debs" && apt-get "${APT_OPTS[@]}" download $PKGS )

echo "[setup-runtime] extracting debs into $ROOT ..."
for deb in "$RUNTIME_DIR"/debs/*.deb; do
  dpkg-deb -x "$deb" "$ROOT"
done

ARCH_TRIPLET="$(dpkg --print-architecture 2>/dev/null || echo arm64)-linux-gnu"
export LD_LIBRARY_PATH="$ROOT/usr/lib/$ARCH_TRIPLET:$ROOT/usr/lib/$ARCH_TRIPLET/pulseaudio:$ROOT/lib/$ARCH_TRIPLET:$ROOT/usr/lib/chromium${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
CHROME_VERSION="$("$CHROME_BIN" --version 2>/dev/null || echo unknown)"
echo "[setup-runtime] $CHROME_VERSION"

cat > "$RUNTIME_DIR/runtime-versions.json" <<EOF
{
  "provisionedAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "chromium": "$CHROME_VERSION",
  "executablePath": "$CHROME_BIN",
  "libraryPath": "$LD_LIBRARY_PATH",
  "packages": $(ls "$RUNTIME_DIR"/debs/*.deb | xargs -n1 basename | sed 's/\.deb$//' | python3 -c 'import sys,json; print(json.dumps([l.strip() for l in sys.stdin]))')
}
EOF
echo "[setup-runtime] done. Run: npm run test:runtime"
