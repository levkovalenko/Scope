//! Single-user HTTP transport, loopback by default. Only the HTML shell and a random instance
//! identifier are public. Authenticated requests share the same app as WebView2.
use crate::{
    api::{self, App},
    config::Config,
    workspace::Session,
};
use axum::{
    Router,
    body::to_bytes,
    extract::{ConnectInfo, Request, State},
    http::{HeaderMap, Method, StatusCode, header},
    response::{IntoResponse, Response},
};
use std::{
    fs,
    io::{Read, Write},
    net::{SocketAddr, TcpStream},
    path::{Path, PathBuf},
    process::Command,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

const LIMIT: usize = 2 * 1024 * 1024;
#[derive(Default)]
pub struct Options {
    pub config: Option<PathBuf>,
    pub init: bool,
    pub check: bool,
    pub serve: bool,
    pub open: bool,
    pub link: bool,
    pub quiet: bool,
    pub port: Option<u16>,
}
impl Options {
    pub fn enabled(&self) -> bool {
        self.serve || self.open || self.link || self.init || self.check
    }
    pub fn validate(&self, export: bool, source: bool) -> Result<(), String> {
        if self.enabled() && export {
            return Err("Для экспорта запустите Scope отдельно без режима сервера.".into());
        }
        if (self.init || self.check)
            && (self.open || self.serve || self.link || self.init && self.check)
            || self.config.is_some() && !self.enabled()
            || self.link && (self.serve || self.open)
            || self.quiet && !self.serve
            || self.port.is_some() && !self.enabled()
            || self.port == Some(0) && !self.serve
            || self.enabled() && !self.serve && source
        {
            return Err("Для запуска используйте --serve [--port N] [--open], для работающего сервера — --open или --link.".into());
        }
        Ok(())
    }
}
fn random_key() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| "Не удалось создать ключ сеанса")?;
    Ok(bytes.iter().map(|x| format!("{x:02x}")).collect())
}
fn state_dir(port: u16) -> Result<PathBuf, String> {
    #[cfg(windows)]
    let home = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .map(|p| p.join("ScopeMap"));
    #[cfg(not(windows))]
    let home = std::env::var_os("XDG_STATE_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .or_else(|| std::env::var_os("HOME").map(|p| PathBuf::from(p).join(".local/state")))
        .map(|p| p.join("scope-map"));
    let dir = home
        .filter(|p| p.is_absolute())
        .ok_or("Не найден каталог пользователя")?
        .join(format!("web-{port}"));
    let mut create = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        create.mode(0o700);
    }
    create
        .recursive(true)
        .create(&dir)
        .map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let meta = dir.symlink_metadata().map_err(|e| e.to_string())?;
        if !meta.is_dir() || meta.permissions().mode() & 0o077 != 0 {
            return Err(format!(
                "Нужна личная папка с правами 0700 · {}",
                dir.display()
            ));
        }
    }
    Ok(dir)
}
fn write_private(file: &Path, data: &str) -> Result<(), String> {
    let mut options = fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    if file.exists() {
        fs::remove_file(file).map_err(|e| e.to_string())?;
    }
    options
        .write(true)
        .create_new(true)
        .open(file)
        .and_then(|mut f| f.write_all(data.as_bytes()))
        .map_err(|e| e.to_string())
}
struct Login {
    dir: PathBuf,
}
impl Drop for Login {
    fn drop(&mut self) {
        for name in ["session", "open.html"] {
            let _ = fs::remove_file(self.dir.join(name));
        }
    }
}
fn open(dir: &Path) -> Result<(), String> {
    // Keep the bearer out of the system-wide process list.
    let path = dir.join("open.html");
    #[cfg(windows)]
    let launch = Command::new("rundll32.exe")
        .arg("url.dll,FileProtocolHandler")
        .arg(path)
        .spawn();
    #[cfg(not(windows))]
    let launch = Command::new("xdg-open").arg(path).spawn();
    launch
        .map(|mut child| {
            std::thread::spawn(move || {
                let _ = child.wait();
            });
        })
        .map_err(|_| "Не удалось открыть браузер. Используйте scope-map --link.".into())
}
fn existing(dir: &Path, cfg: &Config) -> Option<String> {
    let base = cfg.origin();
    let host = base.split_once("://")?.1;
    let record = fs::read_to_string(dir.join("session")).ok()?;
    let (id, token) = record.split_once('\n')?;
    if ![id, token]
        .iter()
        .all(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        return None;
    }
    let timeout = Duration::from_millis(500);
    let mut stream = TcpStream::connect_timeout(&cfg.probe(), timeout).ok()?;
    stream.set_read_timeout(Some(timeout)).ok()?;
    write!(
        stream,
        "GET /instance HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n"
    )
    .ok()?;
    let mut reply = String::new();
    stream.take(2048).read_to_string(&mut reply).ok()?;
    reply.ends_with(id).then(|| format!("{base}/#{token}"))
}
pub fn run(opts: Options, session: Session, semantic: Option<bool>) -> Result<(), String> {
    let (mut cfg, file) = Config::load(opts.config.as_deref(), opts.init, opts.port)?;
    if opts.init || opts.check {
        println!(
            "{}\n{} · {} · allowed_clients = {}",
            file.display(),
            cfg.bind,
            cfg.origin(),
            cfg.clients
                .iter()
                .map(|n| n.to_string())
                .collect::<Vec<_>>()
                .join(", ")
        );
        return Ok(());
    }
    let port = cfg.bind.port();
    let mut session = session;
    if session.root.is_none() && session.remote.is_none() {
        session.root = cfg.root.take();
    }
    let semantic = semantic.or(cfg.types);
    if !opts.serve {
        let dir = state_dir(port)?;
        for _ in 0..15 {
            if let Some(url) = existing(&dir, &cfg) {
                if opts.open {
                    return open(&dir);
                }
                println!("{url}");
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        return Err(format!(
            "Scope не запущен. Запустите scope-map --serve --port {port}"
        ));
    }
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .map_err(|e| e.to_string())?
        .block_on(serve(opts, session, semantic, cfg))
}
struct Server {
    cfg: Config,
    token: String,
    id: String,
    html: String,
    app: Mutex<App>,
    typing: Mutex<()>,
    // A second browser page takes control of the same workspace. Old file
    // indices must never be applied to a different project.
    view: AtomicU64,
    requests: Arc<tokio::sync::Semaphore>,
    switching: tokio::sync::RwLock<()>,
}
async fn serve(
    opts: Options,
    session: Session,
    semantic: Option<bool>,
    mut cfg: Config,
) -> Result<(), String> {
    let listener = tokio::net::TcpListener::bind(cfg.bind).await.map_err(|e| {
        format!(
            "Не удалось занять {}. Попробуйте --open или другой --port. {e}",
            cfg.bind
        )
    })?;
    cfg.bind = listener.local_addr().map_err(|e| e.to_string())?;
    let port = cfg.bind.port();
    let dir = state_dir(port)?;
    let _login = Login { dir: dir.clone() };
    let id = random_key()?;
    let token = random_key()?;
    let url = format!("{}/#{token}", cfg.origin());
    let app = Mutex::new(App::new(session, semantic, true, Some(&dir)));
    let html =
        String::from_utf8(api::dispatch(&app, "/", false, &[])?).map_err(|e| e.to_string())?;
    write_private(
        &dir.join("open.html"),
        &format!(
            r#"<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><script>location.replace("{url}")</script>"#
        ),
    )?;
    write_private(&dir.join("session"), &format!("{id}\n{token}"))?;
    let server = Arc::new(Server {
        cfg,
        token,
        id,
        app,
        typing: Mutex::new(()),
        html,
        view: AtomicU64::new(0),
        requests: Arc::new(tokio::sync::Semaphore::new(16)),
        switching: tokio::sync::RwLock::new(()),
    });
    if !opts.quiet {
        println!("{url}");
        let _ = std::io::stdout().flush();
    }
    if opts.open
        && let Err(e) = open(&dir)
    {
        eprintln!("{e}")
    }
    let router = Router::new().fallback(handle).with_state(server);
    axum::serve(
        listener,
        router.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown())
    .await
    .map_err(|e| e.to_string())
}
async fn shutdown() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        if let Ok(mut term) = signal(SignalKind::terminate()) {
            tokio::select! {_ = tokio::signal::ctrl_c()=>(), _ = term.recv()=>()}
        } else {
            let _ = tokio::signal::ctrl_c().await;
        }
    }
    #[cfg(not(unix))]
    let _ = tokio::signal::ctrl_c().await;
    crate::remote::status(true);
    crate::semantic::status(true);
}
fn error(status: StatusCode, text: &str) -> Response {
    (
        status,
        [(header::CONTENT_TYPE, "application/json")],
        serde_json::json!({"error":text}).to_string(),
    )
        .into_response()
}
fn header_value<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let mut values = headers.get_all(name).iter();
    let first = values.next()?.to_str().ok()?;
    values.next().is_none().then_some(first)
}
async fn handle(
    State(state): State<Arc<Server>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    req: Request,
) -> Response {
    let mut response = route(state, peer, req).await;
    for (name, value) in [
        ("cache-control", "no-store"),
        (
            "content-security-policy",
            "frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'",
        ),
        ("referrer-policy", "no-referrer"),
        ("x-content-type-options", "nosniff"),
        ("x-frame-options", "DENY"),
        ("cross-origin-resource-policy", "same-origin"),
        ("cross-origin-opener-policy", "same-origin"),
    ] {
        response
            .headers_mut()
            .insert(name, header::HeaderValue::from_static(value));
    }
    response
}
async fn route(state: Arc<Server>, peer: SocketAddr, req: Request) -> Response {
    let (parts, body) = req.into_parts();
    let h = &parts.headers;
    let host = header_value(h, "host").unwrap_or("");
    let denied = || {
        error(
            StatusCode::FORBIDDEN,
            "Запрос отклонён. Откройте Scope через локальную ссылку.",
        )
    };
    let origin = header_value(h, "origin");
    if h.contains_key("origin") && origin.is_none() || !state.cfg.valid_host(host, origin) {
        return denied();
    }
    if !(state.cfg.allows(peer.ip())
        || parts.uri.path() == "/instance" && peer.ip() == state.cfg.probe().ip())
    {
        return denied();
    }
    let path = parts.uri.path().to_owned();
    let post = parts.method == Method::POST;
    if !post && parts.method != Method::GET {
        return error(StatusCode::METHOD_NOT_ALLOWED, "Недопустимый метод");
    }
    if !post && path == "/" {
        return axum::response::Html(state.html.clone()).into_response();
    }
    if !post && path == "/instance" {
        return state.id.clone().into_response();
    }
    if !post && path == "/favicon.ico" {
        return StatusCode::NO_CONTENT.into_response();
    }
    if header_value(h, "authorization").and_then(|v| v.strip_prefix("Bearer "))
        != Some(&state.token)
    {
        return error(
            StatusCode::UNAUTHORIZED,
            "Ссылка устарела. Запустите scope-map --open.",
        );
    }
    if post
        && (!h.contains_key("origin")
            || header_value(h, "content-type").and_then(|s| s.split(';').next())
                != Some("application/json"))
    {
        return denied();
    }
    if post && (path == "/" || path.starts_with("/file/") || path == "/history" || path == "/save")
    {
        return denied();
    }
    let Ok(permit) = state.requests.clone().try_acquire_owned() else {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Слишком много одновременных запросов",
        );
    };
    let Ok(Ok(bytes)) = tokio::time::timeout(Duration::from_secs(10), to_bytes(body, LIMIT)).await
    else {
        return error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "Слишком большой или незавершённый запрос",
        );
    };
    let view = header_value(h, "x-scope-view").and_then(|s| s.parse::<u64>().ok());
    let result = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        if post && path == "/connect" {
            let _guard = state.switching.blocking_write();
            let id = state.view.fetch_add(1, Ordering::SeqCst) + 1;
            let choose = state
                .app
                .lock()
                .map_err(|_| "Перезапустите Scope".to_owned())?
                .needs_source();
            return Ok(serde_json::json!({"view":id,"choose":choose})
                .to_string()
                .into_bytes());
        }
        // Reloading the page can request the same type pass twice. Only start the next
        // pass after the first has put its result back into the graph.
        let _typing = (path == "/types")
            .then(|| {
                state
                    .typing
                    .lock()
                    .map_err(|_| "Перезапустите Scope".to_owned())
            })
            .transpose()?;
        // Long-running type checks use their own immutable graph guard in the app.
        let _guard = (!matches!(
            path.as_str(),
            "/types" | "/remote/cancel" | "/types/cancel" | "/types/status" | "/remote/status"
        ))
        .then(|| state.switching.blocking_read());
        let current = state.view.load(Ordering::SeqCst);
        if current == 0 || view != Some(current) {
            return Err(
                "Заново откройте эту страницу. Управление передано другой вкладке браузера.".into(),
            );
        }
        api::dispatch(&state.app, &path, post, &bytes)
    })
    .await;
    match result {
        Ok(Ok(data)) => (
            [(header::CONTENT_TYPE, "application/json; charset=utf-8")],
            data,
        )
            .into_response(),
        Ok(Err(message)) => error(StatusCode::BAD_REQUEST, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "Сбой обработки запроса"),
    }
}
