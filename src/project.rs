use crate::parse::language;
use ignore::WalkBuilder;
use rayon::prelude::*;
use serde::Serialize;
use similar::{ChangeTag, TextDiff};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    io::{BufRead, BufReader, Read, Write},
    path::Path,
    process::{Command, Stdio},
    time::Duration,
};

pub(crate) const MAX: u64 = 2 * 1024 * 1024;
type Inventory = BTreeMap<String, String>;
pub type Sources = BTreeMap<String, String>;

/// A source resolves both sides together. No paths or network handles are
/// passed on to the linkers, the cycle checker or the code viewer.
pub trait ProjectSource {
    fn snapshot(&self) -> Result<Snapshot, String>;
}
pub struct Snapshot {
    pub meta: Meta,
    pub files: Vec<File>,
    pub baseline: Option<(Meta, Vec<File>)>,
}

pub struct Local<'a> {
    pub root: &'a Path,
    pub base: &'a str,
    pub head: &'a str,
    pub committed: bool,
    pub review: &'a str,
}

impl ProjectSource for Local<'_> {
    fn snapshot(&self) -> Result<Snapshot, String> {
        let (mut meta, files) =
            collect(self.root, self.base, self.head, self.committed, self.review)?;
        let mut baseline = None;
        if meta.git && (meta.head != meta.base || files.iter().any(|f| !f.diff.status.is_empty())) {
            match git_baseline(self.root, &meta.base) {
                Ok(pair) => baseline = Some(pair),
                Err(reason) => meta
                    .warnings
                    .push(format!("Сравнение циклов недоступно · {reason}")),
            }
        }
        Ok(Snapshot {
            meta,
            files,
            baseline,
        })
    }
}

#[derive(Serialize, Default)]
pub struct Meta {
    pub title: String,
    pub key: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub legacy_key: String,
    pub target: String,
    pub selected: String,
    pub git: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote: Option<crate::remote::Origin>,
    pub branch: String,
    pub head: String,
    pub base: String,
    pub reference: String,
    pub committed: bool,
    pub warnings: Vec<String>,
    pub standard_libraries: usize,
    pub elapsed: u128,
    #[serde(skip)]
    pub manifests: HashMap<String, String>,
    #[serde(skip)]
    pub root: String,
}
#[derive(Serialize, Default)]
pub struct Change {
    pub added: Vec<usize>,
    pub removed: Vec<(usize, usize, String)>,
    pub status: String,
}
#[derive(Serialize)]
pub struct File {
    pub path: String,
    pub lang: &'static str,
    pub lines: usize,
    pub churn: usize,
    pub diff: Change,
    pub errors: usize,
    pub revision: String,
    #[serde(skip)]
    pub text: String,
}

