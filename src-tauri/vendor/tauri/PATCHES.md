# Norea patches to `tauri` 2.13.0

Base crate archive: `tauri-2.13.0.crate` from crates.io
SHA-256: `ad570590a6620bd7a767910958cdc581308bef2ccae4a2b794f0347aa5169b75`

## Summary

1. **Fix Android/mobile IPC response `Channel` leak (`ALooper` `RefBase` strong-refcount overflow)**:
   - On Android, `canUseCustomProtocol` is always `false`, so every `invoke()` returning a JSON object, JSON array, or `Raw` byte buffer calls `Channel::from_callback_fn(webview, callback).send(...)`.
   - Upstream `Channel::from_callback_fn` in `tauri` 2.13.0 still delegates to `Channel::new_with_id`, which under `#[cfg(mobile)]` unconditionally inserts a strong `Channel` clone (capturing `Webview<Wry>` and two `ForeignLooper` handles) into `plugin::mobile::CHANNELS` with no removal path.
   - After ~524,288 `invoke()` calls, Android `libutils.so` `RefBase::decStrong()` hits the 20-bit `MAX_COUNT` (`0xfffff`) limit on `ALooper` and aborts the process (`decStrong() called on <ALooper*> too many times`).
   - `Channel::from_callback_fn` constructs a one-shot response `Channel` without registering in `MOBILE_CHANNELS`.
   - `JavaScriptChannelId::channel_on` likewise avoids unconditional `MOBILE_CHANNELS` registration so pure-Rust `Channel` command arguments drop cleanly and fire `{ end: true }`; channels serialized for native mobile plugins (`Serialize for Channel`) or loaded by `webview::on_message` for mobile plugin commands still register in `MOBILE_CHANNELS`, `Channel::new` retains registration for Rust-created mobile plugin listeners (such as `tauri-plugin-deep-link` and `tauri-plugin-notification`), and `removeListener` unregisters removed mobile listener channels outside the registry mutex.
2. **Gradle build hygiene**:
   - Ignore `/.kotlin` under `mobile/android/.gitignore` so local Android builds do not leave untracked Kotlin compiler session directories inside the vendored crate.
