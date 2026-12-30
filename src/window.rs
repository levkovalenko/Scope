use super::*;
use std::sync::{Arc, Mutex};
use tao::{
    dpi::LogicalSize,
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoop},
    window::WindowBuilder,
};
use workspace::Session;
use wry::{WebViewBuilder, http::Response};
pub fn open(active: Session, semantic: Option<bool>) -> Result<(), String> {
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
    let state = Arc::new(Mutex::new(api::App::new(
        active,
        semantic,
        false,
        directory.as_deref(),
    )));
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
                let result = api::dispatch(
                    &shared,
                    req.uri().path(),
                    req.method() == "POST",
                    req.body(),
                );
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
