use crate::{
    parse::{self, Parsed, Symbol},
    project::{self, File, Meta},
};
use rayon::prelude::*;
use serde::Serialize;
use std::{
    collections::{HashMap, HashSet},
    path::Path,
    time::Instant,
};

#[derive(Serialize, Debug)]
pub struct Edge {
    pub a: usize,
    pub b: usize,
    pub kind: &'static str,
    pub line: usize,
    pub proof: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub types: Option<Box<crate::semantic::Types>>,
}
#[derive(Serialize)]
pub struct Graph {
    pub meta: Meta,
    pub files: Vec<File>,
    pub nodes: Vec<Symbol>,
    pub edges: Vec<Edge>,
    pub unresolved: usize,
    pub cycles: Option<crate::cycles::Comparison>,
    pub architecture: crate::architecture::Architecture,
    pub semantic: Option<crate::semantic::Report>,
    #[serde(skip)]
    pub(crate) positions: crate::semantic::Positions,
}

impl Graph {
    pub fn file_index(&self) -> Vec<usize> {
        let mut files = (0..self.files.len()).collect::<Vec<_>>();
        for n in self.nodes.iter().skip(self.files.len()) {
            files.push(files[n.parent.unwrap()]);
        }
        files
    }
}
fn dir(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |p| p.0)
}
fn join(root: &str, name: &str) -> String {
    let mut bits = Vec::new();
    for part in root.split('/').chain(name.split('/')) {
        match part {
            "" | "." => {}
            ".." => {
                bits.pop();
            }
            s => bits.push(s),
        }
    }
    bits.join("/")
}
fn family(lang: &str) -> &str {
    match lang {
        "TypeScript" | "JavaScript" => "web",
        _ => lang,
    }
}
type Index = HashMap<String, Option<usize>>;
fn paths(files: &[File]) -> Index {
    let mut index = Index::new();
    for (i, f) in files.iter().enumerate() {
        if f.diff.status == "D" {
            continue;
        }
        let stem = f.path.rsplit_once('.').unwrap().0;
        let mut keys = vec![f.path.as_str(), stem];
        for suffix in ["/index", "/__init__", "/mod"] {
            if let Some(pkg) = stem.strip_suffix(suffix) {
                keys.push(pkg)
            }
        }
        for k in keys {
            index
                .entry(format!("{}/{}", family(f.lang), k))
                .and_modify(|v| *v = None)
                .or_insert(Some(i));
        }
    }
    index
}

