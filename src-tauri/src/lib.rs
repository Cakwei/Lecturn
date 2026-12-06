use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Child, Command};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, RunEvent, WindowEvent};

struct BackendProcess(Mutex<Option<Child>>);
struct ApprovedExportDirs(Mutex<Vec<PathBuf>>);

#[derive(Clone, serde::Serialize)]
struct BackendStatus {
  stage: String, // "idle" | "installing" | "starting" | "running" | "error"
  message: String,
}

struct BackendStatusState(Mutex<BackendStatus>);

fn set_backend_status(app: &AppHandle, stage: &str, message: impl Into<String>) {
  let state = app.state::<BackendStatusState>();
  if let Ok(mut guard) = state.0.lock() {
    guard.stage = stage.to_string();
    guard.message = message.into();
  }
}

#[derive(serde::Serialize)]
struct DiagnosticsLogs {
  backend_log: String,
  app_log: String,
}

fn read_log_tail(path: &std::path::Path, max_bytes: usize) -> String {
  let Ok(bytes) = std::fs::read(path) else {
    return String::new();
  };
  let start = bytes.len().saturating_sub(max_bytes);
  String::from_utf8_lossy(&bytes[start..]).to_string()
}

#[tauri::command]
fn toggle_notch_prototype(app: AppHandle) -> Result<bool, String> {
  if let Some(win) = app.get_webview_window("notch-pill") {
    let visible = win.is_visible().unwrap_or(false);
    if visible {
      win.hide().map_err(|e| e.to_string())?;
      return Ok(false);
    }
    win.show().map_err(|e| e.to_string())?;
    return Ok(true);
  }

  let width = 360.0_f64;
  let height = 148.0_f64;
  let mut builder = tauri::WebviewWindowBuilder::new(
    &app,
    "notch-pill",
    tauri::WebviewUrl::App("?window=notch".into()),
  )
  .title("Lecturn Notch")
  .inner_size(width, height)
  .decorations(false)
  .transparent(true)
  .always_on_top(true)
  .resizable(false)
  .skip_taskbar(true)
  .shadow(false);

  if let Ok(Some(monitor)) = app.primary_monitor() {
    let scale = monitor.scale_factor();
    let logical_w = monitor.size().width as f64 / scale;
    let x = ((logical_w - width) / 2.0).max(0.0);
    builder = builder.position(x, 0.0);
  }

  builder.build().map_err(|e| e.to_string())?;
  Ok(true)
}

#[tauri::command]
fn get_app_version(app: AppHandle) -> String {
  app.package_info().version.to_string()
}

#[tauri::command]
fn get_diagnostics_logs(app: AppHandle) -> Result<DiagnosticsLogs, String> {
  let backend_log = app
    .path()
    .app_data_dir()
    .map(|d| read_log_tail(&d.join("backend.log"), 16 * 1024))
    .unwrap_or_default();

  let mut app_log = String::new();
  if let Ok(log_dir) = app.path().app_log_dir() {
    for name in ["Lecturn.log", "app.log"] {
      let candidate = log_dir.join(name);
      if candidate.is_file() {
        app_log = read_log_tail(&candidate, 16 * 1024);
        break;
      }
    }
    if app_log.is_empty() {
      if let Ok(entries) = std::fs::read_dir(&log_dir) {
        for entry in entries.flatten() {
          if entry.path().extension().and_then(|e| e.to_str()) == Some("log") {
            app_log = read_log_tail(&entry.path(), 16 * 1024);
            break;
          }
        }
      }
    }
  }

  Ok(DiagnosticsLogs {
    backend_log,
    app_log,
  })
}

