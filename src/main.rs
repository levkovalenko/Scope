#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]
mod architecture;
mod cycles;
mod graph;
mod parse;
mod project;
mod semantic;
#[cfg(windows)]
mod window;
use graph::Graph;
use std::path::{Path, PathBuf};

fn document(data: &str) -> String {
    let wasm: String = include_bytes!("../web/graph.wasm")
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    include_str!("../web/index.html")
        .replace("/*STYLE*/", include_str!("../web/style.css"))
        .replace("/*ROUTES*/", include_str!("../web/routes.js"))
        .replace("/*RELATIONS*/", include_str!("../web/relations.js"))
        .replace("/*COMPARE*/", include_str!("../web/compare.js"))
        .replace("/*QUALITY*/", include_str!("../web/quality.js"))
        .replace("/*MOVE*/", include_str!("../web/move.js"))
        .replace("/*MAP*/", include_str!("../web/map.js"))
        .replace("/*WORK*/", include_str!("../web/work.js"))
        .replace("/*APP*/", include_str!("../web/app.js"))
        .replace("/*THREADS*/", include_str!("../web/threads.js"))
        .replace("__WASM__", &wasm)
        .replace(
            "__SNAPSHOT__",
            &data
                .replace('<', "\\u003c")
                .replace('>', "\\u003e")
                .replace('&', "\\u0026"),
        )
}
fn snapshot(g: &Graph) -> String {
    let details = g
        .files
        .iter()
        .map(|f| parse::detail(&f.path, &f.text))
        .collect::<Vec<_>>();
    document(&serde_json::json!({"graph":g,"details":details}).to_string())
}
fn write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    std::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(path)
        .and_then(|mut f| f.write_all(bytes))
        .map_err(|e| format!("{} • {e}", path.display()))
}
fn run() -> Result<(), String> {
    let mut args = std::env::args().skip(1);
    let mut root = None;
    let mut base = "HEAD".to_string();
    let mut committed = false;
    let mut review = String::new();
    let mut semantic = None;
    let mut html = None;
    let mut json = None;
    while let Some(a) = args.next() {
        match a.as_str() {
            "--base" => base = args.next().ok_or("Укажите базу")?,
            "--review" => review = args.next().ok_or("Укажите URL")?,
            "--committed" => committed = true,
            "--semantic" => semantic = Some(true),
            "--fast" => semantic = Some(false),
            "--html" => html = Some(PathBuf::from(args.next().ok_or("Укажите путь HTML")?)),
            "--json" => json = Some(PathBuf::from(args.next().ok_or("Укажите путь JSON")?)),
            "--help" | "-h" => {
                println!(
                    "scope-map [folder] [--base main] [--committed] [--review URL] [--semantic | --fast] [--html map.html] [--json graph.json]"
                );
                return Ok(());
            }
            _ if !a.starts_with('-') && root.is_none() => root = Some(PathBuf::from(a)),
            _ => return Err(format!("Неизвестный параметр {a}")),
        }
    }
    #[cfg(windows)]
    if html.is_none() && json.is_none() {
        return window::open(root, base, committed, review, semantic);
    }
    let root = root.unwrap_or_else(|| PathBuf::from("."));
    let mut g = graph::analyze(&root, &base, committed, &review)?;
    if semantic == Some(true) {
        semantic::refine(&mut g)?;
    } else if semantic.is_none()
        && g.files.iter().any(|f| {
            f.diff.status != "D"
                && matches!(
                    f.lang,
                    "TypeScript" | "JavaScript" | "Python" | "Rust" | "C++"
                )
        })
        && let Err(error) = semantic::refine(&mut g)
    {
        eprintln!("Быстрая карта · {error}");
        g.meta.warnings.push(error);
    }
    eprintln!(
        "{} components, {} isolated • {} calls with types",
        g.architecture.groups,
        g.architecture.isolated,
        g.semantic.as_ref().map_or(0, |r| r.resolved)
    );
    eprintln!(
        "{} files, {} nodes, {} edges, {} unresolved, {} ms • {} warnings",
        g.files.len(),
        g.nodes.len(),
        g.edges.len(),
        g.unresolved,
        g.meta.elapsed,
        g.meta.warnings.len()
    );
    if html.is_none() && json.is_none() {
        println!("{}", serde_json::to_string(&g).unwrap())
    }
    if let Some(path) = json {
        write(&path, &serde_json::to_vec(&g).unwrap())?
    }
    if let Some(path) = html {
        write(&path, snapshot(&g).as_bytes())?
    }
    Ok(())
}
fn main() {
    if let Err(e) = run() {
        eprintln!("{e}");
        #[cfg(windows)]
        if !std::env::args_os().any(|a| a == "--json" || a == "--html") {
            rfd::MessageDialog::new()
                .set_title("Scope")
                .set_description(&e)
                .set_level(rfd::MessageLevel::Error)
                .show();
        }
        std::process::exit(1)
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn inline_data_cannot_close_script() {
        let doc = super::document(r#"{"text":"</script><script>window.test=1</script>"}"#);
        assert!(!doc.contains("<script>window.test"));
        assert!(!doc.contains("__WASM__"));
    }
}
