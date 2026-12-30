#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]
mod architecture;
mod cycles;
mod graph;
mod parse;
mod project;
mod remote;
mod semantic;
#[cfg(windows)]
mod vault;
#[cfg(windows)]
mod window;
#[cfg(any(windows, test))]
mod workspace;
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
        .replace("/*SOURCES*/", include_str!("../web/sources.js"))
        .replace("/*DESK*/", include_str!("../web/desk.js"))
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
    let mut head = String::new();
    let mut explicit_base = false;
    let mut review = String::new();
    let mut semantic = None;
    let mut options = remote::Options::default();
    let mut token_stdin = false;
    let mut html = None;
    let mut json = None;
    while let Some(a) = args.next() {
        match a.as_str() {
            "--base" => {
                explicit_base = true;
                base = args.next().ok_or("Укажите базу")?;
            }
            "--head" => head = args.next().ok_or("Укажите проверяемую версию")?,
            "--review" => review = args.next().ok_or("Укажите URL")?,
            "--committed" => committed = true,
            "--url" => options.link = args.next().ok_or("Укажите ссылку")?,
            "--gitlab-server" => options.server = args.next().ok_or("Укажите адрес GitLab")?,
            "--ref" => options.revision = args.next().ok_or("Укажите ветку, тег или SHA")?,
            "--temporary-native" => options.native = true,
            "--token-stdin" => token_stdin = true,
            "--semantic" => semantic = Some(true),
            "--fast" => semantic = Some(false),
            "--html" => html = Some(PathBuf::from(args.next().ok_or("Укажите путь HTML")?)),
            "--json" => json = Some(PathBuf::from(args.next().ok_or("Укажите путь JSON")?)),
            "--help" | "-h" => {
                println!(
                    "scope-map [folder | --url HTTPS [--ref branch] [--gitlab-server HTTPS] [--token-stdin] [--temporary-native]] [--base main] [--head branch] [--committed] [--review URL] [--semantic | --fast] [--html map.html] [--json graph.json]"
                );
                return Ok(());
            }
            _ if a.starts_with("https://") && options.link.is_empty() => options.link = a,
            _ if !a.starts_with('-') && root.is_none() => root = Some(PathBuf::from(a)),
            _ => return Err(format!("Неизвестный параметр {a}")),
        }
    }
    let remote = if options.link.is_empty() {
        if token_stdin
            || !options.server.is_empty()
            || !options.revision.is_empty()
            || options.native
        {
            return Err("Для этих параметров нужна --url".into());
        }
        None
    } else {
        if !head.is_empty() {
            if !options.revision.is_empty() {
                return Err("Укажите только одну из --ref и --head.".into());
            }
            options.revision = head.clone();
        }
        if explicit_base {
            options.base = base.clone();
        }
        if root.is_some() || !review.is_empty() || committed {
            return Err("Укажите либо ссылку, либо локальную папку с параметрами Git.".into());
        }
        if token_stdin {
            use std::io::{BufRead, Read};
            std::io::stdin()
                .lock()
                .take(4098)
                .read_line(&mut options.token)
                .map_err(|_| "Не удалось прочитать токен.")?;
            options.token = options.token.trim().to_owned();
            if options.token.is_empty() {
                return Err("Пустой токен.".into());
            }
        }
        Some(remote::Remote::new(options)?)
    };
    #[cfg(windows)]
    if html.is_none() && json.is_none() {
        return window::open(root, base, head, committed, review, semantic, remote);
    }
    let root = root.unwrap_or_else(|| PathBuf::from("."));
    let mut g = match remote.as_ref() {
        Some(src) => graph::analyze(src)?,
        None => graph::analyze(&project::Local {
            root: &root,
            base: &base,
            head: &head,
            committed,
            review: &review,
        })?,
    };
    if semantic == Some(true) {
        semantic::refine(&mut g)?;
    } else if semantic.is_none()
        && g.files.iter().any(|f| {
            f.diff.status != "D"
                && (matches!(f.lang, "TypeScript" | "JavaScript" | "Python")
                    || (matches!(f.lang, "Rust" | "C++")
                        && remote.as_ref().is_none_or(|src| src.native)))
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