#[tauri::command]
fn pick_media_file() -> Result<Option<String>, String> {
  #[cfg(target_os = "macos")]
  {
    let out = Command::new("osascript")
      .args([
        "-e",
        "POSIX path of (choose file of type {\"public.audio\", \"public.movie\"} with prompt \"Select Lecture Audio or Video\")",
      ])
      .output()
      .map_err(|e| e.to_string())?;
    if !out.status.success() {
      return Ok(None);
    }
    let path = String::from_utf8_lossy(&out.stdout).trim().to_string();
    return Ok(if path.is_empty() { None } else { Some(path) });
  }

  #[cfg(target_os = "windows")]
  {
    let script = "Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.OpenFileDialog; $d.Filter = 'Media Files|*.mp3;*.wav;*.m4a;*.flac;*.ogg;*.mp4;*.mkv;*.mov;*.webm;*.avi|All Files|*.*'; if ($d.ShowDialog() -eq 'OK') { $d.FileName }";
    let mut cmd = Command::new("powershell");
    cmd.args(["-NoProfile", "-Command", script]);
    hide_windows_console(&mut cmd);
    let out = cmd.output().map_err(|e| e.to_string())?;
    if !out.status.success() {
      return Ok(None);
    }
    let path = String::from_utf8_lossy(&out.stdout).trim().to_string();
    return Ok(if path.is_empty() { None } else { Some(path) });
  }

  #[cfg(target_os = "linux")]
  {
    let out = Command::new("zenity")
      .args(["--file-selection", "--title=Select Lecture Audio or Video"])
      .output();
    if let Ok(res) = out {
      if res.status.success() {
        let path = String::from_utf8_lossy(&res.stdout).trim().to_string();
        return Ok(if path.is_empty() { None } else { Some(path) });
      }
    }
    Ok(None)
  }
}

fn is_allowed_secret_key(key: &str) -> bool {
  matches!(
    key,
    "ai_key_gemini" | "ai_key_anthropic" | "ai_key_openai" | "ai_key_ollama" | "hf_token"
  )
}

#[tauri::command]
fn get_secret(key: String) -> Result<Option<String>, String> {
  let k = key.trim();
  if !is_allowed_secret_key(k) {
    return Err("Unsupported secret key".to_string());
  }
  let entry = keyring::Entry::new("lecturn", k).map_err(|e| e.to_string())?;
  match entry.get_password() {
    Ok(val) => Ok(if val.is_empty() { None } else { Some(val) }),
    Err(keyring::Error::NoEntry) => Ok(None),
    Err(e) => Err(e.to_string()),
  }
}

#[tauri::command]
fn set_secret(key: String, value: String) -> Result<(), String> {
  let k = key.trim();
  if !is_allowed_secret_key(k) {
    return Err("Unsupported secret key".to_string());
  }
  let entry = keyring::Entry::new("lecturn", k).map_err(|e| e.to_string())?;
  let trimmed = value.trim();
  if trimmed.is_empty() {
    match entry.delete_credential() {
      Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
      Err(e) => Err(e.to_string()),
    }
  } else {
    entry.set_password(trimmed).map_err(|e| e.to_string())
  }
}

fn find_backend_dir(app: &AppHandle) -> Option<PathBuf> {
  let mut candidates: Vec<PathBuf> = Vec::new();

  if let Ok(res_dir) = app.path().resource_dir() {
    candidates.push(res_dir.join("backend"));
  }
  if let Ok(exe) = std::env::current_exe() {
    if let Some(parent) = exe.parent() {
      candidates.push(parent.join("backend"));
    }
  }
  candidates.push(PathBuf::from("../backend"));
  candidates.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../backend"));

  candidates.into_iter().find(|dir| dir.join("app").is_dir())
}

fn venv_python_path(venv_dir: &std::path::Path) -> PathBuf {
  if cfg!(target_os = "windows") {
    venv_dir.join("Scripts").join("python.exe")
  } else {
    venv_dir.join("bin").join("python")
  }
}

fn hide_windows_console(cmd: &mut Command) {
  #[cfg(target_os = "windows")]
  {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    cmd.creation_flags(CREATE_NO_WINDOW);
  }
  #[cfg(not(target_os = "windows"))]
  let _ = cmd;
}

fn find_system_python() -> Option<PathBuf> {
  #[cfg(not(target_os = "windows"))]
  let candidates = [
    "/opt/homebrew/bin/python3",
    "/usr/local/bin/python3",
    "/Library/Frameworks/Python.framework/Versions/Current/bin/python3",
    "python3",
    "/usr/bin/python3",
    "python",
  ];
  #[cfg(target_os = "windows")]
  let candidates = ["python", "python3"];

  for c in candidates {
    let mut cmd = Command::new(c);
    cmd.args([
      "-c",
      "import sys; print(f'{sys.version_info.major}.{sys.version_info.minor}'); sys.exit(0 if sys.version_info >= (3, 10) else 1)",
    ]);
    hide_windows_console(&mut cmd);
    let out = cmd.output();
    if let Ok(o) = out {
      if o.status.success() {
        return Some(PathBuf::from(c));
      }
    }
  }
  None
}

