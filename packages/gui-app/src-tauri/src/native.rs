// Native desktop integrations for the web view (F06): folder/file pickers, system
// notifications, and handing allow-listed URLs to the OS (browser, editor deep
// links; opening files in editors and revealing in Finder goes through the server's
// launchEditor RPC instead). Implemented with the platform's own tools (osascript /
// notify-send / PowerShell / zenity) so the shell needs no extra Tauri plugins and
// no capability entries beyond `core:default` — every command here is an app
// command, which the webview may always invoke. Inputs are validated before
// anything is spawned; a cancelled picker reports `None`, a refused open `false`.

use std::io::Write;
use std::path::Path;
use std::process::{Command, Output, Stdio};

/// Picked files larger than this come back with an empty `text` (upstream's cap).
const PICKED_FILE_TEXT_MAX_BYTES: u64 = 256 * 1024;

/// The `goto` editors, which share VS Code's `file:line:col` addressing and open a
/// local file as `<scheme>://file/<absolute path>` (contracts' `LOCAL_FILE_LINK_SCHEMES`).
const LOCAL_FILE_LINK_SCHEMES: &[&str] = &["cursor", "vscode", "vscode-insiders", "vscodium"];

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GuiPickedFile {
    pub path: String,
    pub name: String,
    pub size: u64,
    pub text: String,
}

/// Spawns a program and captures its output. `Err` only means the program could
/// not be spawned; a non-zero exit is a normal `Ok` (pickers report cancel that
/// way, so callers treat it as "no result").
fn spawn_captured(program: &str, args: &[&str], stdin: Option<&str>) -> std::io::Result<Output> {
    let mut child = Command::new(program)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    if let (Some(data), Some(mut pipe)) = (stdin, child.stdin.take()) {
        // Writing fails only if the program exited early; its status decides.
        let _ = pipe.write_all(data.as_bytes());
    }
    child.wait_with_output()
}

fn succeeded(output: &Output) -> bool {
    output.status.success()
}

fn stdout_text(output: &Output) -> String {
    String::from_utf8_lossy(&output.stdout).into_owned()
}

/// Windows PowerShell reads its script from stdin, which keeps quoting simple.
#[cfg(target_os = "windows")]
fn powershell(script: &str) -> std::io::Result<Output> {
    spawn_captured(
        "powershell",
        &["-NoProfile", "-NonInteractive", "-Command", "-"],
        Some(script),
    )
}

