use super::*;
use std::sync::{Arc, Mutex};
use tao::{
    dpi::LogicalSize,
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoop},
    window::WindowBuilder,
};
use wry::{
    WebViewBuilder,
    http::{Request, Response},
};
struct Session {
    remote: Option<remote::Remote>,
    root: Option<PathBuf>,
    base: String,
    committed: bool,
    graph: Option<Arc<Graph>>,
    semantic: Option<bool>,
    review: String,
}
impl Session {
    fn api(&mut self, req: Request<Vec<u8>>) -> Result<Vec<u8>, String> {
        let path = req.uri().path();
        if path == "/" {
            return Ok(document("null")
                .replace(
                    "const typePolicy = null;",
                    &format!("const typePolicy = {};", serde_json::json!(self.semantic)),
                )
                .replace(
                    "const chooseSource = false;",
                    &format!(
                        "const chooseSource = {};",
                        self.root.is_none() && self.remote.is_none()
                    ),
                )
                .into_bytes());
        }
        if let Some(id) = path
            .strip_prefix("/file/")
            .and_then(|s| s.parse::<usize>().ok())
        {
            let f = self
                .graph
                .as_ref()
                .and_then(|g| g.files.get(id))
                .ok_or("Нет такого файла")?;
            return Ok(parse::detail(&f.path, &f.text).to_string().into_bytes());
        }
        if path == "/search" && req.method() == "POST" {
            let g = self.graph.as_ref().ok_or("Сначала откройте проект")?;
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
        if path != "/scan" || req.method() != "POST" {
            return Err("Нет такой команды".into());
        }
        let params: serde_json::Value =
            serde_json::from_slice(req.body()).map_err(|e| e.to_string())?;
        let pick = params["pick"].as_bool().unwrap_or(false);
        let incoming = params
            .get("remote")
            .map(|v| {
                let options =
                    serde_json::from_value(v.clone()).map_err(|_| "Проверьте параметры ссылки.")?;
                remote::Remote::new(options)
            })
            .transpose()?;
        // Commit a new source and credential only after a complete, successful scan.
        if !pick && let Some(src) = incoming.as_ref().or(self.remote.as_ref()) {
            let graph = graph::analyze(src)?;
            remote::cancelled()?;
            let result = serde_json::to_vec(&graph).map_err(|e| e.to_string())?;
            if incoming.is_some() {
                self.remote = incoming;
            }
            self.root = None;
            self.review.clear();
            self.graph = Some(Arc::new(graph));
            return Ok(result);
        }
        let root = if self.root.is_none() || pick {
            rfd::FileDialog::new()
                .set_title("Открыть папку проекта")
                .pick_folder()
                .ok_or("Папка не выбрана")?
        } else {
            self.root.clone().unwrap()
        };
        let base = params["base"]
            .as_str()
            .unwrap_or(if pick { "HEAD" } else { &self.base });
        let committed = params["committed"]
            .as_bool()
            .unwrap_or(!pick && self.committed);
        let review = params["review"]
            .as_str()
            .unwrap_or(if pick { "" } else { &self.review });
        let g = graph::analyze(&project::Local {
            root: &root,
            base,
            committed,
            review,
        })?;
        let review = review.to_owned();
        let json = serde_json::to_vec(&g).map_err(|e| e.to_string())?;
        self.remote = None;
        self.review = review;
        self.root = Some(root);
        self.base = base.into();
        self.committed = committed;
        self.graph = Some(Arc::new(g));
        Ok(json)
    }
}
// Do not lock file/AST/search access while the language engines are running.
fn check_types(shared: &Mutex<Session>) -> Result<Vec<u8>, String> {
    let snapshot = shared
        .lock()
        .unwrap()
        .graph
        .clone()
        .ok_or("Сначала откройте проект")?;
    if snapshot.semantic.is_some() {
        return serde_json::to_vec(snapshot.as_ref()).map_err(|e| e.to_string());
    }
    let (result, start) = semantic::check(&snapshot)?;
    let mut session = shared.lock().unwrap();
    let graph = session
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
    let state = Arc::new(Mutex::new(Session {
        remote,
        root,
        base,
        committed,
        graph: None,
        semantic,
        review,
    }));
    let directory = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .map(|p| p.join("ScopeMap").join("WebView"));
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