fn ensure_packaged_venv(
  app: &AppHandle,
  backend_dir: &std::path::Path,
  app_data_dir: &std::path::Path,
  log_path: &std::path::Path,
) -> Result<PathBuf, String> {
  let venv_dir = app_data_dir.join("backend-venv");
  let py_path = venv_python_path(&venv_dir);

  // Recreate stale venvs created with Python < 3.10 (e.g. macOS CLT Python 3.9)
  if py_path.is_file() {
    let mut ver_cmd = Command::new(&py_path);
    ver_cmd.args([
      "-c",
      "import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)",
    ]);
    hide_windows_console(&mut ver_cmd);
    let is_py310_plus = ver_cmd
      .output()
      .map(|o| o.status.success())
      .unwrap_or(false);
    if !is_py310_plus {
      let _ = std::fs::remove_dir_all(&venv_dir);
    }
  }

  if !py_path.is_file() {
    set_backend_status(app, "installing", "Creating Python environment...");
    let sys_py = find_system_python().ok_or_else(|| {
      "Python 3.10+ not found. Please install Python 3.10+ (e.g. via Homebrew or python.org)."
        .to_string()
    })?;
    let mut venv_cmd = Command::new(&sys_py);
    venv_cmd.args(["-m", "venv", &venv_dir.to_string_lossy()]);
    hide_windows_console(&mut venv_cmd);
    let out = venv_cmd
      .output()
      .map_err(|e| format!("Failed to run {}: {e}", sys_py.display()))?;
    if !out.status.success() {
      let err = String::from_utf8_lossy(&out.stderr);
      let _ = std::fs::write(log_path, err.as_bytes());
      return Err(format!("Failed to create Python venv: {err}"));
    }
  }

  let mut uvicorn_cmd = Command::new(&py_path);
  uvicorn_cmd.args(["-c", "import uvicorn, fastapi"]);
  hide_windows_console(&mut uvicorn_cmd);
  let has_uvicorn = uvicorn_cmd
    .output()
    .map(|o| o.status.success())
    .unwrap_or(false);

  if !has_uvicorn {
    set_backend_status(
      app,
      "installing",
      "Installing backend & Whisper dependencies (first launch may take a few minutes)...",
    );
    let mut pip_ver_cmd = Command::new(&py_path);
    pip_ver_cmd.args(["-m", "pip", "--version"]);
    hide_windows_console(&mut pip_ver_cmd);
    let has_pip = pip_ver_cmd
      .output()
      .map(|o| o.status.success())
      .unwrap_or(false);
    if !has_pip {
      let mut ensurepip_cmd = Command::new(&py_path);
      ensurepip_cmd.args(["-m", "ensurepip", "--upgrade"]);
      hide_windows_console(&mut ensurepip_cmd);
      let _ = ensurepip_cmd.output();
    }
    let req = backend_dir.join("requirements.txt");
    let req_stt = backend_dir.join("requirements-stt.txt");
    let mut pip_args = vec![
      "-m".to_string(),
      "pip".to_string(),
      "install".to_string(),
      "-r".to_string(),
      req.to_string_lossy().to_string(),
    ];
    if req_stt.is_file() {
      pip_args.push("-r".to_string());
      pip_args.push(req_stt.to_string_lossy().to_string());
    }
    let mut pip_cmd = Command::new(&py_path);
    pip_cmd.args(&pip_args);
    hide_windows_console(&mut pip_cmd);
    let out = pip_cmd
      .output()
      .map_err(|e| format!("Failed to run pip: {e}"))?;
    if !out.status.success() {
      let err = String::from_utf8_lossy(&out.stderr);
      let _ = std::fs::write(log_path, err.as_bytes());
      return Err(format!("pip install failed (see {}): {err}", log_path.display()));
    }
  }

  Ok(py_path)
}

