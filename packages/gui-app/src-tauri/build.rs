use std::path::Path;

fn main() {
    // `cargo check` on a fresh clone: the web bundle and the sidecar are build outputs
    // (`bun run --cwd packages/gui/web build`, `bun scripts/build-sidecar.ts`). Make sure the
    // paths tauri-build validates exist so the Rust side can be checked on its own.
    let dist = Path::new("../../gui/web/dist");
    if !dist.join("index.html").exists() {
        std::fs::create_dir_all(dist).expect("create gui/web/dist");
        std::fs::write(
            dist.join("index.html"),
            "<!doctype html><title>OpenSeek</title><p>web app not built yet</p>",
        )
        .expect("write placeholder index.html");
    }
    let target = std::env::var("TARGET").unwrap_or_default();
    let sidecar = format!("binaries/openseek-gui-server-{target}");
    if !Path::new(&sidecar).exists() {
        std::fs::create_dir_all("binaries").expect("create binaries/");
        std::fs::write(&sidecar, "#!/bin/sh\necho 'sidecar not built: run bun scripts/build-sidecar.ts' >&2\nexit 1\n")
            .expect("write placeholder sidecar");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&sidecar, std::fs::Permissions::from_mode(0o755)).ok();
        }
    }
    tauri_build::build()
}
