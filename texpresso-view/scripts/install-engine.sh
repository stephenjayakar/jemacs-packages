#!/usr/bin/env bash
set -euo pipefail

# Build and install the patched TeXpresso engine (stefanoconiglio/texpresso,
# branch `texpresso-view`) needed by jemacs-packages/texpresso-view.
#
# Installs `texpresso` and `texpresso-xetex` into BIN_DIR (default ~/.local/bin).

BIN_DIR="${BIN_DIR:-$HOME/.local/bin}"
SRC_DIR="${TEXPRESSO_SRC_DIR:-$HOME/.local/share/texpresso-view-src}"
REPO_URL="${TEXPRESSO_REPO_URL:-https://github.com/stefanoconiglio/texpresso.git}"
BRANCH="${TEXPRESSO_BRANCH:-texpresso-view}"

if [[ "$(uname)" == "Darwin" ]]; then
  if ! command -v brew >/dev/null 2>&1; then
    echo "Homebrew is required on macOS to install mupdf-tools and SDL2." >&2
    exit 1
  fi
  for pkg in mupdf-tools sdl2; do
    if ! brew list "$pkg" >/dev/null 2>&1; then
      echo "Installing missing Homebrew dependency: $pkg"
      brew install "$pkg"
    fi
  done
fi

if [[ -d "$SRC_DIR/.git" ]]; then
  echo "Updating existing checkout in $SRC_DIR..."
  git -C "$SRC_DIR" fetch origin "$BRANCH"
  git -C "$SRC_DIR" checkout "$BRANCH"
  git -C "$SRC_DIR" reset --hard "origin/$BRANCH"
else
  mkdir -p "$(dirname "$SRC_DIR")"
  echo "Cloning $REPO_URL ($BRANCH) into $SRC_DIR..."
  git clone --depth 1 -b "$BRANCH" "$REPO_URL" "$SRC_DIR"
fi

echo "Building texpresso and texpresso-xetex..."
make -C "$SRC_DIR" all

mkdir -p "$BIN_DIR"
cp "$SRC_DIR/build/texpresso" "$SRC_DIR/build/texpresso-xetex" "$BIN_DIR/"
echo "Installed:"
echo "  $BIN_DIR/texpresso"
echo "  $BIN_DIR/texpresso-xetex"
