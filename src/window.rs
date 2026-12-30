use super::*;
use std::sync::{Arc, Mutex};
use tao::{
    dpi::LogicalSize,
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoop},
    window::WindowBuilder,
};
use workspace::{Session, Workspace};
use wry::{
    WebViewBuilder,
    http::{Request, Response},
};
struct Desktop {
    tabs: Workspace,
    semantic: Option<bool>,
}
impl Desktop {
    fn api(&mut self, req: Request<Vec<u8>>) -> Result<Vec<u8>, String> {
        let path = req.uri().path();
        let current = &self.tabs.active;
        if path == "/" {
            return Ok(document("null")
                .replace("const desktop = false;", "const desktop = true;")
                .replace(
                    "const typePolicy = null;",
                    &format!("const typePolicy = {};", serde_json::json!(self.semantic)),
                )
                .replace(
                    "const chooseSource = false;",
                    &format!(
                        "const chooseSource = {};",
                        current.root.is_none() && current.remote.is_none()
                    ),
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
        if path == "/search" && req.method() == "POST" {
            let g = current.graph.as_ref().ok_or("Сначала откройте проект")?;
            return graph::search(&g.files, req.body());
        }
        if path == "/save" && req.method() == "POST" {
            let body: serde_json::Value =
                serde_json::from_slice(req.body()).map_err(|e| e.to_string())?;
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
        if req.method() != "POST" {
            return Err("Нет такой команды".into());
        }
        let params: serde_json::Value =
            serde_json::from_slice(req.body()).map_err(|e| e.to_string())?;
        let key = params["key"].as_str().unwrap_or_default();
        match path {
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
            let root = rfd::FileDialog::new()
                .set_title("Открыть папку проекта")
                .pick_folder()
                .ok_or("Папка не выбрана")?;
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
fn check_types(shared: &Mutex<Desktop>) -> Result<Vec<u8>, String> {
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
pub fn open(
    root: Option<PathBuf>,
    base: String,
    head: String,
    committed: bool,
    review: String,
    semantic: Option<bool>,
    remote: Option<remote::Remote>,
) -> Result<(), String> {
    let event_loop = EventLoop::new();
    let window = WindowBuilder::new()
        .with_title("Scope • Карта проекта")
        .with_inner_size(LogicalSize::new(1480., 920.))
        .with_min_inner_size(LogicalSize::new(920., 620.))
        .build(&event_loop)
        .map_err(|e| e.to_string())?;
    let directory = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .map(|p| p.join("ScopeMap"));
    let active = Session {
        remote,
        root,
        base,
        head,
        committed,
        review: review.split(['?', '#']).next().unwrap_or_default().into(),
        ..Default::default()
    };
    let tabs = Workspace::new(
        active,
        directory.as_ref().map(|p| p.join("workspaces.json")),
    );
    let state = Arc::new(Mutex::new(Desktop { tabs, semantic }));
    let directory = directory.map(|p| p.join("WebView"));
    let mut ctx = wry::WebContext::new(directory);
    let webview = WebViewBuilder::new_with_web_context(&mut ctx)
        .with_navigation_handler(|s| {
            s == "http://scope.localhost/" || s == "scope://localhost/" || s == "scope://localhost"
        })
        .with_asynchronous_custom_protocol("scope".into(), move |_, req, responder| {
            let shared = state.clone();
            std::thread::spawn(move || {
                let html = req.uri().path() == "/";
                let result = match req.uri().path() {
                    "/types" if req.method() == "POST" => check_types(&shared),
                    "/remote/status" => Ok(remote::status(false)),
                    "/remote/cancel" if req.method() == "POST" => Ok(remote::status(true)),
                    "/types/status" => Ok(semantic::status(false)),
                    "/types/cancel" if req.method() == "POST" => Ok(semantic::status(true)),
                    _ => shared.lock().unwrap().api(req),
                };
                let (code, body) = match result {
                    Ok(v) => (200, v),
                    Err(e) => (400, serde_json::json!({"error":e}).to_string().into_bytes()),
                };
                responder.respond(
                    Response::builder()
                        .status(code)
                        .header("Cache-Control", "no-store")
                        .header(
                            "Content-Type",
                            if html {
                                "text/html; charset=utf-8"
                            } else {
                                "application/json; charset=utf-8"
                            },
                        )
                        .body(body)
                        .unwrap(),
                );
            });
        })
        .with_url("scope://localhost/")
        .build(&window)
        .map_err(|e| e.to_string())?;
    event_loop.run(move |event, _, flow| {
        let _keep = (&window, &webview, &ctx);
        *flow = ControlFlow::Wait;
        if let Event::WindowEvent {
            event: WindowEvent::CloseRequested,
            ..
        } = event
        {
            *flow = ControlFlow::Exit;
        }
    })
}
