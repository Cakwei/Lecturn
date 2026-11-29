use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Child, Command};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, RunEvent, WindowEvent};

struct BackendProcess(Mutex<Option<Child>>);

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

fn spawn_local_backend(app: &AppHandle) -> Option<Child> {
  // If a backend is already running on 127.0.0.1:8765, reuse it
  if TcpStream::connect("127.0.0.1:8765").is_ok() {
    return None;
  }

  let backend_dir = find_backend_dir(app)?;
  let uvicorn_path = if cfg!(target_os = "windows") {
    backend_dir.join(".venv").join("Scripts").join("uvicorn.exe")
  } else {
    backend_dir.join(".venv").join("bin").join("uvicorn")
  };

  if !uvicorn_path.is_file() {
    return None;
  }

  let mut cmd = Command::new(uvicorn_path);
  cmd
    .args(["app.main:app", "--host", "127.0.0.1", "--port", "8765"])
    .current_dir(backend_dir);

  if let Ok(app_data_dir) = app.path().app_data_dir() {
    let _ = std::fs::create_dir_all(&app_data_dir);
    cmd.env("LECTURE_TRANSCRIBE_DATA_DIR", app_data_dir);
  }

  cmd.spawn().ok()
}

#[tauri::command]
fn get_stronghold_vault_path(app: AppHandle) -> Result<String, String> {
  let dir = app
    .path()
    .app_local_data_dir()
    .map_err(|e| e.to_string())?;
  let _ = std::fs::create_dir_all(&dir);
  Ok(dir.join("vault.hold").to_string_lossy().to_string())
}

#[tauri::command]
fn get_default_export_dir(app: AppHandle) -> Result<String, String> {
  if let Ok(dir) = app.path().download_dir() {
    return Ok(dir.to_string_lossy().to_string());
  }
  if let Ok(dir) = app.path().home_dir() {
    return Ok(dir.to_string_lossy().to_string());
  }
  Err("Could not determine default export directory".into())
}

#[tauri::command]
fn pick_export_directory() -> Result<Option<String>, String> {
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
    return Ok(if path.is_empty() { None } else { Some(path) });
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
    return Ok(if path.is_empty() { None } else { Some(path) });
  }

  #[cfg(target_os = "linux")]
  {
    let out = Command::new("zenity")
      .args(["--file-selection", "--directory", "--title=Select Export Folder"])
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

#[tauri::command]
fn save_export_file(
  directory: String,
  filename: String,
  content: String,
) -> Result<String, String> {
  let safe_name = PathBuf::from(&filename)
    .file_name()
    .map(|n| n.to_os_string())
    .ok_or_else(|| "Invalid filename".to_string())?;
  let dir_path = PathBuf::from(directory.trim());
  std::fs::create_dir_all(&dir_path).map_err(|e| e.to_string())?;
  let full_path = dir_path.join(safe_name);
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
  let app = tauri::Builder::default()
    .manage(BackendProcess(Mutex::new(None)))
    .invoke_handler(tauri::generate_handler![
      get_stronghold_vault_path,
      get_default_export_dir,
      pick_export_directory,
      save_export_file,
      check_ffmpeg_installed,
      install_ffmpeg
    ])
    .setup(|app| {
      if cfg!(debug_assertions) {
        app.handle().plugin(
          tauri_plugin_log::Builder::default()
            .level(log::LevelFilter::Info)
            .build(),
        )?;
      }

      if let Ok(salt_dir) = app.path().app_local_data_dir() {
        let _ = std::fs::create_dir_all(&salt_dir);
        let salt_path = salt_dir.join("stronghold_salt.txt");
        app.handle().plugin(
          tauri_plugin_stronghold::Builder::with_argon2(&salt_path).build(),
        )?;
      }

      #[cfg(desktop)]
      if let Some(child) = spawn_local_backend(app.handle()) {
        let state = app.state::<BackendProcess>();
        if let Ok(mut guard) = state.0.lock() {
          *guard = Some(child);
        }
      }

      Ok(())
    })
    .on_window_event(|window, event| {
      // Soft-close on clicking the window "X" (macOS): hide instead of quitting
      #[cfg(target_os = "macos")]
      if let WindowEvent::CloseRequested { api, .. } = event {
        api.prevent_close();
        let _ = window.hide();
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