fn spawn_local_backend(app: &AppHandle) -> Option<Child> {
  // If a backend is already running on 127.0.0.1:8765, reuse it
  if TcpStream::connect("127.0.0.1:8765").is_ok() {
    set_backend_status(app, "running", "Connected to local backend");
    return None;
  }

  let Some(backend_dir) = find_backend_dir(app) else {
    set_backend_status(
      app,
      "error",
      "Bundled backend directory not found in app resources.",
    );
    return None;
  };
  let Ok(app_data_dir) = app.path().app_data_dir() else {
    set_backend_status(app, "error", "Could not resolve app data directory.");
    return None;
  };
  let _ = std::fs::create_dir_all(&app_data_dir);
  let log_path = app_data_dir.join("backend.log");

  let dev_py = venv_python_path(&backend_dir.join(".venv"));
  let py_path = if dev_py.is_file() {
    dev_py
  } else {
    match ensure_packaged_venv(app, &backend_dir, &app_data_dir, &log_path) {
      Ok(p) => p,
      Err(msg) => {
        set_backend_status(app, "error", msg);
        return None;
      }
    }
  };

  set_backend_status(app, "starting", "Starting FastAPI backend...");
  let mut cmd = Command::new(py_path);
  cmd
    .args([
      "-m",
      "uvicorn",
      "app.main:app",
      "--host",
      "127.0.0.1",
      "--port",
      "8765",
    ])
    .current_dir(backend_dir)
    .env("LECTURE_TRANSCRIBE_DATA_DIR", app_data_dir);
  hide_windows_console(&mut cmd);

  if let Ok(log_file) = std::fs::File::create(&log_path) {
    if let Ok(err_file) = log_file.try_clone() {
      cmd.stdout(log_file);
      cmd.stderr(err_file);
    }
  }

  match cmd.spawn() {
    Ok(child) => {
      set_backend_status(app, "running", "Backend started");
      Some(child)
    }
    Err(e) => {
      set_backend_status(app, "error", format!("Failed to spawn uvicorn: {e}"));
      None
    }
  }
}

#[tauri::command]
fn get_backend_status(state: tauri::State<'_, BackendStatusState>) -> BackendStatus {
  state
    .0
    .lock()
    .map(|g| g.clone())
    .unwrap_or(BackendStatus {
      stage: "error".to_string(),
      message: "Backend state unavailable".to_string(),
    })
}

#[tauri::command]
fn ensure_app_storage(
  app: AppHandle,
  status_state: tauri::State<'_, BackendStatusState>,
) -> bool {
  if let Ok(guard) = status_state.0.lock() {
    if guard.stage == "installing" || guard.stage == "starting" {
      return false;
    }
  }
  let Ok(app_data_dir) = app.path().app_data_dir() else {
    return false;
  };
  let dir_missing = !app_data_dir.is_dir();
  let is_dev_backend = find_backend_dir(&app)
    .map(|b| venv_python_path(&b.join(".venv")).is_file())
    .unwrap_or(false);
  let venv_missing =
    !is_dev_backend && !venv_python_path(&app_data_dir.join("backend-venv")).is_file();

  if !dir_missing && !venv_missing {
    return false;
  }

  let _ = std::fs::create_dir_all(&app_data_dir);

  if venv_missing {
    set_backend_status(&app, "installing", "Recreating Python environment...");
    let state = app.state::<BackendProcess>();
    if let Ok(mut guard) = state.0.lock() {
      if let Some(mut child) = guard.take() {
        let _ = child.kill();
        let _ = child.wait();
      }
    }
    let app_handle = app.clone();
    std::thread::spawn(move || {
      if let Some(child) = spawn_local_backend(&app_handle) {
        let state = app_handle.state::<BackendProcess>();
        if let Ok(mut guard) = state.0.lock() {
          *guard = Some(child);
        }
      }
    });
    return true;
  }

  false
}

#[tauri::command]
fn get_default_export_dir(app: AppHandle) -> Result<String, String> {
  if let Ok(dir) = app.path().download_dir() {
    return Ok(dir.to_string_lossy().to_string());
  }
  if let Ok(dir) = app.path().document_dir() {
    return Ok(dir.to_string_lossy().to_string());
  }
  Err("Could not determine default export directory".into())
}

