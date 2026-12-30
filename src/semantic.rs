//! Optional second pass. Keep source and declaration offsets from the exact AST
//! used for the fast graph, including committed/MR snapshots.
use crate::{
    graph::{Edge, Graph},
    parse::Parsed,
    project::File,
};
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::{
    collections::HashSet,
    io::{Read, Write},
    path::PathBuf,
    process::{Command, Stdio},
    time::{Duration, Instant},
};
static CANCEL: AtomicBool = AtomicBool::new(false);
static PROGRESS: AtomicUsize = AtomicUsize::new(0);
pub fn status(cancel: bool) -> Vec<u8> {
    if cancel {
        CANCEL.store(true, Ordering::Relaxed);
    }
    PROGRESS.load(Ordering::Relaxed).to_string().into_bytes()
}
struct Site {
    file: usize,
    from: usize,
    line: usize,
}
#[derive(Default)]
pub struct Positions {
    files: Vec<(usize, Offsets)>,
    sites: Vec<Site>,
}
#[derive(Serialize, Default)]
struct Offsets {
    anchors: Vec<(usize, usize)>,
    sites: Vec<(usize, usize)>,
    receivers: Vec<(usize, usize)>,
}
impl Positions {
    pub fn new(
        files: &[File],
        parsed: &[Parsed],
        offsets: &[usize],
        bridges: &HashSet<(usize, usize)>,
    ) -> Self {
        let mut p = Self::default();
        for (i, f) in files.iter().enumerate() {
            if f.diff.status == "D" || f.lang == "Blood" {
                continue;
            }
            let mut offsets_in_file = Offsets::default();
            for (j, &anchor) in parsed[i].anchors.iter().enumerate() {
                offsets_in_file.anchors.push((anchor, offsets[i] + j));
            }
            for call in &parsed[i].calls {
                if parsed[i].wasm.contains(&call.receiver) || bridges.contains(&(i, call.end_byte))
                {
                    continue;
                }
                let native = matches!(f.lang, "Rust" | "C++");
                if native && let Some(byte) = call.receiver_byte {
                    offsets_in_file.receivers.push((byte, p.sites.len()));
                }
                offsets_in_file.sites.push((
                    if native {
                        call.name_byte
                    } else {
                        call.end_byte
                    },
                    p.sites.len(),
                ));
                p.sites.push(Site {
                    file: i,
                    from: call.owner.map_or(i, |j| offsets[i] + j),
                    line: call.line,
                });
            }
            p.files.push((i, offsets_in_file));
        }
        p
    }
}
#[derive(Debug, Serialize, Deserialize)]
pub struct Types {
    receiver: String,
    signature: String,
    result: String,
    contract: bool,
}
#[derive(Deserialize)]
struct Hit {
    site: usize,
    b: usize,
    #[serde(flatten)]
    types: Box<Types>,
}
#[derive(Deserialize)]
pub(crate) struct Response {
    #[serde(default)]
    engines: Vec<Engine>,
    references: Vec<(usize, usize, usize, String)>,
    checked: Vec<usize>,
    hits: Vec<Hit>,
    imports: Vec<(usize, usize, usize)>,
    errors: usize,
}
#[derive(Serialize, Deserialize)]
struct Engine {
    name: String,
    status: String,
    files: usize,
    hits: usize,
    total: usize,
    configured: usize,
    ignored: usize,
}
#[derive(Serialize)]
pub struct Report {
    engines: Vec<Engine>,
    unknown_native: Vec<(usize, usize)>,
    references: usize,
    pub resolved: usize,
    checked: usize,
    skipped: usize,
    calls: usize,
    previous: usize,
    errors: usize,
    elapsed: u128,
    python: usize,
    web: usize,
}
struct Scratch(PathBuf);
impl Scratch {
    fn new() -> Result<Self, String> {
        let dir = std::env::temp_dir().join(format!(
            "scope-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let builder = &mut std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&dir).map_err(|e| e.to_string())?;
        Ok(Self(dir))
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        for _ in 0..15 {
            if std::fs::remove_dir_all(&self.0).is_ok() || !self.0.exists() {
                return;
            }
            std::thread::sleep(Duration::from_millis(80));
        }
    }
}
fn run(payload: Vec<u8>, native: bool) -> Result<Response, String> {
    #[cfg(windows)]
    let dir = std::env::current_exe()
        .map_err(|e| e.to_string())?
        .parent()
        .ok_or("Нет пути программы")?
        .join("engines");
    #[cfg(not(windows))]
    let dir = {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let installed = exe
            .parent()
            .ok_or("Не найден каталог Scope")?
            .join("engines");
        if installed.join("node").is_file() && installed.join("analyze.cjs").is_file() {
            installed
        } else {
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("engines")
        }
    };
    #[cfg(windows)]
    let node: PathBuf = dir.join("node.exe");
    #[cfg(not(windows))]
    let node: PathBuf = if dir.join("node").is_file() {
        dir.join("node")
    } else {
        "node".into()
    };
    let mut cmd = Command::new(node);
    // Own the temporary directory in the parent so cancellation and timeouts
    // remove source copies even if the worker has been forcibly terminated.
    let work = native.then(Scratch::new).transpose()?;
    if let Some(dir) = &work {
        cmd.env("SCOPE_SCRATCH", &dir.0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let mut child = cmd
        .current_dir(&dir)
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .env_remove("NODE_V8_COVERAGE")
        .args([
            "--max-old-space-size=5632",
            "--no-global-search-paths",
            "analyze.cjs",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| {
            format!("Не удалось запустить анализ типов. Проверьте Node.js и папку engines. {e}")
        })?;
    let mut input = child.stdin.take().unwrap();
    let mut output = child.stdout.take().unwrap();
    let progress = child.stderr.take().unwrap();
    std::thread::spawn(move || {
        use std::io::{BufRead, BufReader};
        for msg in BufReader::new(progress).lines().map_while(Result::ok) {
            if std::env::var_os("SCOPE_ENGINE_DEBUG").is_some() {
                eprintln!("{msg}");
            }
            if let Some(done) = msg.strip_prefix("files ").and_then(|v| v.parse().ok()) {
                PROGRESS.store(done, Ordering::Relaxed);
            }
        }
    });
    let writer = std::thread::spawn(move || input.write_all(&payload));
    let reader = std::thread::spawn(move || {
        let mut buf = vec![];
        output.read_to_end(&mut buf).map(|_| buf)
    });
    let start = Instant::now();
    loop {
        if CANCEL.load(Ordering::Relaxed) {
            let _ = child.kill();
            let _ = child.wait();
            return Err("Анализ остановлен пользователем.".into());
        }
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(Some(status)) => {
                return Err(format!(
                    "Процесс анализа типов завершился с ошибкой ({status}). Попробуйте открыть меньший модуль."
                ));
            }
            Ok(None) if start.elapsed() < Duration::from_secs(360) => {
                std::thread::sleep(Duration::from_millis(40))
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("Анализ типов остановлен. Лимит 360 секунд.".into());
            }
        }
    }
    writer
        .join()
        .map_err(|_| "Запись снимка")?
        .map_err(|e| e.to_string())?;
    let bytes = reader
        .join()
        .map_err(|_| "Чтение типов")?
        .map_err(|e| e.to_string())?;
    serde_json::from_slice(&bytes).map_err(|e| format!("Ответ анализатора типов повреждён. {e}"))
}

pub fn refine(g: &mut Graph) -> Result<(), String> {
    if g.semantic.is_some() || g.positions.files.is_empty() {
        return Ok(());
    }
    let (response, started) = check(g)?;
    apply(g, response, started)
}

pub(crate) fn check(g: &Graph) -> Result<(Response, Instant), String> {
    CANCEL.store(false, Ordering::Relaxed);
    PROGRESS.store(0, Ordering::Relaxed);
    let started = Instant::now();
    let positions = &g.positions;
    if positions.files.is_empty() {
        return Err(
            "В этом снимке нет исходников Python, TypeScript, JavaScript, Rust или C++.".into(),
        );
    }
    #[derive(Serialize)]
    struct Input<'a> {
        id: usize,
        lang: &'a str,
        changed: bool,
        path: &'a str,
        text: &'a str,
        #[serde(flatten)]
        positions: &'a Offsets,
    }
    #[derive(Serialize)]
    struct Request<'a> {
        files: Vec<Input<'a>>,
        root: &'a str,
        crates: std::collections::BTreeMap<String, crate::graph::Crate>,
        configs: std::collections::BTreeMap<&'a String, &'a String>,
    }
    let native_allowed = g.meta.remote.as_ref().is_none_or(|o| o.native);
    let request = Request {
        root: &g.meta.root,
        crates: crate::graph::crates(&g.meta),
        files: positions
            .files
            .iter()
            .filter(|(i, _)| native_allowed || !matches!(g.files[*i].lang, "Rust" | "C++"))
            .map(|(i, pos)| Input {
                id: *i,
                lang: g.files[*i].lang,
                changed: !g.files[*i].diff.status.is_empty(),
                path: &g.files[*i].path,
                text: &g.files[*i].text,
                positions: pos,
            })
            .collect(),
        configs: g
            .meta
            .manifests
            .iter()
            .filter(|(k, _)| k.ends_with(".json"))
            .collect(),
    };
    if request.files.is_empty() {
        return Err("В этом проекте уточнение типов требует временной копии Rust или C++.".into());
    }
    let native = request
        .files
        .iter()
        .any(|f| matches!(f.lang, "Rust" | "C++"));
    let response = run(
        serde_json::to_vec(&request).map_err(|e| e.to_string())?,
        native,
    )?;
    Ok((response, started))
}
pub(crate) fn apply(g: &mut Graph, response: Response, started: Instant) -> Result<(), String> {
    let positions = &g.positions;
    let checked: HashSet<_> = response.checked.into_iter().collect();
    if checked.is_empty() && response.engines.is_empty() {
        return Err(
            "Нет совместимых файлов для второго прохода. Проверьте синтаксис и наличие Flow."
                .into(),
        );
    }
    let file = g.file_index();
    let mut edges = Vec::new();
    let mut seen = HashSet::new();
    let mut errors = response.errors;
    for mut h in response.hits {
        let Some(s) = positions.sites.get(h.site) else {
            return Err("Неизвестная позиция вызова".into());
        };
        if !checked.contains(&s.file)
            || h.b < g.files.len()
            || h.b >= g.nodes.len()
            || !seen.insert(h.site)
        {
            errors += 1;
            continue;
        }
        if g.nodes[h.b]
            .parent
            .is_some_and(|p| g.nodes[p].kind == "interface")
        {
            h.types.contract = true;
        }
        edges.push(Edge {
            a: s.from,
            b: h.b,
            line: s.line,
            kind: "call",
            proof: match g.files[s.file].lang {
                "Python" => "pyright",
                "Rust" => "rust-analyzer",
                "C++" => "clangd",
                _ => "ts",
            },
            types: Some(h.types),
        });
    }
    let resolved = edges.len();
    let mut references = HashSet::new();
    for (a, b, line, proof) in response.references {
        let proof = match proof.as_str() {
            "extends" => "extends",
            "implements" => "implements",
            "annotation" => "annotation",
            _ => continue,
        };
        if a < file.len()
            && b < file.len()
            && checked.contains(&file[a])
            && a != b
            && references.insert((a, b, line, proof))
        {
            edges.push(Edge {
                a,
                b,
                line,
                kind: "type",
                proof,
                types: None,
            });
        }
    }
    let mut previous = 0;
    let mut imports = HashSet::new();
    let mut new_imports = Vec::new();
    for (a, line, b) in response.imports {
        if checked.contains(&a) && b < g.files.len() && a != b && imports.insert((a, line, b)) {
            new_imports.push(Edge {
                a,
                b,
                line,
                kind: "import",
                proof: if g.files[a].lang == "C++" {
                    "clang-include"
                } else {
                    "ts-path"
                },
                types: None,
            });
        }
    }
    // A module path remains useful when the file is gated by target cfg.
    let typed_lines = edges
        .iter()
        .filter(|e| e.kind == "call")
        .map(|e| (e.a, e.line))
        .collect::<HashSet<_>>();
    // Never let an unresolved typed call fall back to an old name-only edge.
    g.edges.retain(|e| {
        // Wasm exports are resolved separately from TypeScript call sites.
        if matches!(e.proof, "wasm-export" | "ffi-call")
            || (e.proof == "rust-path" && !typed_lines.contains(&(e.a, e.line)))
        {
            return true;
        }
        if e.kind == "call" && checked.contains(&file[e.a]) {
            previous += 1;
            return false;
        }
        !imports.contains(&(e.a, e.line, e.b))
    });
    g.unresolved = (g.unresolved + previous).saturating_sub(resolved);
    g.edges.extend(new_imports);
    g.edges.extend(edges);
    g.architecture = crate::architecture::detect(g);
    let elapsed = started.elapsed().as_millis();
    g.meta.elapsed += elapsed;
    let python = checked
        .iter()
        .filter(|&&i| g.files[i].lang == "Python")
        .count();
    g.semantic = Some(Report {
        resolved,
        references: references.len(),
        checked: checked.len(),
        skipped: positions.files.len().saturating_sub(checked.len()),
        calls: positions
            .sites
            .iter()
            .filter(|s| checked.contains(&s.file))
            .count(),
        previous,
        errors,
        elapsed,
        python,
        web: checked
            .iter()
            .filter(|&&i| matches!(g.files[i].lang, "JavaScript" | "TypeScript"))
            .count(),
        unknown_native: positions
            .sites
            .iter()
            .enumerate()
            .filter(|(i, s)| {
                checked.contains(&s.file)
                    && !seen.contains(i)
                    && matches!(g.files[s.file].lang, "Rust" | "C++")
            })
            .map(|(_, s)| (s.file, s.line))
            .collect(),
        engines: response.engines,
    });
    g.positions = Positions::default();
    Ok(())
}

#[cfg(all(test, unix))]
#[test]
#[ignore = "requires Node and rust-analyzer"]
fn cancel_native_pass_preserves_snapshot() {
    // The first file advances progress only after server initialization.
    // Keep the second busy until the same cancellation flag as in the UI is set.
    let repo = Scratch::new().unwrap();
    std::fs::write(repo.0.join("lib.rs"), "mod work;\npub struct Job;\n").unwrap();
    std::fs::write(
        repo.0.join("work.rs"),
        format!(
            "fn tick() {{}}\npub fn run() {{\n{}}}\n",
            "tick();\n".repeat(2000)
        ),
    )
    .unwrap();
    let mut g = crate::graph::analyze(&crate::project::Local {
        root: &repo.0,
        base: "HEAD",
        head: "",
        committed: false,
        review: "",
    })
    .unwrap();
    let before = serde_json::to_vec(&g).unwrap();
    PROGRESS.store(0, Ordering::Relaxed);
    let cancel = std::thread::spawn(|| {
        let start = Instant::now();
        while PROGRESS.load(Ordering::Relaxed) == 0 && start.elapsed() < Duration::from_secs(30) {
            std::thread::sleep(Duration::from_millis(10));
        }
        let count = PROGRESS.load(Ordering::Relaxed);
        CANCEL.store(true, Ordering::Relaxed);
        count
    });
    let outcome = refine(&mut g);
    let count = cancel.join().unwrap();
    CANCEL.store(false, Ordering::Relaxed);
    assert_eq!(count, 1, "expected a running Rust analysis");
    assert!(matches!(outcome,Err(e) if e.contains("остановлен пользователем")));
    assert_eq!(serde_json::to_vec(&g).unwrap(), before);
}
