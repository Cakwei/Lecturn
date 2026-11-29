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
struct StrongholdVaultConfig {
  vault_path: String,
  vault_password: String,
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
    let out = Command::new(c)
      .args([
        "-c",
        "import sys; print(f'{sys.version_info.major}.{sys.version_info.minor}'); sys.exit(0 if sys.version_info >= (3, 10) else 1)",
      ])
      .output();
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
    let is_py310_plus = Command::new(&py_path)
      .args([
        "-c",
        "import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)",
      ])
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
    let out = Command::new(&sys_py)
      .args(["-m", "venv", &venv_dir.to_string_lossy()])
      .output()
      .map_err(|e| format!("Failed to run {}: {e}", sys_py.display()))?;
    if !out.status.success() {
      let err = String::from_utf8_lossy(&out.stderr);
      let _ = std::fs::write(log_path, err.as_bytes());
      return Err(format!("Failed to create Python venv: {err}"));
    }
  }

  let has_uvicorn = Command::new(&py_path)
    .args(["-c", "import uvicorn, fastapi"])
    .output()
    .map(|o| o.status.success())
    .unwrap_or(false);

  if !has_uvicorn {
    set_backend_status(
      app,
      "installing",
      "Installing backend & Whisper dependencies (first launch may take a few minutes)...",
    );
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
    let out = Command::new(&py_path)
      .args(&pip_args)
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

fn generate_random_hex_key() -> Result<String, String> {
  #[cfg(unix)]
  {
    use std::io::Read;
    let mut buf = [0u8; 32];
    let mut f = std::fs::File::open("/dev/urandom").map_err(|e| e.to_string())?;
    f.read_exact(&mut buf).map_err(|e| e.to_string())?;
    return Ok(buf.iter().map(|b| format!("{:02x}", b)).collect());
  }
  #[cfg(not(unix))]
  {
    let out = Command::new("powershell")
      .args([
        "-NoProfile",
        "-Command",
        "$b = New-Object byte[] 32; [System.Security.Cryptography.RandomNumberGenerator]::Fill($b); ($b | ForEach-Object { $_.ToString('x2') }) -join ''",
      ])
      .output()
      .map_err(|e| e.to_string())?;
    if !out.status.success() {
      return Err("Failed to generate Stronghold vault key".into());
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
  }
}

#[tauri::command]
fn get_stronghold_vault_config(app: AppHandle) -> Result<StrongholdVaultConfig, String> {
  let dir = app
    .path()
    .app_local_data_dir()
    .map_err(|e| e.to_string())?;
  std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;

  let vault_path = dir.join("vault.hold");
  let key_path = dir.join("vault_key.bin");

  // Preserve compatibility for existing vaults created before per-install keys
  if vault_path.is_file() && !key_path.is_file() {
    return Ok(StrongholdVaultConfig {
      vault_path: vault_path.to_string_lossy().to_string(),
      vault_password: "lecture-transcribe-local-vault".to_string(),
    });
  }

  let password = if key_path.is_file() {
    std::fs::read_to_string(&key_path)
      .map_err(|e| e.to_string())?
      .trim()
      .to_string()
  } else {
    let generated = generate_random_hex_key()?;
    std::fs::write(&key_path, generated.as_bytes()).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
      use std::os::unix::fs::PermissionsExt;
      let _ = std::fs::set_permissions(&key_path, std::fs::Permissions::from_mode(0o600));
    }
    generated
  };

  Ok(StrongholdVaultConfig {
    vault_path: vault_path.to_string_lossy().to_string(),
    vault_password: password,
  })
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
    let out = Command::new("powershell")
      .args(["-NoProfile", "-Command", script])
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
    || trimmed_name.contains('/')
    || trimmed_name.contains('\\')
    || trimmed_name.contains("..")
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
      get_stronghold_vault_config,
      get_default_export_dir,
      pick_export_directory,
      save_export_file,
      check_ffmpeg_installed,
      install_ffmpeg,
      get_backend_status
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

      if let Ok(salt_dir) = app.path().app_local_data_dir() {
        let _ = std::fs::create_dir_all(&salt_dir);
        let salt_path = salt_dir.join("stronghold_salt.txt");
        app.handle().plugin(
          tauri_plugin_stronghold::Builder::with_argon2(&salt_path).build(),
        )?;
      }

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