fn record_approved_dir(approved: &tauri::State<'_, ApprovedExportDirs>, path_str: &str) {
  if let Ok(canon) = std::fs::canonicalize(path_str) {
    if let Ok(mut guard) = approved.0.lock() {
      if !guard.iter().any(|p| p == &canon) {
        guard.push(canon);
      }
    }
  }
}

#[tauri::command]
fn pick_export_directory(
  approved: tauri::State<'_, ApprovedExportDirs>,
) -> Result<Option<String>, String> {
  #[cfg(target_os = "macos")]
  {
    let out = Command::new("osascript")
      .args(["-e", "POSIX path of (choose folder with prompt \"Select Export Folder\")"])
      .output()
      .map_err(|e| e.to_string())?;
    if !out.status.success() {
      return Ok(None);
    }
    let path = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if path.is_empty() {
      return Ok(None);
    }
    record_approved_dir(&approved, &path);
    return Ok(Some(path));
  }

  #[cfg(target_os = "windows")]
  {
    let script = "Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; if ($d.ShowDialog() -eq 'OK') { $d.SelectedPath }";
    let mut cmd = Command::new("powershell");
    cmd.args(["-NoProfile", "-Command", script]);
    hide_windows_console(&mut cmd);
    let out = cmd.output().map_err(|e| e.to_string())?;
    if !out.status.success() {
      return Ok(None);
    }
    let path = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if path.is_empty() {
      return Ok(None);
    }
    record_approved_dir(&approved, &path);
    return Ok(Some(path));
  }

  #[cfg(target_os = "linux")]
  {
    let out = Command::new("zenity")
      .args(["--file-selection", "--directory", "--title=Select Export Folder"])
      .output();
    if let Ok(res) = out {
      if res.status.success() {
        let path = String::from_utf8_lossy(&res.stdout).trim().to_string();
        if path.is_empty() {
          return Ok(None);
        }
        record_approved_dir(&approved, &path);
        return Ok(Some(path));
      }
    }
    Ok(None)
  }
}

fn approved_export_roots(
  app: &AppHandle,
  approved: &tauri::State<'_, ApprovedExportDirs>,
) -> Vec<PathBuf> {
  let mut roots = Vec::new();
  for candidate in [
    app.path().download_dir(),
    app.path().document_dir(),
    app.path().desktop_dir(),
  ] {
    if let Ok(p) = candidate {
      if let Ok(canon) = std::fs::canonicalize(&p) {
        roots.push(canon);
      }
    }
  }
  if let Ok(guard) = approved.0.lock() {
    roots.extend(guard.iter().cloned());
  }
  roots
}

#[tauri::command]
fn save_export_file(
  app: AppHandle,
  approved: tauri::State<'_, ApprovedExportDirs>,
  directory: String,
  filename: String,
  content: String,
) -> Result<String, String> {
  let trimmed_name = filename.trim();
  if trimmed_name.is_empty()
    || trimmed_name == "."
    || trimmed_name == ".."
    || trimmed_name.contains('/')
    || trimmed_name.contains('\\')
  {
    return Err("Invalid export filename".to_string());
  }
  let safe_name = PathBuf::from(trimmed_name)
    .file_name()
    .map(|n| n.to_os_string())
    .ok_or_else(|| "Invalid filename".to_string())?;

  let dir_path = PathBuf::from(directory.trim());
  let canon_dir = std::fs::canonicalize(&dir_path)
    .map_err(|_| "Export directory must exist or be chosen via Browse".to_string())?;
  let roots = approved_export_roots(&app, &approved);
  if !roots.iter().any(|root| canon_dir.starts_with(root)) {
    return Err(
      "Export directory is outside Downloads/Documents/Desktop; please select it with Browse"
        .to_string(),
    );
  }

  let full_path = canon_dir.join(safe_name);
  if full_path
    .symlink_metadata()
    .map(|m| m.file_type().is_symlink())
    .unwrap_or(false)
  {
    return Err("Refusing to overwrite symlink target".to_string());
  }
  std::fs::write(&full_path, content.as_bytes()).map_err(|e| e.to_string())?;
  Ok(full_path.to_string_lossy().to_string())
}

#[derive(Clone, serde::Serialize)]
struct FfmpegInstallProgress {
  stage: &'static str,
  downloaded_bytes: u64,
  total_bytes: u64,
  percent: Option<u8>,
}

