#!/bin/bash
# Orbery.app をビルドして dist/ に出力する（Apple Silicon / Intel 両対応のユニバーサル版）
# 必要なもの: Xcode（または Command Line Tools）、bun
# VERSION=0.2.0 ./scripts/build.sh のように指定すると、アプリのバージョンをそれにする
#（指定しなければ app/Info.plist のまま。アプリ内のアップデート確認はこのバージョンと Releases の最新タグを比べる）
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP="$ROOT/dist/Orbery.app"

echo "==> Web (Three.js) をビルド"
cd "$ROOT/web"
bun install --frozen-lockfile
bun run build

echo "==> Swift アプリをビルド"
cd "$ROOT/app"
ARCHS=(--arch arm64 --arch x86_64)
swift build -c release "${ARCHS[@]}"
BIN_DIR="$(swift build -c release "${ARCHS[@]}" --show-bin-path)"

echo "==> .app を組み立て"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources/web"
cp "$BIN_DIR/Orbery" "$APP/Contents/MacOS/Orbery"
cp "$ROOT/app/Info.plist" "$APP/Contents/Info.plist"
if [ -n "${VERSION:-}" ]; then
  VERSION="${VERSION#v}"
  /usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $VERSION" "$APP/Contents/Info.plist"
  /usr/libexec/PlistBuddy -c "Set :CFBundleVersion $VERSION" "$APP/Contents/Info.plist"
fi
cp "$ROOT/app/AppIcon.icns" "$APP/Contents/Resources/AppIcon.icns"
cp -R "$ROOT/web/dist/." "$APP/Contents/Resources/web/"

# 署名なし配布用のアドホック署名（Apple Silicon では必須）
codesign --force --sign - "$APP"

echo "==> zip を作成"
rm -f "$ROOT/dist/Orbery.zip"
ditto -c -k --keepParent "$APP" "$ROOT/dist/Orbery.zip"

echo "完了: $APP"
