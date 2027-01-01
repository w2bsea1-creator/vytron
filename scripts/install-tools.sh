#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# Vytron tool bootstrap: installs aria2c, yt-dlp and ffmpeg without root.
#
# Strategy (first hit wins, no compilation, works on stock Linux/macOS images):
#   aria2c : system package manager -> npm static build (@naria2/linux-x64)
#            -> GitHub static release (dmesg00/aria2-static-builds)
#   yt-dlp : pip (user) -> pipx -> GitHub release binary
#   ffmpeg : system package manager -> npm static build (@ffmpeg-installer/*)
#
# Binaries are installed into ~/.local/bin (or ./bin if that is not on PATH),
# which the Vytron server searches automatically.
# ---------------------------------------------------------------------------
set -uo pipefail

BLUE='\033[1;34m'; GREEN='\033[1;32m'; YELLOW='\033[1;33m'; RED='\033[1;31m'; OFF='\033[0m'
say()  { printf "${BLUE}▸${OFF} %s\n" "$*"; }
ok()   { printf "${GREEN}✓${OFF} %s\n" "$*"; }
warn() { printf "${YELLOW}!${OFF} %s\n" "$*"; }
die()  { printf "${RED}✗${OFF} %s\n" "$*"; }

OS="$(uname -s)"
ARCH="$(uname -m)"
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

install_dir() {
  if [ -n "${VYTRON_BIN_DIR:-}" ]; then echo "$VYTRON_BIN_DIR"; return; fi
  # User-local first (no root, keeps the repo clean); ./bin only if $HOME is unusable.
  if mkdir -p "$HOME/.local/bin" 2>/dev/null && [ -w "$HOME/.local/bin" ]; then
    echo "$HOME/.local/bin"
  else
    echo "$ROOT_DIR/bin"
  fi
}

BIN_DIR="$(install_dir)"
mkdir -p "$BIN_DIR" "$ROOT_DIR/data" "$ROOT_DIR/downloads"

have() { command -v "$1" >/dev/null 2>&1; }
sudo_cmd() { if [ "$(id -u)" = "0" ]; then echo ""; elif have sudo && sudo -n true 2>/dev/null; then echo "sudo"; else echo ""; fi; }
NPM_TMP="$(mktemp -d 2>/dev/null || echo /tmp/vytron-npm)"
trap 'rm -rf "$NPM_TMP" 2>/dev/null' EXIT

# --------------------------------------------------------------- package mgrs
pkg_install() {
  local pkg_aria="$1" pkg_ffmpeg="$2" SUDO
  SUDO="$(sudo_cmd)"
  if have apt-get; then
    $SUDO apt-get update -qq >/dev/null 2>&1
    $SUDO apt-get install -y -qq $pkg_aria $pkg_ffmpeg >/dev/null 2>&1
  elif have dnf; then $SUDO dnf install -y -q $pkg_aria $pkg_ffmpeg >/dev/null 2>&1
  elif have yum; then $SUDO yum install -y -q $pkg_aria $pkg_ffmpeg >/dev/null 2>&1
  elif have pacman; then $SUDO pacman -Sy --noconfirm --quiet $pkg_aria $pkg_ffmpeg >/dev/null 2>&1
  elif have apk; then $SUDO apk add --no-cache $pkg_aria $pkg_ffmpeg >/dev/null 2>&1
  elif have brew; then brew install $pkg_aria $pkg_ffmpeg >/dev/null 2>&1
  elif have zypper; then $SUDO zypper --quiet install -y $pkg_aria $pkg_ffmpeg >/dev/null 2>&1
  else return 1
  fi
}

# -------------------------------------------------------------------- aria2c
install_aria2() {
  if have aria2c; then ok "aria2c already present ($(aria2c --version | head -n1))"; return 0; fi
  say "Installing aria2c…"

  if pkg_install aria2 ffmpeg >/dev/null 2>&1 && have aria2c; then
    ok "aria2c installed via system package manager"
    return 0
  fi

  # npm ships a statically linked aria2 build for the current platform.
  if have npm; then
    local pkg=""
    case "$OS:$ARCH" in
      Linux:x86_64|Linux:amd64)  pkg="@naria2/linux-x64" ;;
      Linux:aarch64|Linux:arm64) pkg="@naria2/linux-arm64" ;;
      Darwin:x86_64)             pkg="@naria2/darwin-x64" ;;
      Darwin:arm64)              pkg="@naria2/darwin-arm64" ;;
    esac
    if [ -n "$pkg" ]; then
      say "Trying $pkg (prebuilt static binary)…"
      ( cd "$NPM_TMP" && npm init -y >/dev/null 2>&1 && \
        npm install --no-audit --no-fund --silent "$pkg" >/dev/null 2>&1 ) || true
      local found
      found="$(find "$NPM_TMP/node_modules" -type f -name aria2c 2>/dev/null | head -n1)"
      if [ -n "$found" ]; then
        cp "$found" "$BIN_DIR/aria2c" && chmod +x "$BIN_DIR/aria2c"
        ok "aria2c installed to $BIN_DIR/aria2c"
        return 0
      fi
    fi
  fi

  # Static release build (Linux only).
  if [ "$OS" = "Linux" ] && have curl; then
    local url
    case "$ARCH" in
      x86_64|amd64) url="https://github.com/dmesg00/aria2-static-builds/releases/download/v1.37.0/aria2-1.37.0-linux-gnu-64bit-build1.tar.bz2" ;;
      aarch64|arm64) url="https://github.com/dmesg00/aria2-static-builds/releases/download/v1.37.0/aria2-1.37.0-linux-gnu-arm-rbpi-build1.tar.bz2" ;;
      *) url="" ;;
    esac
    if [ -n "$url" ]; then
      say "Downloading static aria2 build…"
      ( cd "$NPM_TMP" && curl -fsSL -o aria2.tar.bz2 "$url" && tar xjf aria2.tar.bz2 ) >/dev/null 2>&1
      local found
      found="$(find "$NPM_TMP" -type f -name aria2c 2>/dev/null | head -n1)"
      if [ -n "$found" ]; then
        cp "$found" "$BIN_DIR/aria2c" && chmod +x "$BIN_DIR/aria2c"
        ok "aria2c installed to $BIN_DIR/aria2c"
        return 0
      fi
    fi
  fi

  warn "Could not install aria2c automatically."
  warn "  Ubuntu/Debian : sudo apt install aria2"
  warn "  macOS         : brew install aria2"
  return 1
}

