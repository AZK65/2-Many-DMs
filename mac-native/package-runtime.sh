#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
app="$PWD/.local/standalone/2ManyDMs.app"
mkdir -p "$PWD/.local/standalone"
ditto "$PWD/.local/native-mac/2ManyDMs.app" "$app"
resources="$app/Contents/Resources"
cp "$1/runtime.tgz" "$1/source.tgz" mac-native/service.cjs "$resources/"
/usr/libexec/PlistBuddy -c 'Set :CFBundleShortVersionString 0.2.0' "$app/Contents/Info.plist"
/usr/libexec/PlistBuddy -c 'Set :CFBundleVersion 2' "$app/Contents/Info.plist"
/usr/libexec/PlistBuddy -c 'Add :NSMicrophoneUsageDescription string Record voice messages when you choose to use the microphone.' "$app/Contents/Info.plist"
codesign --force --sign "${TMD_MAC_SIGN_IDENTITY:--}" "$app"
codesign --verify --deep --strict "$app"
printf 'Standalone Mac app: %s\n' "$app"
