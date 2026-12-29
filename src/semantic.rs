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
#[cfg(windows)]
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
}
impl Positions {
    pub fn new(files: &[File], parsed: &[Parsed], offsets: &[usize]) -> Self {
        let mut p = Self::default();
        for (i, f) in files.iter().enumerate() {
            if f.diff.status == "D" || !matches!(f.lang, "Python" | "JavaScript" | "TypeScript") {
                continue;
            }
            let mut offsets_in_file = Offsets::default();
            for (j, &anchor) in parsed[i].anchors.iter().enumerate() {
                offsets_in_file.anchors.push((anchor, offsets[i] + j));
            }
            for call in &parsed[i].calls {
                if parsed[i].wasm.contains(&call.receiver) {
                    continue;
                }
                offsets_in_file.sites.push((call.end_byte, p.sites.len()));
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
    references: Vec<(usize, usize, usize, String)>,
    checked: Vec<usize>,
    hits: Vec<Hit>,
    imports: Vec<(usize, usize, usize)>,
    errors: usize,
}
#[derive(Serialize)]
pub struct Report {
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
fn run(payload: Vec<u8>) -> Result<Response, String> {
    #[cfg(windows)]
    let dir = std::env::current_exe()
        .map_err(|e| e.to_string())?
        .parent()
        .ok_or("Нет пути программы")?
        .join("engines");
    #[cfg(not(windows))]
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("engines");
    #[cfg(windows)]
    let node: PathBuf = dir.join("node.exe");
    #[cfg(not(windows))]
    let node: PathBuf = "node".into();
    let mut cmd = Command::new(node);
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
        return Err("В этом снимке нет исходников Python, TypeScript или JavaScript.".into());
    }
    #[derive(Serialize)]
    struct Input<'a> {
        id: usize,
        path: &'a str,
        text: &'a str,
        #[serde(flatten)]
        positions: &'a Offsets,
    }
    #[derive(Serialize)]
    struct Request<'a> {
        files: Vec<Input<'a>>,
        configs: std::collections::BTreeMap<&'a String, &'a String>,
    }
    let request = Request {
        files: positions
            .files
            .iter()
            .map(|(i, pos)| Input {
                id: *i,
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
    let response = run(serde_json::to_vec(&request).map_err(|e| e.to_string())?)?;
    Ok((response, started))
}
pub(crate) fn apply(g: &mut Graph, response: Response, started: Instant) -> Result<(), String> {
    let positions = &g.positions;
    let checked: HashSet<_> = response.checked.into_iter().collect();
    if checked.is_empty() {
        return Err(
            "Нет совместимых файлов для второго прохода. Проверьте синтаксис и наличие Flow."
                .into(),
        );
    }
    let file = g.file_index();
    let mut edges = Vec::new();
    let mut seen = HashSet::new();
    let mut errors = response.errors;
    for h in response.hits {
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
        edges.push(Edge {
            a: s.from,
            b: h.b,
            line: s.line,
            kind: "call",
            proof: if g.files[s.file].lang == "Python" {
                "pyright"
            } else {
                "ts"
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
                proof: "ts-path",
                types: None,
            });
        }
    }
    // Never let an unresolved typed call fall back to an old name-only edge.
    g.edges.retain(|e| {
        // Wasm exports are resolved separately from TypeScript call sites.
        if e.proof == "wasm-export" {
            return true;
        }
        if e.kind == "call" && checked.contains(&file[e.a]) {
            previous += 1;
            return false;
        }
        !imports.contains(&(e.a, e.line, e.b))
    });
    g.unresolved = g.unresolved + previous - resolved;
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
        skipped: positions.files.len() - checked.len(),
        calls: positions
            .sites
            .iter()
            .filter(|s| checked.contains(&s.file))
            .count(),
        previous,
        errors,
        elapsed,
        python,
        web: checked.len() - python,
    });
    g.positions = Positions::default();
    Ok(())
}