# --------------------------------------------------------------------- yt-dlp
install_ytdlp() {
  if have yt-dlp; then ok "yt-dlp already present ($(yt-dlp --version))"; return 0; fi
  say "Installing yt-dlp…"

  local pip=""
  for candidate in pip3 pip python3 python; do
    if have "$candidate"; then
      if "$candidate" -m pip --version >/dev/null 2>&1; then pip="$candidate -m pip"; break; fi
    fi
  done

  if [ -n "$pip" ]; then
    # --break-system-packages is required on PEP-668 distros (Debian 12+, Ubuntu 23.04+).
    $pip install --user --upgrade --quiet --no-warn-script-location yt-dlp >/dev/null 2>&1 \
      || $pip install --user --upgrade --quiet --break-system-packages --no-warn-script-location yt-dlp >/dev/null 2>&1 \
      || true
    if have yt-dlp; then ok "yt-dlp installed via pip ($(yt-dlp --version))"; return 0; fi
    local pyver
    pyver="$(python3 -c 'import sys;print(f"{sys.version_info[0]}.{sys.version_info[1]}")' 2>/dev/null || echo 3)"
    if [ -f "$HOME/.local/lib/python$pyver/site-packages/yt_dlp/__init__.py" ]; then
      printf '#!/bin/sh\nexec python3 -m yt_dlp "$@"\n' > "$BIN_DIR/yt-dlp"
      chmod +x "$BIN_DIR/yt-dlp"
      ok "yt-dlp installed to $BIN_DIR/yt-dlp (module wrapper)"
      return 0
    fi
  fi

  if have curl; then
    say "Falling back to the standalone yt-dlp binary…"
    local name="yt-dlp"
    case "$OS" in
      Darwin) name="yt-dlp_macos" ;;
      Linux)  case "$ARCH" in aarch64|arm64) name="yt-dlp_linux_aarch64" ;; *) name="yt-dlp_linux" ;; esac ;;
    esac
    if curl -fsSL --retry 2 -o "$BIN_DIR/yt-dlp" "https://github.com/yt-dlp/yt-dlp/releases/latest/download/$name"; then
      chmod +x "$BIN_DIR/yt-dlp"
      ok "yt-dlp installed to $BIN_DIR/yt-dlp"
      return 0
    fi
  fi

  warn "Could not install yt-dlp automatically. Try: pipx install yt-dlp"
  return 1
}

# ---------------------------------------------------------------------- ffmpeg
install_ffmpeg() {
  if have ffmpeg; then ok "ffmpeg already present"; return 0; fi
  say "Installing ffmpeg (needed to merge video+audio and extract MP3)…"

  if pkg_install ffmpeg ffmpeg >/dev/null 2>&1 && have ffmpeg; then
    ok "ffmpeg installed via system package manager"
    return 0
  fi

  if have npm && [ "$OS" = "Linux" ]; then
    local pkg=""
    case "$ARCH" in
      x86_64|amd64)  pkg="@ffmpeg-installer/linux-x64" ;;
      aarch64|arm64) pkg="@ffmpeg-installer/linux-arm64" ;;
    esac
    if [ -n "$pkg" ]; then
      ( cd "$NPM_TMP" && npm init -y >/dev/null 2>&1 && npm install --no-audit --no-fund --silent "$pkg" >/dev/null 2>&1 ) || true
      local found
      found="$(find "$NPM_TMP/node_modules" -type f -name ffmpeg 2>/dev/null | head -n1)"
      if [ -n "$found" ]; then
        cp "$found" "$BIN_DIR/ffmpeg" && chmod +x "$BIN_DIR/ffmpeg"
        ok "ffmpeg installed to $BIN_DIR/ffmpeg"
        return 0
      fi
    fi
  fi

  warn "ffmpeg missing — video/audio merging and audio extraction will be unavailable."
  return 1
}

# ------------------------------------------------------------------------ run
case "${1:-all}" in
  aria2) install_aria2 ;;
  ytdlp) install_ytdlp ;;
  ffmpeg) install_ffmpeg ;;
  *) install_aria2; install_ytdlp; install_ffmpeg ;;
esac

printf '\n'
say "Summary"
for tool in aria2c yt-dlp ffmpeg; do
  if p="$("$BIN_DIR/$tool" --version 2>/dev/null | head -n1)"; then
    ok "$tool  ($BIN_DIR/$tool)"
  elif have "$tool"; then
    ok "$tool  ($(command -v "$tool"))"
  else
    warn "$tool missing"
  fi
done
printf '\n  Binaries directory: %s\n  Add it to PATH if needed:\n    export PATH="%s:$PATH"\n\n' "$BIN_DIR" "$BIN_DIR"
