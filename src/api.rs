//! Shared local commands for the native WebView and the authenticated HTTP UI.
use super::*;
use std::sync::{Arc, Mutex};
use workspace::{Session, Workspace};

pub fn dispatch(
    shared: &Mutex<App>,
    path: &str,
    post: bool,
    body: &[u8],
) -> Result<Vec<u8>, String> {
    match path {
        "/types" if post => check_types(shared),
        "/remote/status" => Ok(remote::status(false)),
        "/remote/cancel" if post => Ok(remote::status(true)),
        "/types/status" => Ok(semantic::status(false)),
        "/types/cancel" if post => Ok(semantic::status(true)),
        _ => shared
            .lock()
            .map_err(|_| "Перезапустите Scope")?
            .api(path, post, body),
    }
}

fn folder_path(path: &str) -> Result<PathBuf, String> {
    let home = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    let expanded = match path {
        "" | "~" => PathBuf::from(std::env::var_os(home).ok_or("Укажите абсолютный путь")?),
        p if p.starts_with("~/") => {
            PathBuf::from(std::env::var_os(home).ok_or("Не найдена домашняя папка")?).join(&p[2..])
        }
        p => PathBuf::from(p),
    };
    if !expanded.is_absolute() {
        return Err("Укажите абсолютный путь на компьютере, где запущен Scope.".into());
    }
    #[cfg(windows)]
    if expanded.starts_with(r"\\") || expanded.to_string_lossy().starts_with(r"\\") {
        return Err("Выберите локальный диск".into());
    }
    if !expanded.is_dir() {
        return Err("Папка недоступна. Проверьте путь и права чтения.".into());
    }
    Ok(expanded.components().collect())
}
fn folders(path: &str) -> Result<Vec<u8>, String> {
    let path = folder_path(path)?;
    let mut names = std::fs::read_dir(&path)
        .map_err(|_| "Нет доступа к папке")?
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|t| t.is_dir()))
        .filter_map(|entry| entry.file_name().into_string().ok())
        .collect::<Vec<_>>();
    names.sort_unstable();
    let truncated = names.len() > 3000;
    names.truncate(3000);
    let entries = names
        .into_iter()
        .map(|name| path.join(name))
        .collect::<Vec<_>>();
    serde_json::to_vec(&serde_json::json!({"path":path,"parent":path.parent(),"entries":entries,"truncated":truncated})).map_err(|e|e.to_string())
}
pub struct App {
    browser: bool,
    tabs: Workspace,
    semantic: Option<bool>,
}
impl App {
    pub fn new(
        active: Session,
        semantic: Option<bool>,
        browser: bool,
        directory: Option<&Path>,
    ) -> Self {
        let tabs = Workspace::new(active, directory.map(|p| p.join("workspaces.json")));
        Self {
            tabs,
            semantic,
            browser,
        }
    }
    pub fn needs_source(&self) -> bool {
        self.tabs.active.root.is_none() && self.tabs.active.remote.is_none()
    }
    fn api(&mut self, path: &str, post: bool, body: &[u8]) -> Result<Vec<u8>, String> {
        let current = &self.tabs.active;
        if path == "/" {
            return Ok(document("null")
                .replace(
                    "const browserHost = false;",
                    if self.browser {
                        "const browserHost = true;"
                    } else {
                        "const browserHost = false;"
                    },
                )
                .replace(
                    "const vaultLabel = 'Windows';",
                    &format!("const vaultLabel = {};", serde_json::json!(vault::label())),
                )
                .replace("const desktop = false;", "const desktop = true;")
                .replace(
                    "const typePolicy = null;",
                    &format!("const typePolicy = {};", serde_json::json!(self.semantic)),
                )
                .replace(
                    "const chooseSource = false;",
                    &format!("const chooseSource = {};", self.needs_source()),
                )
                .into_bytes());
        }
        if let Some(id) = path
            .strip_prefix("/file/")
            .and_then(|s| s.parse::<usize>().ok())
        {
            let f = current
                .graph
                .as_ref()
                .and_then(|g| g.files.get(id))
                .ok_or("Нет такого файла")?;
            return Ok(parse::detail(&f.path, &f.text).to_string().into_bytes());
        }
        if path == "/search" && post {
            let g = current.graph.as_ref().ok_or("Сначала откройте проект")?;
            return graph::search(&g.files, body);
        }
        #[cfg(windows)]
        if !self.browser && path == "/save" && post {
            let body: serde_json::Value =
                serde_json::from_slice(body).map_err(|e| e.to_string())?;
            let name = body["name"].as_str().ok_or("Нет имени")?;
            let data = body["data"].as_str().ok_or("Нет данных")?;
            if name.contains(['/', '\\', ':'])
                || !(name.ends_with(".md") || name.ends_with(".json"))
            {
                return Err("Проверьте имя файла".into());
            }
            let Some(output) = rfd::FileDialog::new().set_file_name(name).save_file() else {
                return Ok(b"false".to_vec());
            };
            std::fs::write(output, data).map_err(|e| e.to_string())?;
            return Ok(b"true".to_vec());
        }
        if path == "/history" {
            return Ok(self.tabs.list().to_string().into_bytes());
        }
        if !post {
            return Err("Нет такой команды".into());
        }
        let params: serde_json::Value = serde_json::from_slice(body).map_err(|e| e.to_string())?;
        let key = params["key"].as_str().unwrap_or_default();
        match path {
            "/folders" if self.browser => {
                return folders(params["path"].as_str().unwrap_or_default());
            }
            "/close" => self.tabs.close(key),
            "/forget" => self.tabs.forget(key),
            "/branches" => {
                let names = if let Some(source) = &current.remote {
                    source.branches()?
                } else {
                    project::branches(current.root.as_deref().ok_or("Сначала откройте проект")?)?
                };
                return serde_json::to_vec(&names).map_err(|e| e.to_string());
            }
            "/credentials/delete" => {
                let remote = remote::Remote::new(remote::Options {
                    link: params["link"].as_str().unwrap_or_default().into(),
                    server: params["server"].as_str().unwrap_or_default().into(),
                    ..Default::default()
                })?;
                vault::forget(&remote.server)?;
            }
            "/scan" => return self.scan(&params),
            _ => return Err("Нет такой команды".into()),
        }
        Ok(b"true".to_vec())
    }

