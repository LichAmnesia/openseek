// Sidecar supervisor for openseek-gui-server. See lib.rs for the protocol.

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Manager};
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;
use tokio::sync::watch;

const SIDECAR: &str = "openseek-gui-server";
/// The devUrl origin from tauri.conf.json. In `tauri dev` the webview loads that URL, so its
/// requests to the sidecar are cross-origin; the server only allows those origins via
/// OPENSEEK_GUI_ALLOWED_ORIGINS (release builds load same-origin tauri:// or the bundled dist).
#[cfg(debug_assertions)]
const DEV_URL_ORIGIN: &str = "http://localhost:5733";
/// Consecutive failed starts before the shell gives up and shows the error page.
const MAX_FAILURES: u32 = 3;
const HEALTH_TIMEOUT: Duration = Duration::from_secs(15);
/// A run that stayed healthy this long resets the failure count.
const STABLE_AFTER: Duration = Duration::from_secs(30);
const TERM_GRACE: Duration = Duration::from_secs(2);

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Connection {
    pub ws_url: String,
    pub http_url: String,
}

#[derive(Clone, Debug)]
enum Status {
    Starting,
    Ready(Connection),
    Failed(String),
}

#[derive(Clone)]
pub struct Supervisor {
    port: u16,
    status: watch::Sender<Status>,
    child: Arc<Mutex<Option<CommandChild>>>,
    stopping: Arc<std::sync::atomic::AtomicBool>,
}

impl Supervisor {
    pub fn new() -> std::io::Result<Self> {
        let (status, _) = watch::channel(Status::Starting);
        Ok(Self {
            port: free_port()?,
            status,
            child: Arc::new(Mutex::new(None)),
            stopping: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        })
    }

    /// Base URLs of the sidecar, known before it starts (the port is picked up front).
    pub fn base_urls(&self) -> (String, String) {
        (format!("http://127.0.0.1:{}/", self.port), format!("ws://127.0.0.1:{}/", self.port))
    }

    pub async fn wait_ready(&self) -> Result<Connection, String> {
        let mut rx = self.status.subscribe();
        loop {
            match &*rx.borrow_and_update() {
                Status::Ready(c) => return Ok(c.clone()),
                Status::Failed(e) => return Err(e.clone()),
                Status::Starting => {}
            }
            rx.changed().await.map_err(|_| "supervisor stopped".to_string())?;
        }
    }

    pub fn start(&self, app: AppHandle) {
        let this = self.clone();
        tauri::async_runtime::spawn(async move { this.supervise(app).await });
    }

    async fn supervise(self, app: AppHandle) {
        let mut failures = 0u32;
        loop {
            if self.stopping.load(std::sync::atomic::Ordering::SeqCst) {
                return;
            }
            self.status.send_replace(Status::Starting);
            let started = Instant::now();
            let outcome = self.run_once(&app).await;
            if self.stopping.load(std::sync::atomic::Ordering::SeqCst) {
                return;
            }
            let healthy_long = matches!(outcome, Ok(())) && started.elapsed() >= STABLE_AFTER;
            failures = if healthy_long { 1 } else { failures + 1 };
            let reason = outcome.err().unwrap_or_else(|| "server exited".into());
            eprintln!("[openseek-gui] sidecar stopped ({reason}); failure {failures}/{MAX_FAILURES}");
            if failures >= MAX_FAILURES {
                let msg = format!("OpenSeek server failed to start {MAX_FAILURES} times: {reason}");
                self.status.send_replace(Status::Failed(msg.clone()));
                show_error_page(&app, &msg);
                return;
            }
            tokio::time::sleep(Duration::from_millis(300 * u64::from(failures))).await;
        }
    }

