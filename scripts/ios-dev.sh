#!/usr/bin/env bash
# Use the checked-in Apple project. Keep any Xcode override local to this process.
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ "$(uname -s)" != Darwin ]]; then
    echo "iOS development requires macOS and Xcode." >&2
    exit 1
fi

if [[ -z "${DEVELOPER_DIR:-}" && -d /Applications/Xcode.app/Contents/Developer ]] &&
    [[ "$(xcode-select -p 2>/dev/null || true)" == /Library/Developer/CommandLineTools ]]; then
    export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
fi

if [[ "${1:-}" != --check ]]; then
    exec pnpm tauri ios dev "$@"
fi

node scripts/ios-release-check.mjs
pnpm exec tauri --version
if ! xcodebuild -version; then
    echo "Install and open Xcode, or set DEVELOPER_DIR to the full Xcode developer directory." >&2
    exit 1
fi
xcodebuild -checkFirstLaunchStatus || {
    echo "Open Xcode to complete first launch and install required components." >&2
    exit 1
}
echo "CocoaPods"
pod --version
targets="$(rustup target list --installed)"
for target in aarch64-apple-ios aarch64-apple-ios-sim; do
    if ! grep -Fxq "$target" <<<"$targets"; then
        echo "Missing Rust target. Run rustup target add $target" >&2
        exit 1
    fi
    echo "Rust target $target installed"
done

xcrun --sdk iphoneos --show-sdk-path
xcrun --sdk iphonesimulator --show-sdk-path
xcodebuild -list -project src-tauri/gen/apple/agentero.xcodeproj
xcrun simctl list devices available --json | node -e '
    const { devices } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    const available = Object.entries(devices)
        .filter(([runtime]) => runtime.includes(".iOS-"))
        .flatMap(([runtime, items]) => items.map(device => [runtime, device.name]));
    if (!available.length) {
        console.error("No iOS simulator. Install an iOS runtime in Xcode and create an iPhone simulator.");
        process.exit(1);
    }
    for (const [runtime, name] of available) console.log(runtime.split(".").pop(), name);
'