fn git(root: &Path) -> Command {
    let mut c = Command::new("git");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x08000000);
    }
    c.current_dir(root)
        .args([
            "--no-optional-locks",
            "--no-pager",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "log.showSignature=false",
        ])
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_NO_LAZY_FETCH", "1");
    c
}
fn query(root: &Path, args: &[&str]) -> Result<String, String> {
    let out = git(root).args(args).output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_owned());
    }
    Ok(String::from_utf8_lossy(&out.stdout)
        .trim_end_matches(['\n', '\r'])
        .to_string())
}
pub(crate) fn excluded(p: &str) -> bool {
    p.split('/').any(|s| {
        matches!(
            s,
            "node_modules"
                | ".git"
                | ".venv"
                | "__pycache__"
                | "dist"
                | "build"
                | "target"
                | "vendor"
                | ".next"
                | ".tox"
                | "venv"
                | "coverage"
        )
    }) || p.ends_with(".min.js")
}
pub(crate) fn manifest(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or_default();
    name == "Cargo.toml"
        || name == "compile_commands.json"
        || ((name.starts_with("tsconfig") || name.starts_with("jsconfig"))
            && name.ends_with(".json"))
}
fn tree(root: &Path, rev: &str, meta: &mut Meta) -> Result<Inventory, String> {
    let mut files = Inventory::new();
    for row in query(root, &["ls-tree", "-rlz", rev, "--", "."])?.split_terminator('\0') {
        let Some((info, path)) = row.split_once('\t') else {
            continue;
        };
        let fields: Vec<_> = info.split_whitespace().collect();
        if fields.len() != 4
            || !fields[0].starts_with("100")
            || (excluded(path) && path != "build/compile_commands.json")
            || (!manifest(path) && language(path).is_none())
        {
            continue;
        }
        if fields[3].parse::<u64>().unwrap_or(u64::MAX) > MAX {
            meta.warnings.push(format!("{path} > 2 MiB"));
            continue;
        }
        files.insert(path.into(), fields[2].into());
    }
    Ok(files)
}
fn blobs(root: &Path, list: &Inventory) -> Result<HashMap<String, String>, String> {
    let mut out = HashMap::new();
    if list.is_empty() {
        return Ok(out);
    }
    let mut proc = git(root)
        .args(["cat-file", "--batch"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    let mut input = proc.stdin.take().unwrap();
    let mut pipe = BufReader::new(proc.stdout.take().unwrap());
    let hashes = list.values().cloned().collect::<Vec<_>>();
    let write = std::thread::spawn(move || -> std::io::Result<()> {
        for hash in hashes {
            writeln!(input, "{hash}")?
        }
        Ok(())
    });
    for path in list.keys() {
        let mut header = String::new();
        pipe.read_line(&mut header).map_err(|e| e.to_string())?;
        let size = header
            .split_whitespace()
            .nth(2)
            .and_then(|n| n.parse::<usize>().ok())
            .ok_or(format!("Нет объекта {path}"))?;
        if size > MAX as usize {
            return Err("Объект превышает лимит".into());
        }
        let mut buf = vec![0; size + 1];
        pipe.read_exact(&mut buf).map_err(|e| e.to_string())?;
        buf.pop();
        out.insert(path.clone(), String::from_utf8_lossy(&buf).into_owned());
    }
    write
        .join()
        .map_err(|_| "git cat-file")?
        .map_err(|e| e.to_string())?;
    if !proc.wait().map_err(|e| e.to_string())?.success() {
        return Err("git cat-file".into());
    }
    Ok(out)
}

fn work(root: &Path, meta: &mut Meta) -> BTreeMap<String, String> {
    let mut names = vec![];
    for item in WalkBuilder::new(root)
        .hidden(false)
        .git_global(false)
        .require_git(false)
        .follow_links(false)
        .filter_entry(|e| e.depth() == 0 || !excluded(&e.file_name().to_string_lossy()))
        .build()
    {
        let e = match item {
            Ok(e) => e,
            Err(e) => {
                meta.warnings.push(e.to_string());
                continue;
            }
        };
        if !e.file_type().is_some_and(|t| t.is_file()) {
            continue;
        }
        let key = e
            .path()
            .strip_prefix(root)
            .unwrap()
            .to_string_lossy()
            .replace('\\', "/");
        if manifest(&key) || language(&key).is_some() {
            names.push((key, e.into_path()))
        }
    }
    let db = root.join("build/compile_commands.json");
    if root
        .join("build")
        .symlink_metadata()
        .is_ok_and(|s| s.is_dir())
        && db.symlink_metadata().is_ok_and(|s| s.is_file())
    {
        names.push(("build/compile_commands.json".into(), db));
    }
    let files = names
        .into_par_iter()
        .map(|(key, path)| {
            let res = std::fs::metadata(&path)
                .map_err(|e| e.to_string())
                .and_then(|m| {
                    if m.len() > MAX {
                        Err("> 2 MiB".to_owned())
                    } else {
                        std::fs::read_to_string(path).map_err(|e| e.to_string())
                    }
                });
            (key, res)
        })
        .collect::<Vec<_>>();
    files
        .into_iter()
        .filter_map(|(k, r)| match r {
            Ok(s) => Some((k, s)),
            Err(e) => {
                meta.warnings.push(format!("{k} {e}"));
                None
            }
        })
        .collect()
}

fn diff(before: &str, after: &str, status: &str) -> Change {
    let mut d = Change {
        status: status.into(),
        ..Default::default()
    };
    let mut line = 1;
    let left = before.replace("\r\n", "\n");
    let right = after.replace("\r\n", "\n");
    let delta = TextDiff::configure()
        .timeout(Duration::from_millis(350))
        .diff_lines(&left, &right);
    for c in delta.iter_all_changes() {
        match c.tag() {
            ChangeTag::Delete => d.removed.push((
                line,
                c.old_index().unwrap() + 1,
                c.value().trim_end_matches(['\r', '\n']).to_string(),
            )),
            ChangeTag::Insert => {
                d.added.push(line);
                line += 1
            }
            ChangeTag::Equal => line += 1,
        }
    }
    d
}
/// The pasted URL is only an identifier. Git always uses the existing origin.
fn fetch_review(root: &Path, url: &str) -> Result<(String, String), String> {
    let raw = url
        .strip_prefix("https://")
        .ok_or("Ссылка должна начинаться с https://")?;
    let raw = raw.split(['?', '#']).next().unwrap();
    let (project, tail, kind, tag) = if let Some((p, t)) = raw.split_once("/-/merge_requests/") {
        (p, t, "merge-requests", "MR")
    } else if let Some((p, t)) = raw.split_once("/pull/") {
        (p, t, "pull", "PR")
    } else {
        return Err("Ожидается ссылка на GitLab MR или GitHub PR".into());
    };
    let id = tail
        .split('/')
        .next()
        .unwrap()
        .parse::<u64>()
        .map_err(|_| "Неверный номер MR/PR")?;
    let remote = query(root, &["config", "--get", "remote.origin.url"])
        .map_err(|_| "В локальном проекте нет origin")?;
    let stored = remote.trim_end_matches('/').trim_end_matches(".git");
    let stored = if let Some(p) = stored
        .strip_prefix("https://")
        .or_else(|| stored.strip_prefix("ssh://"))
    {
        p.rsplit('@').next().unwrap().to_string()
    } else if let Some(p) = stored.strip_prefix("git@") {
        p.replacen(':', "/", 1)
    } else {
        return Err("Нужен HTTPS или SSH origin".into());
    };
    if project != stored {
        return Err("Ссылка не соответствует origin выбранного проекта".into());
    }
    let dest = format!("refs/scope/{kind}/{id}");
    let spec = format!("+refs/{kind}/{id}/head:{dest}");
    query(
        root,
        &[
            "fetch",
            "--no-tags",
            "--no-write-fetch-head",
            "--no-recurse-submodules",
            "origin",
            &spec,
        ],
    )
    .map_err(|_| "Не удалось получить MR/PR. Проверьте номер и доступ Git к origin")?;
    Ok((
        query(root, &["rev-parse", "--verify", &dest])?,
        format!("{tag} #{id}"),
    ))
}

fn library(path: &str, text: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    name.starts_with("lib.")
        && name.ends_with(".d.ts")
        && text.contains("Copyright (c) Microsoft Corporation")
        && text.contains(r#"reference no-default-lib="true""#)
}
fn git_baseline(root: &Path, rev: &str) -> Result<(Meta, Vec<File>), String> {
    let mut meta = Meta::default();
    let entries = tree(root, rev, &mut meta)?;
    Ok(baseline_files(
        meta,
        blobs(root, &entries)?.into_iter().collect(),
    ))
}

fn baseline_files(mut meta: Meta, sources: Sources) -> (Meta, Vec<File>) {
    let mut files = vec![];
    for (path, text) in sources {
        if manifest(&path) {
            meta.manifests.insert(path, text);
            continue;
        }
        if library(&path, &text) {
            continue;
        }
        let Some((lang, _)) = language(&path) else {
            continue;
        };
        files.push(File {
            lines: text.lines().count(),
            path,
            text,
            lang,
            errors: 0,
            churn: 0,
            revision: String::new(),
            diff: Change::default(),
        });
    }
    (meta, files)
}

#[cfg(any(windows, test))]
pub fn branches(root: &Path) -> Result<Vec<String>, String> {
    Ok(query(
        root,
        &[
            "for-each-ref",
            "--format=%(refname:short)",
            "refs/heads",
            "refs/remotes",
            "refs/tags",
        ],
    )?
    .lines()
    .filter(|s| !s.ends_with("/HEAD"))
    .map(str::to_owned)
    .collect())
}
fn commit(root: &Path, name: &str) -> Result<String, String> {
    query(
        root,
        &[
            "rev-parse",
            "--verify",
            "--end-of-options",
            &format!("{name}^{{commit}}"),
        ],
    )
    .map_err(|_| format!("Не найдена версия {name}"))
}

fn collect(
    root: &Path,
    base: &str,
    selected: &str,
    committed: bool,
    review: &str,
) -> Result<(Meta, Vec<File>), String> {
    if !selected.is_empty() && !review.is_empty() {
        return Err("Выберите либо версию, либо PR/MR.".into());
    }
    let committed = committed || !review.is_empty() || !selected.is_empty();
    if !root.is_dir() {
        return Err("Выберите папку с проектом".into());
    }
    let mut meta = Meta {
        root: root
            .canonicalize()
            .unwrap_or(root.into())
            .to_string_lossy()
            .trim_start_matches(r"\\?\")
            .into(),
        title: root
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into(),
        committed,
        reference: base.into(),
        selected: selected.into(),
        ..Default::default()
    };
    use std::hash::{Hash, Hasher};
    let mut key = std::hash::DefaultHasher::new();
    root.canonicalize().unwrap_or(root.into()).hash(&mut key);
    meta.key = format!("{:x}", key.finish());
    let mut changes = HashSet::new();
    let mut old = Inventory::new();
    let mut head = Inventory::new();
    let mut churn = HashMap::new();
    if let Ok(rev) = query(root, &["rev-parse", "--verify", "HEAD"]) {
        meta.git = true;
        meta.head = rev;
        meta.branch = query(root, &["branch", "--show-current"]).unwrap_or_default();
        let reference = if base.is_empty() { "HEAD" } else { base };
        let target = commit(root, reference)
            .map_err(|_| format!("Не найдена локальная база {reference}"))?;
        meta.target = target.clone();
        if !selected.is_empty() && selected != "HEAD" {
            meta.head = commit(root, selected)?;
            meta.branch = selected.into();
        }
        if !review.is_empty() {
            (meta.head, meta.branch) = fetch_review(root, review)?;
        }
        meta.legacy_key = meta.key;
        if review.is_empty() {
            let identity = if meta.branch.is_empty() {
                &meta.head
            } else {
                &meta.branch
            };
            (reference, identity, committed).hash(&mut key);
        } else {
            meta.branch.hash(&mut key);
        }
        meta.key = format!("local-{:016x}", key.finish());
        meta.base = query(root, &["merge-base", &target, &meta.head])?;
        old = tree(root, &meta.base.clone(), &mut meta)?;
        if committed {
            head = tree(root, &meta.head.clone(), &mut meta)?;
        }
        let mut args = vec![
            "diff",
            "--relative",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "--name-only",
            "-z",
            &meta.base,
        ];
        if committed {
            args.push(&meta.head)
        }
        args.extend(["--", "."]);
        changes.extend(
            query(root, &args)?
                .split_terminator('\0')
                .map(str::to_string),
        );
        if let Ok(names) = query(
            root,
            &[
                "log",
                "-100",
                "--relative",
                "--no-renames",
                "--format=",
                "--name-only",
                "-z",
                &meta.head,
                "--",
                ".",
            ],
        ) {
            for path in names.split_terminator('\0') {
                *churn
                    .entry(path.trim_start_matches('\n').to_string())
                    .or_insert(0usize) += 1;
            }
        }
    } else if committed || (!base.is_empty() && base != "HEAD") {
        return Err("Для сравнения веток нужен Git и хотя бы один коммит".into());
    }
    let sources = if committed {
        blobs(root, &head)?.into_iter().collect::<BTreeMap<_, _>>()
    } else {
        work(root, &mut meta)
    };
    old.retain(|k, _| !manifest(k));
    let wanted = old
        .iter()
        .filter(|(k, _)| changes.contains(*k))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    let before = blobs(root, &wanted)?;
    let deleted: HashSet<_> = before
        .keys()
        .filter(|k| {
            if committed {
                !head.contains_key(*k)
            } else {
                !root.join(k).exists()
            }
        })
        .cloned()
        .collect();
    Ok(assemble(
        meta,
        sources,
        old.into_keys().collect(),
        before,
        deleted,
        churn,
    ))
}

/// Both trees are read from immutable commits. Missing data must not be
/// interpreted as a deletion: the provider removes skipped paths on both sides.
pub fn from_trees(meta: Meta, sources: Sources, base: Option<Sources>) -> Snapshot {
    let mut before = HashMap::new();
    let mut deleted = HashSet::new();
    let tracked = if let Some(old) = &base {
        for (path, text) in old {
            if manifest(path) || sources.get(path) == Some(text) {
                continue;
            }
            before.insert(path.clone(), text.clone());
            if !sources.contains_key(path) {
                deleted.insert(path.clone());
            }
        }
        old.keys().cloned().collect()
    } else {
        sources.keys().cloned().collect()
    };
    let (meta, files) = assemble(meta, sources, tracked, before, deleted, HashMap::new());
    Snapshot {
        meta,
        files,
        baseline: base.map(|items| baseline_files(Meta::default(), items)),
    }
}

fn assemble(
    mut meta: Meta,
    mut sources: Sources,
    tracked: HashSet<String>,
    mut before: HashMap<String, String>,
    deleted: HashSet<String>,
    churn: HashMap<String, usize>,
) -> (Meta, Vec<File>) {
    use std::hash::{Hash, Hasher};
    for path in &deleted {
        sources.insert(path.clone(), String::new());
    }
    for key in sources
        .keys()
        .filter(|k| manifest(k))
        .cloned()
        .collect::<Vec<_>>()
    {
        meta.manifests
            .insert(key.clone(), sources.remove(&key).unwrap());
    }
    sources.retain(|path, text| {
        let stdlib = library(path, text)
            && !before.contains_key(path)
            && (!meta.git || tracked.contains(path));
        meta.standard_libraries += usize::from(stdlib);
        !stdlib
    });
    let files = sources
        .into_iter()
        .map(|(path, text)| {
            let prev = before.remove(&path);
            let status = if !meta.git {
                ""
            } else if deleted.contains(&path) {
                "D"
            } else if !tracked.contains(&path) {
                "A"
            } else if prev.is_some() {
                "M"
            } else {
                ""
            };
            (path, text, prev, status)
        })
        .collect::<Vec<_>>()
        .into_par_iter()
        .map(|(path, text, prev, status)| {
            let delta = if status.is_empty() {
                Change::default()
            } else {
                diff(prev.as_deref().unwrap_or(""), &text, status)
            };
            let mut revision = std::hash::DefaultHasher::new();
            text.hash(&mut revision);
            File {
                revision: format!("{:016x}", revision.finish()),
                lang: language(&path).unwrap().0,
                lines: text.lines().count(),
                churn: *churn.get(&path).unwrap_or(&0),
                errors: 0,
                path,
                text,
                diff: delta,
            }
        })
        .collect();
    (meta, files)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn git_line_anchors() {
        let d = diff("first\nold\nlast\n", "first\r\nnew\r\nlast\r\n", "M");
        assert_eq!(d.added, vec![2]);
        assert_eq!(d.removed, vec![(2, 2, "old".into())]);
        assert_eq!(diff("a\nb\n", "a\n", "M").removed[0].0, 2);
    }
}