    /// One sidecar lifetime. Ok(()) = it became healthy and later exited; Err = it never did.
    async fn run_once(&self, app: &AppHandle) -> Result<(), String> {
        let mut cmd = app
            .shell()
            .sidecar(SIDECAR)
            .map_err(|e| format!("sidecar lookup: {e}"))?
            .args(["--port", &self.port.to_string()])
            // A neutral cwd: bun reads bunfig.toml / .env from the cwd even in a compiled binary.
            .current_dir(std::env::var_os("HOME").map(std::path::PathBuf::from).unwrap_or_else(std::env::temp_dir));
        #[cfg(debug_assertions)]
        {
            // Teach the sidecar's originGuard about the dev webview, keeping any origins the
            // shell itself was started with.
            let allowed = match std::env::var("OPENSEEK_GUI_ALLOWED_ORIGINS") {
                Ok(v) if !v.trim().is_empty() => format!("{v},{DEV_URL_ORIGIN}"),
                _ => DEV_URL_ORIGIN.to_string(),
            };
            cmd = cmd.env("OPENSEEK_GUI_ALLOWED_ORIGINS", allowed);
        }
        let (mut rx, child) = cmd.spawn().map_err(|e| format!("spawn: {e}"))?;
        *self.child.lock().unwrap() = Some(child);

        let addr = SocketAddr::from(([127, 0, 0, 1], self.port));
        let deadline = Instant::now() + HEALTH_TIMEOUT;
        let mut ready = false;
        loop {
            tokio::select! {
                ev = rx.recv() => match ev {
                    Some(CommandEvent::Stderr(line)) | Some(CommandEvent::Stdout(line)) => {
                        eprintln!("[gui-server] {}", String::from_utf8_lossy(&line).trim_end());
                    }
                    Some(CommandEvent::Terminated(p)) => {
                        *self.child.lock().unwrap() = None;
                        let code = format!("{:?}", p.code);
                        return if ready { Ok(()) } else { Err(format!("exited before ready (code {code})")) };
                    }
                    None => {
                        *self.child.lock().unwrap() = None;
                        return if ready { Ok(()) } else { Err("event stream closed".into()) };
                    }
                    _ => {}
                },
                _ = tokio::time::sleep(Duration::from_millis(50)), if !ready => {
                    if healthz(addr) {
                        ready = true;
                        eprintln!("OPENSEEK_GUI_MARK name=server-ready ms={}", super::elapsed_ms());
                        self.status.send_replace(Status::Ready(Connection {
                            ws_url: format!("ws://127.0.0.1:{}/ws", self.port),
                            http_url: format!("http://127.0.0.1:{}", self.port),
                        }));
                    } else if Instant::now() > deadline {
                        self.kill_child();
                        return Err("health check timed out".into());
                    }
                }
            }
        }
    }

    fn kill_child(&self) {
        if let Some(child) = self.child.lock().unwrap().take() {
            let _ = child.kill();
        }
    }

    /// SIGTERM, short grace period, then SIGKILL.
    pub fn shutdown(&self) {
        self.stopping.store(true, std::sync::atomic::Ordering::SeqCst);
        let Some(child) = self.child.lock().unwrap().take() else { return };
        #[cfg(unix)]
        {
            let pid = child.pid() as libc::pid_t;
            unsafe { libc::kill(pid, libc::SIGTERM) };
            let until = Instant::now() + TERM_GRACE;
            while Instant::now() < until {
                if unsafe { libc::kill(pid, 0) } != 0 {
                    return;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
        }
        let _ = child.kill();
    }
}

fn free_port() -> std::io::Result<u16> {
    Ok(TcpListener::bind(("127.0.0.1", 0))?.local_addr()?.port())
}

fn healthz(addr: SocketAddr) -> bool {
    let Ok(mut s) = TcpStream::connect_timeout(&addr, Duration::from_millis(200)) else { return false };
    let _ = s.set_read_timeout(Some(Duration::from_millis(500)));
    if s.write_all(b"GET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n").is_err() {
        return false;
    }
    let mut head = [0u8; 16];
    matches!(s.read(&mut head), Ok(n) if n >= 12 && &head[9..12] == b"200")
}

fn show_error_page(app: &AppHandle, msg: &str) {
    if let Some(win) = app.get_webview_window("main") {
        let js = format!(
            "document.body.innerHTML='';const p=document.createElement('pre');p.style.cssText='padding:32px;font:14px ui-monospace,monospace;white-space:pre-wrap;color:#f2f2f2;background:#101628;margin:0;min-height:100vh';p.textContent={};document.body.appendChild(p);",
            serde_json::to_string(&format!("{msg}\n\nCheck the log and restart OpenSeek.")).unwrap_or_default()
        );
        let _ = win.eval(&js);
    }
}