/// Escapes a value for an AppleScript double-quoted string literal.
fn apple_script_string(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for ch in value.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' | '\r' => out.push(' '),
            c if (c as u32) < 0x20 || c == '\u{7f}' => {}
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// Escapes a value for a PowerShell single-quoted string literal.
#[cfg(target_os = "windows")]
fn powershell_string(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('\'');
    for ch in value.chars() {
        match ch {
            '\'' => out.push_str("''"),
            '\n' | '\r' => out.push(' '),
            c if (c as u32) < 0x20 || c == '\u{7f}' => {}
            c => out.push(c),
        }
    }
    out.push('\'');
    out
}

fn existing_directory(path: Option<&str>) -> Option<&str> {
    let path = path?.trim();
    if path.is_empty() || !Path::new(path).is_dir() {
        return None;
    }
    Some(path)
}

/// Splits picker output (one path per line) into owned paths.
fn split_lines(output: &str) -> Vec<String> {
    output
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(str::to_owned)
        .collect()
}

fn existing_files(paths: Vec<String>) -> Option<Vec<String>> {
    let paths: Vec<String> = paths.into_iter().filter(|p| Path::new(p).exists()).collect();
    if paths.is_empty() {
        None
    } else {
        Some(paths)
    }
}

#[cfg(target_os = "macos")]
fn pick_directory_platform(initial_path: Option<&str>) -> Option<String> {
    let mut chooser = String::from("choose folder");
    if let Some(default) = existing_directory(initial_path) {
        chooser.push_str(&format!(
            " default location (POSIX file {})",
            apple_script_string(default)
        ));
    }
    let script = format!("set theChoice to {chooser}\nreturn POSIX path of theChoice\n");
    let output = spawn_captured("osascript", &["-e", &script], None).ok()?;
    if !succeeded(&output) {
        return None;
    }
    directory_path(&stdout_text(&output))
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
/// A picked folder as the other platforms report it: trimmed, without AppleScript's trailing '/'.
fn directory_path(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let path = trimmed.trim_end_matches('/');
    Some(if path.is_empty() { "/".to_owned() } else { path.to_owned() })
}

/// `choose file of type {...}` accepts plain filename extensions on current macOS.
#[cfg(target_os = "macos")]
fn apple_script_type_filter(extensions: Option<&[String]>) -> Option<String> {
    let extensions = extensions?;
    if extensions.is_empty() {
        return None;
    }
    let quoted: Vec<String> = extensions
        .iter()
        .map(|extension| apple_script_string(extension))
        .collect();
    Some(format!(" of type {{{}}}", quoted.join(", ")))
}

#[cfg(target_os = "macos")]
fn pick_files_platform(
    initial_path: Option<&str>,
    extensions: Option<&[String]>,
    multiple: bool,
) -> Option<Vec<String>> {
    let mut script = String::from("set theChoices to choose file");
    if let Some(filter) = apple_script_type_filter(extensions) {
        script.push_str(&filter);
    }
    if let Some(default) = existing_directory(initial_path) {
        script.push_str(&format!(
            " default location (POSIX file {})",
            apple_script_string(default)
        ));
    }
    if multiple {
        script.push_str(" with multiple selections allowed");
    }
    script.push_str(
        "\nset theOutput to \"\"\nrepeat with anItem in theChoices\n\
         set theOutput to theOutput & (POSIX path of anItem) & linefeed\nend repeat\n\
         return theOutput\n",
    );
    let output = spawn_captured("osascript", &["-e", &script], None).ok()?;
    if !succeeded(&output) {
        return None;
    }
    existing_files(split_lines(&stdout_text(&output)))
}

#[cfg(target_os = "windows")]
fn pick_directory_platform(initial_path: Option<&str>) -> Option<String> {
    // `powershell_string("")` is the empty PowerShell literal `''`.
    let initial = powershell_string(existing_directory(initial_path).unwrap_or(""));
    let script = format!(
        r#"[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms | Out-Null
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description = 'Choose a folder'
if ({initial} -ne '') {{ $dialog.SelectedPath = {initial} }}
if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {{
    [Console]::Out.Write($dialog.SelectedPath)
}}
"#
    );
    let output = powershell(&script).ok()?;
    if !succeeded(&output) {
        return None;
    }
    let path = stdout_text(&output).trim().to_owned();
    if path.is_empty() {
        None
    } else {
        Some(path)
    }
}

/// Extensions reach the PowerShell filter through a single-quoted string, so only
/// plain alphanumeric ones survive; anything else is dropped.
#[cfg(target_os = "windows")]
fn safe_extensions(extensions: Option<&[String]>) -> Vec<String> {
    extensions
        .map(|extensions| {
            extensions
                .iter()
                .filter(|extension| {
                    !extension.is_empty()
                        && extension.chars().all(|c| c.is_ascii_alphanumeric())
                })
                .cloned()
                .collect()
        })
        .unwrap_or_default()
}

#[cfg(target_os = "windows")]
fn powershell_filter(extensions: &[String]) -> String {
    if extensions.is_empty() {
        return "All files (*.*)|*.*".to_owned();
    }
    let joined = extensions
        .iter()
        .map(|extension| format!("*.{extension}"))
        .collect::<Vec<String>>()
        .join(";");
    format!("Files ({joined})|{joined}|All files (*.*)|*.*")
}

#[cfg(target_os = "windows")]
fn pick_files_platform(
    initial_path: Option<&str>,
    extensions: Option<&[String]>,
    multiple: bool,
) -> Option<Vec<String>> {
    let script = format!(
        r#"[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms | Out-Null
$dialog = New-Object System.Windows.Forms.OpenFileDialog
$dialog.Multiselect = {multiselect}
$dialog.Filter = '{filter}'
if ({initial} -ne '') {{ $dialog.InitialDirectory = {initial} }}
if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {{
    [Console]::Out.Write(($dialog.FileNames -join "`n"))
}}
"#,
        multiselect = if multiple { "$true" } else { "$false" },
        filter = powershell_filter(&safe_extensions(extensions)),
        initial = powershell_string(existing_directory(initial_path).unwrap_or("")),
    );
    let output = powershell(&script).ok()?;
    if !succeeded(&output) {
        return None;
    }
    existing_files(split_lines(&stdout_text(&output)))
}

#[cfg(target_os = "linux")]
fn zenity_filter(extensions: Option<&[String]>) -> Option<String> {
    let extensions = extensions?;
    if extensions.is_empty() {
        return None;
    }
    let patterns: Vec<String> = extensions
        .iter()
        .map(|extension| format!("*.{extension}"))
        .collect();
    Some(format!("Files | {}", patterns.join(" ")))
}

/// kdialog filters read `<patterns>|<description>`, the reverse of zenity's.
#[cfg(target_os = "linux")]
fn kdialog_filter(extensions: Option<&[String]>) -> Option<String> {
    let extensions = extensions?;
    if extensions.is_empty() {
        return None;
    }
    let patterns: Vec<String> = extensions
        .iter()
        .map(|extension| format!("*.{extension}"))
        .collect();
    Some(format!("{}|Files", patterns.join(" ")))
}

#[cfg(target_os = "linux")]
fn pick_directory_platform(initial_path: Option<&str>) -> Option<String> {
    let default = existing_directory(initial_path).map(|path| format!("--filename={path}"));
    let mut args: Vec<String> = vec!["--file-selection".into(), "--directory".into()];
    if let Some(default) = default {
        args.push(default);
    }
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let output = spawn_captured("zenity", &args, None);
    match output {
        Ok(output) if succeeded(&output) => {
            let path = stdout_text(&output).trim().to_owned();
            if path.is_empty() {
                None
            } else {
                Some(path)
            }
        }
        // zenity missing: fall back to kdialog; a cancel stays a cancel.
        Err(_) => {
            let default = existing_directory(initial_path).unwrap_or(".");
            let output = spawn_captured("kdialog", &["--getexistingdirectory", default], None).ok()?;
            if !succeeded(&output) {
                return None;
            }
            let path = stdout_text(&output).trim().to_owned();
            if path.is_empty() {
                None
            } else {
                Some(path)
            }
        }
        Ok(_) => None,
    }
}

#[cfg(target_os = "linux")]
fn pick_files_platform(
    initial_path: Option<&str>,
    extensions: Option<&[String]>,
    multiple: bool,
) -> Option<Vec<String>> {
    let filter = zenity_filter(extensions);
    let default = existing_directory(initial_path).map(|path| format!("--filename={path}"));
    let mut args: Vec<String> = vec!["--file-selection".into()];
    if multiple {
        args.push("--multiple".into());
    }
    if let Some(filter) = filter {
        args.push(format!("--file-filter={filter}"));
    }
    if let Some(default) = default {
        args.push(default);
    }
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    match spawn_captured("zenity", &args, None) {
        Ok(output) if succeeded(&output) => existing_files(split_lines(&stdout_text(&output))),
        // zenity missing: fall back to kdialog; a cancel stays a cancel.
        Err(_) => {
            let default = existing_directory(initial_path).unwrap_or(".");
            let filter = kdialog_filter(extensions);
            let mut kdialog_args: Vec<&str> = vec!["--getopenfilename", default];
            if multiple {
                kdialog_args.extend(["--multiple", "--separate-output"]);
            }
            if let Some(filter) = filter.as_deref() {
                kdialog_args.push(filter);
            }
            let output = spawn_captured("kdialog", &kdialog_args, None).ok()?;
            if !succeeded(&output) {
                return None;
            }
            existing_files(split_lines(&stdout_text(&output)))
        }
        Ok(_) => None,
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
fn pick_directory_platform(_initial_path: Option<&str>) -> Option<String> {
    None
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
fn pick_files_platform(
    _initial_path: Option<&str>,
    _extensions: Option<&[String]>,
    _multiple: bool,
) -> Option<Vec<String>> {
    None
}

fn picked_file(path: &str, include_text: bool) -> GuiPickedFile {
    let candidate = Path::new(path);
    let name = candidate
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_owned());
    let size = std::fs::metadata(candidate).map(|meta| meta.len()).unwrap_or(0);
    let text = if include_text && size <= PICKED_FILE_TEXT_MAX_BYTES {
        std::fs::read_to_string(candidate).unwrap_or_default()
    } else {
        String::new()
    };
    GuiPickedFile {
        path: path.to_owned(),
        name,
        size,
        text,
    }
}

#[tauri::command]
pub async fn gui_pick_directory(initial_path: Option<String>) -> Option<String> {
    tauri::async_runtime::spawn_blocking(move || pick_directory_platform(initial_path.as_deref()))
        .await
        .ok()
        .and_then(|picked| picked)
}

#[tauri::command]
pub async fn gui_pick_files(
    initial_path: Option<String>,
    extensions: Option<Vec<String>>,
    multiple: bool,
    include_text: bool,
) -> Option<Vec<GuiPickedFile>> {
    let picked = tauri::async_runtime::spawn_blocking(move || {
        pick_files_platform(
            initial_path.as_deref(),
            extensions.as_deref(),
            multiple,
        )
    })
    .await
    .ok()
    .and_then(|picked| picked)?;
    Some(
        picked
            .iter()
            .map(|path| picked_file(path, include_text))
            .collect(),
    )
}

#[tauri::command]
pub async fn gui_show_notification(title: String, body: String) -> bool {
    tauri::async_runtime::spawn_blocking(move || show_notification(&title, &body))
        .await
        .unwrap_or(false)
}

#[cfg(target_os = "macos")]
fn show_notification(title: &str, body: &str) -> bool {
    let script = format!(
        "display notification {} with title {}",
        apple_script_string(body),
        apple_script_string(title),
    );
    match spawn_captured("osascript", &["-e", &script], None) {
        Ok(output) => succeeded(&output),
        Err(_) => false,
    }
}

#[cfg(target_os = "linux")]
fn show_notification(title: &str, body: &str) -> bool {
    match spawn_captured("notify-send", &[title, body], None) {
        Ok(output) => succeeded(&output),
        Err(_) => false,
    }
}

#[cfg(target_os = "windows")]
fn show_notification(title: &str, body: &str) -> bool {
    let script = format!(
        r#"$icon = New-Object System.Windows.Forms.NotifyIcon
$icon.Icon = [System.Drawing.SystemIcons]::Information
$icon.Visible = $true
$icon.ShowBalloonTip(5000, {title}, {body}, [System.Windows.Forms.ToolTipIcon]::Info)
Start-Sleep -Milliseconds 5500
$icon.Dispose()
"#,
        title = powershell_string(title),
        body = powershell_string(body),
    );
    match powershell(&format!(
        "Add-Type -AssemblyName System.Windows.Forms | Out-Null\n\
         Add-Type -AssemblyName System.Drawing | Out-Null\n{script}"
    )) {
        Ok(output) => succeeded(&output),
        Err(_) => false,
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
fn show_notification(_title: &str, _body: &str) -> bool {
    false
}

fn has_control_characters(value: &str) -> bool {
    value
        .chars()
        .any(|c| (c as u32) < 0x20 || c == '\u{7f}')
}

/// The URL fields the allow-list rules need; `host` is lowercased like WHATWG does.
struct ParsedUrl<'a> {
    scheme: String,
    host: String,
    has_userinfo: bool,
    path: &'a str,
    query: &'a str,
    has_fragment: bool,
}

/// Splits `scheme://[userinfo@]host[:port]/path?query#fragment` far enough for the
/// allow-list checks below. Deliberately stricter than a full parser: anything odd
/// (no `//`, a bad scheme) is refused.
fn parse_url(url: &str) -> Option<ParsedUrl<'_>> {
    let separator = url.find(':')?;
    let scheme = &url[..separator];
    let valid_scheme = !scheme.is_empty()
        && scheme
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '+' || c == '-' || c == '.');
    if !valid_scheme {
        return None;
    }
    let rest = url[separator + 1..].strip_prefix("//")?;
    let (rest, has_fragment) = match rest.find('#') {
        Some(index) => (&rest[..index], true),
        None => (rest, false),
    };
    let (rest, query) = match rest.find('?') {
        Some(index) => (&rest[..index], &rest[index + 1..]),
        None => (rest, ""),
    };
    let (authority, path) = match rest.find('/') {
        Some(index) => (&rest[..index], &rest[index..]),
        None => (rest, ""),
    };
    let (host_port, has_userinfo) = match authority.rfind('@') {
        Some(index) => (&authority[index + 1..], true),
        None => (authority, false),
    };
    let host = host_port.split(':').next().unwrap_or("");
    Some(ParsedUrl {
        scheme: scheme.to_ascii_lowercase(),
        host: host.to_ascii_lowercase(),
        has_userinfo,
        path,
        query,
        has_fragment,
    })
}

/// Query carries a non-empty value for `key`.
fn query_has_value(query: &str, key: &str) -> bool {
    query.split('&').any(|pair| {
        pair.split_once('=')
            .is_some_and(|(pair_key, value)| pair_key == key && !value.is_empty())
    })
}

/// Query keys joined with commas, as `URLSearchParams.keys()` reports them.
fn query_keys(query: &str) -> String {
    query
        .split('&')
        .filter(|pair| !pair.is_empty())
        .map(|pair| pair.split('=').next().unwrap_or(""))
        .collect::<Vec<_>>()
        .join(",")
}

/// Zed embeds [user@]host in the path; reject passwords and ports there.
fn zed_ssh_path_ok(path: &str) -> bool {
    let rest = path.strip_prefix('/').unwrap_or("");
    let rest = match rest.find('@') {
        Some(at) => {
            let user = &rest[..at];
            if user.is_empty() || user.contains(['/', ':']) {
                return false;
            }
            &rest[at + 1..]
        }
        None => rest,
    };
    match rest.find('/') {
        Some(end) => {
            let host = &rest[..end];
            !host.is_empty() && !host.contains([':', '@'])
        }
        None => false,
    }
}

/// The URLs the web view may hand to the OS, mirroring upstream's `parseSafeExternalUrl`
/// (ElectronShell.ts): web links, the editor deep links the UI builds (remote-open links
/// and `goto` editors' local file links) and the MCP app-launch link. Everything else —
/// `file://`, bare paths, unknown schemes — is refused, so the shell never runs a target
/// the page picked.
fn parse_safe_external_url(url: &str) -> Option<String> {
    if has_control_characters(url) {
        return None;
    }
    let parsed = parse_url(url)?;
    let allowed = match parsed.scheme.as_str() {
        "http" | "https" => !parsed.host.is_empty(),
        // "Use OpenSeek in another app" (web/src/components/mcp/mcpApps.ts): one exact shape.
        "grokbot" => {
            !parsed.has_userinfo
                && parsed.host == "app"
                && parsed.path == "/v1/prompt"
                && !parsed.has_fragment
                && query_keys(parsed.query) == "text"
        }
        "zed" => {
            !parsed.has_userinfo && parsed.host == "ssh" && zed_ssh_path_ok(parsed.path)
        }
        "jetbrains" => {
            !parsed.has_userinfo
                && parsed.host == "gateway"
                && parsed.path == "/ssh/environment"
                && query_has_value(parsed.query, "h")
        }
        scheme if LOCAL_FILE_LINK_SCHEMES.contains(&scheme) => {
            if parsed.has_userinfo {
                false
            } else {
                // Remote: vscode-remote/ssh-remote+<target>/… (buildRemoteOpenUrl).
                let remote = parsed.host == "vscode-remote"
                    && parsed
                        .path
                        .strip_prefix("/ssh-remote+")
                        .is_some_and(|target| !target.is_empty());
                // Local: <scheme>://file/<absolute path> (isLocalEditorFileUrl).
                let local = parsed.host == "file" && parsed.path.len() > 1;
                remote || local
            }
        }
        _ => false,
    };
    allowed.then(|| url.to_owned())
}

#[cfg(target_os = "macos")]
fn open_with_os(target: &str) -> bool {
    match spawn_captured("open", &[target], None) {
        Ok(output) => succeeded(&output),
        Err(_) => false,
    }
}

#[cfg(target_os = "linux")]
fn open_with_os(target: &str) -> bool {
    match spawn_captured("xdg-open", &[target], None) {
        Ok(output) => succeeded(&output),
        Err(_) => false,
    }
}

#[cfg(target_os = "windows")]
fn open_with_os(target: &str) -> bool {
    let script = format!(
        "Start-Process -FilePath {}\n",
        powershell_string(target),
    );
    match powershell(&script) {
        Ok(output) => succeeded(&output),
        Err(_) => false,
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
fn open_with_os(_target: &str) -> bool {
    false
}

#[tauri::command]
pub async fn gui_open_url(url: String) -> bool {
    tauri::async_runtime::spawn_blocking(move || match parse_safe_external_url(&url) {
        Some(target) => open_with_os(&target),
        None => false,
    })
    .await
    .unwrap_or(false)
}
#[cfg(test)]
mod tests {
    #[test]
    fn directory_path_drops_trailing_slash() {
        assert_eq!(super::directory_path("/Users/dev/project/\n").as_deref(), Some("/Users/dev/project"));
        assert_eq!(super::directory_path("/").as_deref(), Some("/"));
        assert_eq!(super::directory_path("  "), None);
    }

    use super::parse_safe_external_url;

    fn allowed(url: &str) {
        assert_eq!(parse_safe_external_url(url).as_deref(), Some(url), "{url}");
    }

    fn refused(url: &str) {
        assert_eq!(parse_safe_external_url(url), None, "{url}");
    }

    #[test]
    fn web_links_pass() {
        allowed("https://example.com/a?b=c#d");
        allowed("http://localhost:3000/x");
        allowed("HTTPS://EXAMPLE.COM");
    }

    #[test]
    fn paths_and_file_urls_are_refused() {
        refused("file:///Applications/Xcode.app");
        refused("file:///etc/hosts");
        refused("/Applications/Xcode.app");
        refused("/tmp");
        refused("C:\\Windows\\System32\\calc.exe");
        refused("relative/path.txt");
        refused("");
        refused("https://exa mple.com\n");
    }

    #[test]
    fn unknown_schemes_are_refused() {
        refused("mailto:someone@example.com");
        refused("tel:+15551234");
        refused("trae://file/tmp/x");
        refused("antigravity://file/tmp/x");
        refused("javascript:alert(1)");
    }

    #[test]
    fn goto_editor_local_file_links_pass() {
        allowed("vscode://file/tmp/project/main.ts");
        allowed("cursor://file/C:/work/main.ts:12:3");
        refused("vscode://file");
        refused("vscode://file/");
        refused("vscode://user@file/tmp/x");
        refused("vscode://other/tmp/x");
    }

    #[test]
    fn vscode_remote_links_follow_the_upstream_shape() {
        allowed("vscode://vscode-remote/ssh-remote+myhost/tmp/project");
        refused("vscode://vscode-remote/ssh-remote+");
        refused("vscode://vscode-remote/other/myhost");
        refused("vscode://user@vscode-remote/ssh-remote+myhost/tmp");
    }

    #[test]
    fn zed_ssh_links_reject_ports_and_passwords() {
        allowed("zed://ssh/user@myhost/tmp/project");
        allowed("zed://ssh/myhost/tmp/project");
        refused("zed://ssh/user:pass@myhost/tmp");
        refused("zed://ssh/myhost:22/tmp");
        refused("zed://ssh/myhost");
        refused("zed://other/myhost/tmp");
    }

    #[test]
    fn jetbrains_gateway_links_need_a_host_param() {
        allowed("jetbrains://gateway/ssh/environment?h=myhost&launchIde=true&ideHint=IU");
        refused("jetbrains://gateway/ssh/environment");
        refused("jetbrains://gateway/ssh/environment?h=");
        refused("jetbrains://gateway/ssh/other?h=myhost");
        refused("jetbrains://other/ssh/environment?h=myhost");
    }

    #[test]
    fn grokbot_app_launch_links_follow_the_one_upstream_shape() {
        allowed("grokbot://app/v1/prompt?text=hello%20world");
        refused("grokbot://app/v1/prompt");
        refused("grokbot://app/v1/prompt?text=hi&other=1");
        refused("grokbot://app/v1/prompt?other=1");
        refused("grokbot://app/other?text=hi");
        refused("grokbot://app/v1/prompt?text=hi#f");
        refused("grokbot://user@app/v1/prompt?text=hi");
    }
}
