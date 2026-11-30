fn main() {
  let dist_app = std::path::Path::new("../backend/.dist_app");
  if !dist_app.exists() {
    let _ = std::fs::create_dir_all(dist_app);
  }
  tauri_build::build()
}