#[derive(Default, Serialize)]
pub(crate) struct Crate {
    edition: String,
    lib: String,
    name: String,
    deps: HashMap<String, String>,
}
pub(crate) fn crates(meta: &Meta) -> std::collections::BTreeMap<String, Crate> {
    let mut out = std::collections::BTreeMap::new();
    for (file, text) in &meta.manifests {
        if !file.ends_with("Cargo.toml") {
            continue;
        }
        let root = dir(file);
        let Ok(d) = text.parse::<toml::Table>() else {
            continue;
        };
        let lib = d.get("lib");
        let Some(name) = lib
            .and_then(|t| t.get("name"))
            .or_else(|| d.get("package")?.get("name"))
            .and_then(|v| v.as_str())
        else {
            continue;
        };
        let path = lib
            .and_then(|t| t.get("path"))
            .and_then(|v| v.as_str())
            .unwrap_or("src/lib.rs");
        let mut deps = HashMap::new();
        for section in ["dependencies", "dev-dependencies", "build-dependencies"] {
            if let Some(t) = d.get(section).and_then(|x| x.as_table()) {
                for (key, val) in t {
                    if let Some(path) = val.get("path").and_then(|x| x.as_str()) {
                        deps.insert(key.replace('-', "_"), join(root, path));
                    }
                }
            }
        }
        out.insert(
            root.into(),
            Crate {
                edition: d
                    .get("package")
                    .and_then(|p| p.get("edition"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("2021")
                    .into(),
                name: name.replace('-', "_"),
                lib: join(root, path),
                deps,
            },
        );
    }
    out
}
fn resolve(
    index: &Index,
    packages: &std::collections::BTreeMap<String, Crate>,
    file: &File,
    spec: &str,
) -> Option<usize> {
    let mut root = dir(&file.path);
    let lookup = |key: &str| {
        index
            .get(&format!("{}/{}", family(file.lang), key))
            .copied()
            .flatten()
    };
    let mut key = spec.to_owned();
    let mut relative = false;
    match file.lang {
        "Python" => {
            let dots = spec.len() - spec.trim_start_matches('.').len();
            for _ in 1..dots {
                root = dir(root)
            }
            relative = dots != 0;
            key = spec[dots..].replace('.', "/");
        }
        "Rust" => {
            let path = spec.replace("::", "/");
            let (first, rest) = path.split_once('/').unwrap_or((&path, ""));
            let mut r = root;
            while !r.is_empty() && !packages.contains_key(r) {
                r = dir(r)
            }
            let package = packages.get(r);
            let dest = package.and_then(|c| {
                if first == "crate" || first == c.name {
                    Some(c)
                } else {
                    packages.get(c.deps.get(first)?)
                }
            });
            if let Some(c) = dest {
                let base = dir(&c.lib);
                let mut tail = rest;
                while !tail.is_empty() {
                    if let Some(hit) = lookup(&join(base, tail)) {
                        return Some(hit);
                    }
                    tail = dir(tail);
                }
                return lookup(&c.lib);
            }
            key = path.trim_start_matches("self/").to_string();
            if let Some(tail) = path.strip_prefix("crate/") {
                key = tail.to_owned();
                root = "src";
            }
            while let Some(t) = key.strip_prefix("super/") {
                root = dir(root);
                key = t.into()
            }
            for _ in 0..2 {
                if key.is_empty() {
                    break;
                }
                if let Some(v) = lookup(&join(root, &key))
                    .or_else(|| lookup(&join(file.path.trim_end_matches(".rs"), &key)))
                {
                    return Some(v);
                }
                key = dir(&key).into();
            }
            return None;
        }
        "JavaScript" | "TypeScript" if !spec.starts_with('.') => return None,
        _ => {}
    }
    if file.lang == "Python" && !relative {
        return lookup(&key).or_else(|| lookup(&format!("src/{key}")));
    }
    lookup(&join(root, &key)).or_else(|| {
        if family(file.lang) == "web" && spec.ends_with(".js") {
            return lookup(&join(root, spec.trim_end_matches(".js")));
        }
        if relative {
            None
        } else {
            lookup(&key).or_else(|| lookup(&format!("src/{key}")))
        }
    })
}

pub fn analyze(root: &Path, base: &str, committed: bool, review: &str) -> Result<Graph, String> {
    let start = Instant::now();
    let (meta, files) = project::collect(root, base, committed, review)?;
    if files.is_empty() {
        return Err("Нет поддерживаемых исходников. Проверьте путь и .gitignore".into());
    }
    let mut g = link(meta, files);
    if g.meta.git {
        if g.files.iter().any(|f| !f.diff.status.is_empty()) || g.meta.base != g.meta.head {
            match project::baseline(root, &g.meta.base) {
                Ok((meta, files)) => {
                    g.cycles = Some(crate::cycles::compare(&link(meta, files), &g))
                }
                Err(reason) => g
                    .meta
                    .warnings
                    .push(format!("Сравнение циклов недоступно · {reason}")),
            }
        } else {
            g.cycles = Some(crate::cycles::compare(&g, &g));
        }
    }
    g.meta.elapsed = start.elapsed().as_millis();
    Ok(g)
}
fn link(meta: Meta, mut files: Vec<File>) -> Graph {
    let parsed: Vec<Parsed> = files
        .par_iter_mut()
        .map(|f| {
            let p = parse::parse(&f.path, &f.text);
            f.errors = p.errors;
            p
        })
        .collect();
    let mut nodes = files
        .iter()
        .zip(&parsed)
        .map(|(f, p)| Symbol {
            name: f.path.rsplit('/').next().unwrap().into(),
            kind: "file",
            start: 1,
            end: f.lines.max(1),
            parent: None,
            complexity: p.symbols.iter().map(|v| v.complexity).sum(),
        })
        .collect::<Vec<_>>();
    let mut names: HashMap<(usize, &str), Vec<usize>> = HashMap::new();
    let mut foreign_exports = HashMap::<&str, Vec<(usize, usize)>>::new();
    let mut bridges = HashSet::new();
    let mut exports = HashMap::<&str, Vec<(usize, usize)>>::new();
    let mut blood: HashMap<&str, Vec<usize>> = HashMap::new();
    let mut offsets = vec![];
    for (file, p) in parsed.iter().enumerate() {
        let offset = nodes.len();
        offsets.push(offset);
        if files[file].diff.status != "D" {
            for (name, id) in p.c_exports.iter().chain(&p.exports) {
                foreign_exports
                    .entry(name)
                    .or_default()
                    .push((file, offset + id));
            }
            for (name, id) in &p.exports {
                exports
                    .entry(name.as_str())
                    .or_default()
                    .push((file, offset + id));
            }
        }
        for s in &p.symbols {
            names.entry((file, &s.name)).or_default().push(nodes.len());
            if files[file].lang == "Blood" {
                blood
                    .entry(s.name.rsplit('.').next().unwrap())
                    .or_default()
                    .push(nodes.len());
            }
            nodes.push(Symbol {
                name: s.name.clone(),
                parent: Some(s.parent.map_or(file, |n| n + offset)),
                kind: s.kind,
                start: s.start,
                end: s.end,
                complexity: s.complexity,
            });
        }
    }
    let index = paths(&files);
    let packages = crates(&meta);
    let mut basenames = HashMap::<&str, Option<usize>>::new();
    for (i, f) in files.iter().enumerate() {
        if f.diff.status != "D" {
            basenames
                .entry(f.path.rsplit('/').next().unwrap())
                .and_modify(|v| *v = None)
                .or_insert(Some(i));
        }
    }
    let mut unresolved = 0;
    let mut edges = vec![];
    for (i, p) in parsed.iter().enumerate() {
        let mut imports = HashSet::new();
        let mut aliases = HashMap::new();
        let mut explicit = HashMap::new();
        let mut modules = HashMap::new();
        // Connect only concrete, indexed literal paths. No macro expansion.
        for (path, line, owner) in &p.embeds {
            let path = join(dir(&files[i].path), path);
            if let Some((lang, _)) = parse::language(&path)
                && let Some(Some(dest)) = index.get(&format!("{}/{}", family(lang), path))
                && *dest != i
            {
                edges.push(Edge {
                    a: owner.map_or(i, |o| offsets[i] + o),
                    b: *dest,
                    kind: "import",
                    line: *line,
                    proof: "include",
                    types: None,
                });
            }
        }
        for (path, line, owner) in &p.commands {
            if let Some(Some(dest)) = basenames.get(path.as_str())
                && *dest != i
            {
                edges.push(Edge {
                    a: owner.map_or(i, |o| offsets[i] + o),
                    b: *dest,
                    kind: "import",
                    line: *line,
                    proof: "command-arg",
                    types: None,
                });
            }
        }
        for (symbol, line) in &p.ffi {
            if let Some(ids) = exports.get(symbol.as_str()) {
                let mut local = ids.iter().filter(|(file, _)| {
                    files[*file]
                        .path
                        .starts_with(&files[i].path[..files[i].path.len() - "package.blood".len()])
                });
                if let Some(&(_, dest)) = local.next()
                    && local.next().is_none()
                {
                    edges.push(Edge {
                        a: i,
                        b: dest,
                        kind: "import",
                        line: *line,
                        proof: "ffi",
                        types: None,
                    });
                }
            }
        }
        for imp in &p.imports {
            if family(files[i].lang) == "web"
                && imp.spec.starts_with('.')
                && (imp.spec.ends_with(".cjs") || imp.spec.ends_with(".mjs"))
                && let Some((stem, _)) = imp.spec.rsplit_once('.')
                && let Some(Some(dest)) =
                    index.get(&format!("web/{}.ts", join(dir(&files[i].path), stem)))
                && *dest != i
                && resolve(&index, &packages, &files[i], &imp.spec).is_none()
            {
                edges.push(Edge {
                    a: i,
                    b: *dest,
                    kind: "import",
                    line: imp.line,
                    proof: "source-pair",
                    types: None,
                });
            }
            if let Some(dest) = resolve(&index, &packages, &files[i], &imp.spec).filter(|v| *v != i)
            {
                imports.insert(dest);
                edges.push(Edge {
                    a: i,
                    b: dest,
                    kind: "import",
                    line: imp.line,
                    proof: "path",
                    types: None,
                });
                let parts = imp
                    .raw
                    .split(|c: char| !(c.is_alphanumeric() || c == '_' || c == '$'))
                    .filter(|v| !v.is_empty())
                    .collect::<Vec<_>>();
                if files[i].lang == "Python" {
                    if imp.raw.starts_with("import ") {
                        modules.insert(imp.spec.as_str(), dest);
                        if let Some(alias) = imp.raw.split_once(" as ") {
                            modules.insert(alias.1.trim(), dest);
                        }
                    }
                    if let Some(k) = parts.iter().position(|v| *v == "import") {
                        for part in &parts[k + 1..] {
                            explicit
                                .entry(*part)
                                .or_insert_with(HashSet::new)
                                .insert(dest);
                        }
                    }
                }
                for w in parts.windows(3) {
                    if w[1] == "as" {
                        aliases.insert(w[2], (dest, w[0]));
                    }
                }
            }
        }
        // Simple named types only. Do not select among competing declarations
        // or claim a runtime implementation for a static reference.
        let mut type_edges = HashSet::new();
        for (name, line, owner) in &p.type_refs {
            let a = owner.map_or(i, |o| offsets[i] + o);
            let mut candidates = Vec::new();
            if files[i].lang == "Blood" && !p.ns.is_empty() {
                if let Some(ids) = blood.get(name.as_str()) {
                    for &id in ids {
                        let dest = offsets.partition_point(|v| *v <= id).saturating_sub(1);
                        if p.ns == parsed[dest].ns {
                            candidates.push(id);
                        }
                    }
                }
            } else {
                for file in std::iter::once(&i).chain(imports.iter()) {
                    if let Some(ids) = names.get(&(*file, name.as_str())) {
                        candidates.extend(ids);
                    }
                }
            }
            candidates.retain(|&b| {
                matches!(
                    nodes[b].kind,
                    "class" | "struct" | "enum" | "interface" | "type"
                )
            });
            if let [b] = candidates.as_slice()
                && a != *b
                && type_edges.insert((a, *b, *line))
            {
                edges.push(Edge {
                    a,
                    b: *b,
                    kind: "type",
                    line: *line,
                    proof: "native-type",
                    types: None,
                });
            }
        }
        for call in &p.calls {
            let from = call.owner.map_or(i, |o| offsets[i] + o);
            let name = call.name.as_str();
            let mut candidates: Vec<&usize> = vec![];
            let mut proof = "local";
            let py = files[i].lang == "Python";
            let external = if py && p.libraries.contains(&call.receiver) {
                Some(name)
            } else if !call.qualified {
                p.foreign.get(name).map(String::as_str)
            } else {
                None
            };
            if let Some(symbol) = external
                && let Some([(dest, b)]) = foreign_exports.get(symbol).map(Vec::as_slice)
                && files[*dest].lang != files[i].lang
            {
                edges.push(Edge {
                    a: from,
                    b: *b,
                    kind: "call",
                    line: call.line,
                    proof: "ffi-call",
                    types: None,
                });
                bridges.insert((i, call.end_byte));
                continue;
            }
            if matches!(files[i].lang, "JavaScript" | "TypeScript")
                && p.wasm.contains(&call.receiver)
                && let Some([(_, dest)]) = exports.get(name).map(Vec::as_slice)
            {
                edges.push(Edge {
                    a: from,
                    b: *dest,
                    kind: "call",
                    line: call.line,
                    proof: "wasm-export",
                    types: None,
                });
                continue;
            }
            if files[i].lang == "Rust"
                && !call.receiver.is_empty()
                && let Some(dest) = resolve(&index, &packages, &files[i], &call.receiver)
                && let Some(ids) = names.get(&(dest, name))
            {
                let mut functions = ids
                    .iter()
                    .filter(|&&id| nodes[id].parent == Some(dest) && nodes[id].kind == "function");
                if let Some(&id) = functions.next()
                    && functions.next().is_none()
                {
                    edges.push(Edge {
                        a: from,
                        b: id,
                        kind: "call",
                        line: call.line,
                        proof: "rust-path",
                        types: None,
                    });
                    continue;
                }
            }
            if py && call.qualified {
                let receiver = call.receiver.as_str();
                if let Some(dest) = modules.get(receiver) {
                    if let Some(ids) = names.get(&(*dest, name)) {
                        candidates
                            .extend(ids.iter().filter(|id| nodes[**id].parent == Some(*dest)));
                        proof = "alias";
                    }
                } else {
                    let owner = call
                        .owner
                        .and_then(|k| p.symbols[k].parent)
                        .map(|id| offsets[i] + id);
                    let binding = p
                        .bindings
                        .get(&(call.owner, receiver.to_string()))
                        .map(|t| t.as_str())
                        .unwrap_or(receiver);
                    let (file, class) = aliases.get(binding).copied().unwrap_or_else(|| {
                        let dest = explicit
                            .get(binding)
                            .filter(|s| s.len() == 1)
                            .and_then(|s| s.iter().next())
                            .copied()
                            .unwrap_or(i);
                        (dest, binding)
                    });
                    if let Some(ids) = names.get(&(file, name)) {
                        for id in ids {
                            let Some(parent) = nodes[*id].parent else {
                                continue;
                            };
                            if nodes[parent].kind != "class" {
                                continue;
                            }
                            if matches!(receiver, "self" | "cls") && owner == Some(parent) {
                                proof = "owner";
                                candidates.push(id);
                            } else if !class.is_empty() && nodes[parent].name == class {
                                proof = "inferred";
                                candidates.push(id);
                            }
                        }
                    }
                }
            } else if let Some((dest, orig)) = aliases.get(name) {
                proof = "alias";
                if let Some(ids) = names.get(&(*dest, *orig)) {
                    candidates.extend(ids)
                }
            } else {
                if let Some(ids) = names.get(&(i, name)) {
                    candidates.extend(ids)
                }
                if candidates.is_empty() {
                    proof = "import";
                    for dest in &imports {
                        if py && !explicit.get(name).is_some_and(|s| s.contains(dest)) {
                            continue;
                        }
                        if let Some(ids) = names.get(&(*dest, name)) {
                            candidates.extend(ids)
                        }
                    }
                }
                if candidates.is_empty() && files[i].lang == "Blood" {
                    proof = "namespace";
                    if let Some(ids) = blood.get(name) {
                        candidates.extend(ids.iter().filter(|id| {
                            let t = offsets.partition_point(|v| v <= id).saturating_sub(1);
                            call.qualified || (!p.ns.is_empty() && parsed[t].ns == p.ns)
                        }));
                    }
                }
            }
            if py && !call.qualified {
                candidates.retain(|id| nodes[**id].kind != "method");
            }
            if call.qualified && !py {
                proof = "member"
            }
            if candidates.len() == 1 {
                edges.push(Edge {
                    a: from,
                    b: *candidates[0],
                    kind: "call",
                    line: call.line,
                    proof,
                    types: None,
                });
            } else {
                unresolved += 1
            }
        }
    }
    let positions = crate::semantic::Positions::new(&files, &parsed, &offsets, &bridges);
    let mut g = Graph {
        positions,
        cycles: None,
        semantic: None,
        architecture: Default::default(),
        meta,
        files,
        nodes,
        edges,
        unresolved,
    };
    g.architecture = crate::architecture::detect(&g);
    g
}

// Search only the indexed snapshot. The cursor addresses an allowed file and line.
#[cfg(any(windows, test))]
pub fn search(files: &[File], body: &[u8]) -> Result<Vec<u8>, String> {
    #[derive(serde::Deserialize)]
    struct Request {
        query: String,
        ids: Vec<usize>,
        cursor: (usize, usize),
    }
    let req: Request = serde_json::from_slice(body).map_err(|e| e.to_string())?;
    if req.query.is_empty() || req.ids.len() > files.len() {
        return Err("Проверьте строку поиска".to_owned());
    }
    let mut hits = Vec::new();
    let mut next = None;
    'outer: for (pos, id) in req.ids.into_iter().enumerate().skip(req.cursor.0) {
        let Some(file) = files.get(id) else { continue };
        let line = if pos == req.cursor.0 { req.cursor.1 } else { 0 };
        for (i, s) in file.text.lines().enumerate().skip(line) {
            if let Some(col) = s.find(&req.query) {
                if hits.len() == 60 {
                    next = Some((pos, i));
                    break 'outer;
                }
                let at = s[..col].char_indices().rev().nth(44).map_or(0, |(i, _)| i);
                let preview: String = s[at..].chars().take(175).collect();
                hits.push((id, i + 1, preview.trim().to_owned()))
            }
        }
    }
    serde_json::to_vec(&serde_json::json!({"hits":hits,"next":next})).map_err(|e| e.to_string())
}

#[cfg(test)]
mod regressions {
    use super::*;
    fn file(path: &str, text: &str) -> File {
        File {
            path: path.into(),
            lang: parse::language(path).unwrap().0,
            lines: text.lines().count(),
            churn: 0,
            diff: Default::default(),
            errors: 0,
            revision: String::new(),
            text: text.into(),
        }
    }
    #[test]
    fn member_receiver_controls_python_resolution() {
        let g = link(
            Meta::default(),
            vec![
                file(
                    "utils.py",
                    "class ContextList:\n    def get(self): pass\n    def run(self): self.get()",
                ),
                file(
                    "views.py",
                    "from utils import ContextList\ndef test(self):\n    self.client.get()\n    k = ContextList()\n    k.get()\n    get()",
                ),
            ],
        );
        let hits = g
            .edges
            .iter()
            .filter(|e| g.nodes[e.b].name == "get")
            .map(|e| (e.line, e.proof))
            .collect::<Vec<_>>();
        assert_eq!(hits, [(3, "owner"), (5, "inferred")]);
        assert_eq!(g.unresolved, 2);
    }
    #[test]
    fn cargo_path_and_flow() {
        let mut m = Meta::default();
        m.manifests.insert(
            "cli/Cargo.toml".into(),
            "[package]\nname='app'\n[lib]\nname='cli'".into(),
        );
        m.manifests.insert(
            "stream/Cargo.toml".into(),
            "[package]\nname='stream'\n[dependencies]\ncli={path='../cli'}".into(),
        );
        let g = link(
            m,
            vec![
                file("src/cli.ts", "export const item = 1"),
                file("cli/src/lib.rs", "cfg_rt! {\n pub fn spawn<T>(v:T){}\n}"),
                file("cli/src/bin/code/main.rs", "use cli::{spawn};"),
                file("stream/src/lib.rs", "use cli::spawn;"),
                file(
                    "ReactHooks.js",
                    "// @flow\nexport function useState<S>(initial:S): S {return initial;}",
                ),
            ],
        );
        assert!(g.edges.iter().all(|e| e.b == 1));
        assert_eq!(g.edges.len(), 2);
        for name in ["spawn", "useState"] {
            assert!(g.nodes.iter().any(|n| n.name == name && n.start == 2))
        }
    }
    #[test]
    fn text_search_cursor_and_scope() {
        let files = [
            file("tests.py", "# ёж"),
            file("items.py", &"# ёж\n".repeat(62)),
        ];
        for (at, count) in [(0, 60), (60, 2)] {
            let body = serde_json::json!({"query":"ёж","ids":[1],"cursor":[0,at]});
            let out: serde_json::Value =
                serde_json::from_slice(&search(&files, body.to_string().as_bytes()).unwrap())
                    .unwrap();
            assert_eq!(out["hits"].as_array().unwrap().len(), count);
            assert_eq!(out["hits"][0], serde_json::json!([1, at + 1, "# ёж"]));
            if at == 0 {
                assert_eq!(out["next"], serde_json::json!([0, 60]))
            }
        }
    }
}