fn ffmpeg_binary_name() -> &'static str {
  if cfg!(target_os = "windows") {
    "ffmpeg.exe"
  } else {
    "ffmpeg"
  }
}

fn find_installed_ffmpeg(app: &AppHandle) -> Option<PathBuf> {
  if let Ok(env_path) = std::env::var("LECTURE_TRANSCRIBE_FFMPEG_PATH") {
    let p = PathBuf::from(env_path);
    if p.is_file() {
      return Some(p);
    }
  }

  if let Ok(app_data_dir) = app.path().app_data_dir() {
    let managed = app_data_dir.join("bin").join(ffmpeg_binary_name());
    if managed.is_file() {
      return Some(managed);
    }
  }

  if ffmpeg_sidecar::command::ffmpeg_is_installed() {
    let sidecar = ffmpeg_sidecar::paths::ffmpeg_path();
    if sidecar.is_file() {
      return Some(sidecar);
    }
    return Some(PathBuf::from(ffmpeg_binary_name()));
  }

  #[cfg(not(target_os = "windows"))]
  let candidates = [
    PathBuf::from("/opt/homebrew/bin/ffmpeg"),
    PathBuf::from("/usr/local/bin/ffmpeg"),
    PathBuf::from("/opt/local/bin/ffmpeg"),
    PathBuf::from("/snap/bin/ffmpeg"),
  ];

  #[cfg(target_os = "windows")]
  let candidates = {
    let mut list = vec![PathBuf::from("C:/ffmpeg/bin/ffmpeg.exe")];
    if let Ok(home) = std::env::var("USERPROFILE") {
      list.push(
        PathBuf::from(home).join("AppData/Local/Microsoft/WinGet/Links/ffmpeg.exe"),
      );
    }
    list
  };

  candidates.into_iter().find(|p| p.is_file())
}

#[tauri::command]
fn check_ffmpeg_installed(app: AppHandle) -> Option<String> {
  find_installed_ffmpeg(&app).map(|p| p.to_string_lossy().to_string())
}

