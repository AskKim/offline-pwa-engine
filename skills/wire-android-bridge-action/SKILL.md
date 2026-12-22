---
name: wire-android-bridge-action
description: Call an Android WebView native bridge method safely behind IPlatformBridge.
---

# Recipe: Wire a Native Android Bridge Action

1. Detect capabilities via `createPlatformBridge().detectCapabilities()` (`@engine/bridge/platformBridge`).
2. Never check `navigator.userAgent` or `window.AndroidBridge` directly in feature/UI code; route through `IPlatformBridge` so browser fallbacks keep working.
3. Match the method signature and JSON envelope in `android-wrapper/BRIDGE_CONTRACT.md` in `AskKim/Pedigree`.
4. Verify with `npm run typecheck && npm run test`.
