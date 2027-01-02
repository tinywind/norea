# Vendored crate maintenance

The Rust host selects these local sources in `src-tauri/Cargo.toml`. The linked
notes identify each base archive by SHA-256 and describe the local changes.

| Crate | Base | Patch record | Upstream status and removal check |
| --- | --- | --- | --- |
| openvpn-connect-sys | 0.1.2 | [Native source notes](../src-tauri/vendor/openvpn-connect-sys/PATCHES.md) | The OpenVPN Core and Asio revisions are pinned. On a crate upgrade, compare the frame-aware TUN allocation, crypto policy and native compatibility changes. Run packet and certificate tests on supported targets before dropping local changes. |
| tao | 0.38.0 | [Android looper ownership](../src-tauri/vendor/tao/PATCHES.md) | Carried locally. Check the next upstream Android event-loop proxy for shared looper ownership and verify repeated proxy cloning on a device. |
| tauri | 2.13.0 | [Mobile channel lifetime](../src-tauri/vendor/tauri/PATCHES.md) | Carried locally. Check one-shot channel cleanup and native listener lifetime together before removing the patch. |
| wry | 0.58.2 | [Android evaluation callbacks and WebView recovery](../src-tauri/vendor/wry/PATCHES.md) | Carried locally. Upstream 0.58.2 fixed destroyed-activity lookup in `get_webview`; check fire-and-forget registration, callback lock scope, JNI error cleanup, and Android `clear_webview`/`recreate_webview` render-process recovery hooks in the candidate release. |

At dependency review, compare the candidate crate archive with the documented
base and patch. Record any matching upstream issue, PR or released commit in
the crate note. Remove the Cargo override only after the replacement passes
the relevant platform checks.