    fn scan(&mut self, params: &serde_json::Value) -> Result<Vec<u8>, String> {
        let current = &self.tabs.active;
        let mut save = false;
        let mut next = if let Some(key) = params["resume"].as_str() {
            self.tabs.reopen(key)?
        } else if let Some(input) = params.get("remote") {
            let options =
                serde_json::from_value(input.clone()).map_err(|_| "Проверьте параметры ссылки.")?;
            save = params["access"] == "save";
            let src = remote::Remote::new(options)?;
            if save && (src.token.is_empty() || src.token.len() > 2560) {
                return Err("Для сохранения нужен токен длиной до 2560 байт.".into());
            }
            Session {
                remote: Some(src),
                saved: params["access"] == "saved" || save,
                ..Default::default()
            }
        } else if params["pick"] == true || (current.root.is_none() && current.remote.is_none()) {
            let root = if self.browser {
                folder_path(
                    params["path"]
                        .as_str()
                        .filter(|v| !v.is_empty())
                        .ok_or("Укажите путь к папке")?,
                )?
            } else {
                #[cfg(windows)]
                {
                    rfd::FileDialog::new()
                        .set_title("Открыть папку проекта")
                        .pick_folder()
                        .ok_or("Папка не выбрана")?
                }
                #[cfg(not(windows))]
                return Err("Выберите папку в браузере".into());
            };
            Session {
                root: Some(root),
                base: "HEAD".into(),
                ..Default::default()
            }
        } else {
            let mut s = current.clone();
            if let Some(base) = params["base"].as_str() {
                s.compare(
                    base,
                    params["head"].as_str().unwrap_or_default(),
                    params["committed"] == true,
                    params["review"].as_str().unwrap_or_default(),
                )?;
                s.graph = None;
            }
            if params["refresh"] == true {
                s.graph = None;
            }
            s
        };
        if next.graph.is_none() {
            if let Some(src) = &mut next.remote
                && next.saved
                && !save
            {
                src.token = vault::read(&src.server)?;
            }
            next.analyze()?;
        }
        // The previous view stays active on network, Git or vault failures.
        self.tabs.activate_with(next, |tab| {
            if save && let Some(src) = &tab.remote {
                vault::save(&src.server, &src.token)?;
            }
            Ok(())
        })
    }
}
// Do not lock file/AST/search access while the language engines are running.
fn check_types(shared: &Mutex<App>) -> Result<Vec<u8>, String> {
    let snapshot = shared
        .lock()
        .unwrap()
        .tabs
        .active
        .graph
        .clone()
        .ok_or("Сначала откройте проект")?;
    if snapshot.semantic.is_some() {
        return serde_json::to_vec(snapshot.as_ref()).map_err(|e| e.to_string());
    }
    let (result, start) = semantic::check(&snapshot)?;
    let mut session = shared.lock().unwrap();
    let graph = session
        .tabs
        .active
        .graph
        .as_mut()
        .filter(|g| Arc::ptr_eq(g, &snapshot))
        .ok_or("Снимок изменился")?;
    drop(snapshot);
    let g = Arc::get_mut(graph).ok_or("Проверка уже запущена")?;
    semantic::apply(g, result, start)?;
    serde_json::to_vec(g).map_err(|e| e.to_string())
}