#[tauri::command]
async fn install_ffmpeg(app: AppHandle) -> Result<String, String> {
  if let Some(existing) = find_installed_ffmpeg(&app) {
    let _ = app.emit(
      "ffmpeg-install-progress",
      FfmpegInstallProgress {
        stage: "done",
        downloaded_bytes: 0,
        total_bytes: 0,
        percent: Some(100),
      },
    );
    return Ok(existing.to_string_lossy().to_string());
  }

  let app_data_dir = app
    .path()
    .app_data_dir()
    .map_err(|e| e.to_string())?;
  let bin_dir = app_data_dir.join("bin");
  let target_path = bin_dir.join(ffmpeg_binary_name());

  let app_handle = app.clone();
  tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
    std::fs::create_dir_all(&bin_dir).map_err(|e| e.to_string())?;
    let url = ffmpeg_sidecar::download::ffmpeg_download_url().map_err(|e| e.to_string())?;

    let last_pct = std::sync::atomic::AtomicI16::new(-1);
    let archive_path = ffmpeg_sidecar::download::download_ffmpeg_package_with_progress(
      url,
      &bin_dir,
      |event| {
        use ffmpeg_sidecar::download::FfmpegDownloadProgressEvent;
        match event {
          FfmpegDownloadProgressEvent::Starting => {
            let _ = app_handle.emit(
              "ffmpeg-install-progress",
              FfmpegInstallProgress {
                stage: "starting",
                downloaded_bytes: 0,
                total_bytes: 0,
                percent: Some(0),
              },
            );
          }
          FfmpegDownloadProgressEvent::Downloading {
            total_bytes,
            downloaded_bytes,
          } => {
            let pct = if total_bytes > 0 {
              Some(((downloaded_bytes.saturating_mul(100)) / total_bytes).min(100) as u8)
            } else {
              None
            };
            let should_emit = match pct {
              Some(p) => {
                let prev = last_pct.swap(p as i16, std::sync::atomic::Ordering::Relaxed);
                prev != p as i16
              }
              None => true,
            };
            if should_emit {
              let _ = app_handle.emit(
                "ffmpeg-install-progress",
                FfmpegInstallProgress {
                  stage: "downloading",
                  downloaded_bytes,
                  total_bytes,
                  percent: pct,
                },
              );
            }
          }
          FfmpegDownloadProgressEvent::UnpackingArchive => {
            let _ = app_handle.emit(
              "ffmpeg-install-progress",
              FfmpegInstallProgress {
                stage: "unpacking",
                downloaded_bytes: 0,
                total_bytes: 0,
                percent: Some(100),
              },
            );
          }
          FfmpegDownloadProgressEvent::Done => {}
        }
      },
    )
    .map_err(|e| e.to_string())?;

    let _ = app_handle.emit(
      "ffmpeg-install-progress",
      FfmpegInstallProgress {
        stage: "unpacking",
        downloaded_bytes: 0,
        total_bytes: 0,
        percent: Some(100),
      },
    );
    ffmpeg_sidecar::download::unpack_ffmpeg(&archive_path, &bin_dir).map_err(|e| e.to_string())?;

    if target_path.is_file() {
      let _ = app_handle.emit(
        "ffmpeg-install-progress",
        FfmpegInstallProgress {
          stage: "done",
          downloaded_bytes: 0,
          total_bytes: 0,
          percent: Some(100),
        },
      );
      Ok(target_path.to_string_lossy().to_string())
    } else {
      Err(format!(
        "FFmpeg archive unpacked, but binary was not found at {}",
        target_path.display()
      ))
    }
  })
  .await
  .map_err(|e| e.to_string())?
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  std::panic::set_hook(Box::new(|info| {
    let crash_path = std::env::temp_dir().join("lecturn-crash.log");
    let _ = std::fs::write(&crash_path, format!("Lecturn panic: {info}\n"));
  }));

  let app = tauri::Builder::default()
    .manage(BackendProcess(Mutex::new(None)))
    .manage(ApprovedExportDirs(Mutex::new(Vec::new())))
    .manage(BackendStatusState(Mutex::new(BackendStatus {
      stage: "idle".to_string(),
      message: String::new(),
    })))
    .invoke_handler(tauri::generate_handler![
      get_secret,
      set_secret,
      get_default_export_dir,
      pick_export_directory,
      save_export_file,
      check_ffmpeg_installed,
      install_ffmpeg,
      get_backend_status,
      ensure_app_storage,
      toggle_notch_prototype,
      get_app_version,
      get_diagnostics_logs,
      pick_media_file
    ])
    .setup(|app| {
      app.handle().plugin(
        tauri_plugin_log::Builder::default()
          .level(if cfg!(debug_assertions) {
            log::LevelFilter::Info
          } else {
            log::LevelFilter::Warn
          })
          .build(),
      )?;

      #[cfg(desktop)]
      {
        let app_handle = app.handle().clone();
        std::thread::spawn(move || {
          if let Some(child) = spawn_local_backend(&app_handle) {
            let state = app_handle.state::<BackendProcess>();
            if let Ok(mut guard) = state.0.lock() {
              *guard = Some(child);
            }
          }
        });
      }

      Ok(())
    })
    .on_window_event(|_window, _event| {
      // Soft-close on clicking the window "X" (macOS): hide instead of quitting
      #[cfg(target_os = "macos")]
      if let WindowEvent::CloseRequested { api, .. } = _event {
        api.prevent_close();
        let _ = _window.hide();
      }
    })
    .build(tauri::generate_context!())
    .expect("error while building tauri application");

  app.run(|app_handle, event| match event {
    // Re-show the hidden window when clicking the macOS Dock icon
    #[cfg(target_os = "macos")]
    RunEvent::Reopen {
      has_visible_windows: false,
      ..
    } => {
      if let Some(window) = app_handle.get_webview_window("main") {
        let _ = window.show();
        let _ = window.set_focus();
      }
    }
    // Cmd + Q (or Quit from menu) triggers Exit -> cleanly terminate backend
    RunEvent::Exit => {
      let state = app_handle.state::<BackendProcess>();
      if let Ok(mut guard) = state.0.lock() {
        if let Some(mut child) = guard.take() {
          let _ = child.kill();
          let _ = child.wait();
        }
      }
    }
    _ => {}
  });
}
