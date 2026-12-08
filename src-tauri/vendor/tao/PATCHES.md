# Norea patches to `tao` 0.38.0

Base crate archive: `tao-0.38.0.crate` from crates.io
SHA-256: `018765afffb658648fbdfa825af8f117ceee0499296811802d8359663932e7b7`

## Summary

1. **Share `Arc<ForeignLooper>` across Android `EventLoopProxy` instances**:
   - Upstream Android `EventLoopProxy` still holds `ndk::looper::ForeignLooper` by value in `tao` 0.38.0, causing every `EventLoop::create_proxy()` and `EventLoopProxy::clone()` (and therefore every `AppHandle` and `Webview` clone in Tauri) to call `ALooper_acquire()`, incrementing Android `libutils.so` `RefBase`'s 20-bit strong refcount (`MAX_COUNT = 0xfffff`).
   - `EventLoop` acquires a single shared `Arc<ForeignLooper>` at initialization and clones that `Arc` into every `EventLoopProxy`, bounding native `ALooper` strong references to a constant regardless of how many handles coexist.
