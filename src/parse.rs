use serde::Serialize;
use tree_sitter::{Language, Node, Parser};
use tree_sitter_language::LanguageFn;
unsafe extern "C" {
    fn tree_sitter_blood() -> *const ();
}
pub fn language(path: &str) -> Option<(&'static str, Language)> {
    let ext = path.rsplit('.').next()?.to_ascii_lowercase();
    Some(match ext.as_str() {
        "py" | "pyi" => ("Python", tree_sitter_python::LANGUAGE.into()),
        "js" | "mjs" | "cjs" | "jsx" => ("JavaScript", tree_sitter_javascript::LANGUAGE.into()),
        "tsx" => ("TypeScript", tree_sitter_typescript::LANGUAGE_TSX.into()),
        "ts" | "mts" | "cts" => (
            "TypeScript",
            tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
        ),
        "cpp" | "cc" | "cxx" | "hpp" | "hxx" | "hh" | "h" => {
            ("C++", tree_sitter_cpp::LANGUAGE.into())
        }
        "rs" => ("Rust", tree_sitter_rust::LANGUAGE.into()),
        // The C entry point is linked by build.rs from the vendored grammar.
        "blood" => (
            "Blood",
            unsafe { LanguageFn::from_raw(tree_sitter_blood) }.into(),
        ),
        _ => return None,
    })
}

#[derive(Serialize, Debug)]
pub struct Symbol {
    pub name: String,
    pub kind: &'static str,
    pub start: usize,
    pub end: usize,
    pub parent: Option<usize>,
    pub complexity: usize,
}
pub struct Call {
    pub end_byte: usize,
    pub name_byte: usize,
    pub receiver_byte: Option<usize>,
    pub name: String,
    pub owner: Option<usize>,
    pub line: usize,
    pub qualified: bool,
    pub receiver: String,
}
pub struct Import {
    pub spec: String,
    pub line: usize,
    pub raw: String,
}
#[derive(Default)]
pub struct Parsed {
    pub symbols: Vec<Symbol>,
    pub anchors: Vec<usize>,
    pub calls: Vec<Call>,
    pub imports: Vec<Import>,
    pub errors: usize,
    pub ns: String,
    pub type_refs: Vec<(String, usize, Option<usize>)>,
    pub commands: Vec<(String, usize, Option<usize>)>,
    pub exports: Vec<(String, usize)>,
    pub c_exports: Vec<(String, usize)>,
    pub foreign: std::collections::HashMap<String, String>,
    pub libraries: std::collections::HashSet<String>,
    pub ffi: Vec<(String, usize)>,
    pub embeds: Vec<(String, usize, Option<usize>)>,
    pub wasm: std::collections::HashSet<String>,
    pub bindings: std::collections::HashMap<(Option<usize>, String), String>,
}
fn txt<'a>(n: Node, s: &'a str) -> &'a str {
    &s[n.byte_range()]
}
fn leaf(n: Node) -> Node {
    for field in [
        "field",
        "attribute",
        "property",
        "name",
        "declarator",
        "function",
    ] {
        if let Some(v) = n.child_by_field_name(field) {
            return leaf(v);
        }
    }
    if n.named_child_count() == 0 {
        return n;
    }
    leaf(n.named_child(n.named_child_count() - 1).unwrap())
}
fn definition(n: Node, lang: &str, s: &str) -> Option<(String, &'static str, usize)> {
    let kind = match n.kind() {
        "function_definition"
        | "function_declaration"
        | "generator_function_declaration"
        | "function_item"
        | "fn_item" => "function",
        "declaration" | "field_declaration"
            if lang == "C++"
                && n.child_by_field_name("declarator")
                    .is_some_and(|d| d.kind() == "function_declarator") =>
        {
            "function"
        }
        "method_definition"
        | "abstract_method_signature"
        | "method_signature"
        | "function_signature_item" => "method",
        "class_declaration"
        | "abstract_class_declaration"
        | "class_definition"
        | "class_specifier" => "class",
        "interface_declaration" | "trait_item" => "interface",
        "struct_item" | "struct_specifier" => "struct",
        "enum_item" | "enum_declaration" | "enum_specifier" => "enum",
        "type_alias_declaration" | "type_item" => "type",
        "impl_item" => "impl",
        "mod_item" if n.child_by_field_name("body").is_some() => "module",
        "variable_declarator" | "public_field_definition" | "field_definition"
            if matches!(
                n.child_by_field_name("value")?.kind(),
                "arrow_function" | "function_expression" | "generator_function"
            ) =>
        {
            "function"
        }
        _ => return None,
    };
    let mut name = n
        .child_by_field_name("name")
        .or_else(|| n.child_by_field_name("declarator"))
        .or_else(|| n.child_by_field_name("property"))
        .or_else(|| n.child_by_field_name("type"))?;
    if lang == "C++" && kind == "function" {
        name = leaf(name)
    }
    let value = txt(name, s);
    if value.is_empty()
        || value.len() > 256
        || (matches!(lang, "JavaScript" | "TypeScript")
            && matches!(value, "if" | "else" | "for" | "while" | "switch" | "catch"))
    {
        return None;
    }
    Some((value.to_owned(), kind, name.start_byte()))
}
// Only explicit C linkage can cross a language boundary by symbol name.
fn c_link(n: Node, s: &str, lang: &str, name: &str, index: usize, p: &mut Parsed) {
    let mut parent = n.parent();
    let mut linkage = false;
    while let Some(node) = parent {
        if matches!(node.kind(), "linkage_specification" | "foreign_mod_item") {
            linkage = txt(node, s)
                .trim_start_matches("unsafe ")
                .starts_with("extern \"C\"");
            break;
        }
        if !matches!(node.kind(), "declaration_list" | "attribute_item") {
            break;
        }
        parent = node.parent();
    }
    if lang == "C++" && linkage {
        if n.kind() == "function_definition" {
            p.c_exports.push((name.into(), index));
        } else {
            p.foreign.insert(name.into(), name.into());
        }
    }
    if lang != "Rust" {
        return;
    }
    let mut prev = n.prev_named_sibling();
    let mut raw = false;
    let mut symbol = None;
    while let Some(attr) = prev.filter(|a| a.kind() == "attribute_item") {
        let val = txt(attr, s).replace(' ', "");
        let body = val
            .trim_start_matches("#[")
            .trim_end_matches(']')
            .trim_start_matches("unsafe(")
            .trim_end_matches(')');
        if body == "no_mangle" {
            raw = true
        }
        if let Some((key, value)) = body.split_once('=')
            && matches!(key, "export_name" | "link_name")
            && let Ok(v) = serde_json::from_str::<String>(value)
        {
            symbol = Some(v);
        }
        prev = attr.prev_named_sibling()
    }
    if linkage && n.kind() == "function_signature_item" {
        p.foreign
            .insert(name.into(), symbol.unwrap_or_else(|| name.into()));
    } else if n.kind() == "function_item"
        && (raw || symbol.is_some())
        && txt(n, s)
            .split('{')
            .next()
            .is_some_and(|sig| sig.contains("extern \"C\""))
    {
        p.c_exports
            .push((symbol.unwrap_or_else(|| name.into()), index));
    }
}
fn spec(n: Node, s: &str) -> Option<String> {
    let raw = txt(n, s);
    let source = match n.kind() {
        "import_statement" | "export_statement" if n.child_by_field_name("source").is_some() => {
            txt(n.child_by_field_name("source")?, s)
        }
        "import_from_statement" => txt(n.child_by_field_name("module_name")?, s),
        "import_statement" => raw.split_whitespace().nth(1)?.trim_end_matches(','),
        "preproc_include" => txt(n.child_by_field_name("path")?, s),
        "use_declaration" => txt(n.child_by_field_name("argument")?, s)
            .split(['{', ' '])
            .next()?
            .trim_end_matches("::"),
        "mod_item" if n.child_by_field_name("body").is_none() => {
            txt(n.child_by_field_name("name")?, s)
        }
        "call_expression" if txt(n.child_by_field_name("function")?, s) == "require" => {
            txt(n.child_by_field_name("arguments")?.named_child(0)?, s)
        }
        _ => return None,
    };
    Some(source.trim_matches(&['\'', '"', '<', '>'][..]).to_string())
}

// Keep original byte offsets so navigation, highlighting and line notes agree.
// Only transparent cfg wrappers are inspected, arbitrary macros are never run.
fn parsed_tree(path: &str, s: &str) -> Option<tree_sitter::Tree> {
    let (lang, language) = language(path)?;
    let mut p = Parser::new();
    p.set_language(&language).ok()?;
    let tree = p.parse(s, None)?;
    if lang == "JavaScript"
        && s.get(..s.len().min(2048)).unwrap_or(s).contains("@flow")
        && tree.root_node().has_error()
    {
        p.set_language(&tree_sitter_typescript::LANGUAGE_TSX.into())
            .ok()?;
        let alternative = p.parse(s, None)?;
        if errors(&alternative) < errors(&tree) {
            return Some(alternative);
        }
    }
    if lang == "Rust" && s.contains("cfg_") {
        let mut data = None;
        let mut stack = vec![tree.root_node()];
        while let Some(n) = stack.pop() {
            if n.kind() == "macro_invocation"
                && txt(n, s).starts_with("cfg_")
                && let Some(body) = n.named_child(n.named_child_count().saturating_sub(1))
                && body.kind() == "token_tree"
                && txt(body, s).starts_with('{')
                && txt(body, s).ends_with('}')
            {
                let b = data.get_or_insert_with(|| s.as_bytes().to_vec());
                for c in &mut b[n.start_byte()..=body.start_byte()] {
                    if *c != b'\n' {
                        *c = b' '
                    }
                }
                b[body.end_byte() - 1] = b' ';
            }
            let mut cursor = n.walk();
            stack.extend(n.named_children(&mut cursor));
        }
        if let Some(b) = data {
            return p.parse(b, None);
        }
    }
    Some(tree)
}
fn errors(tree: &tree_sitter::Tree) -> usize {
    let mut todo = vec![tree.root_node()];
    let mut k = 0;
    while let Some(n) = todo.pop() {
        if n.is_missing() || n.is_error() {
            k += 1
        }
        if n.has_error() {
            let mut c = n.walk();
            todo.extend(n.children(&mut c));
        }
    }
    k
}

pub fn parse(path: &str, s: &str) -> Parsed {
    let (lang, _) = language(path).unwrap();
    let Some(tree) = parsed_tree(path, s) else {
        return Parsed {
            errors: 1,
            ..Default::default()
        };
    };
    let mut result = Parsed::default();
    let mut stack = vec![(tree.root_node(), None::<usize>)];
    while let Some((n, mut owner)) = stack.pop() {
        let line = n.start_position().row + 1;
        if n.is_error() || n.is_missing() {
            result.errors += 1
        }
        match (lang, n.kind()) {
            ("Rust" | "C++", "type_identifier") | ("Blood", "type_path") => {
                let name = txt(n, s);
                if name.len() < 160 && name.chars().all(|c| c == '_' || c.is_alphanumeric()) {
                    result.type_refs.push((name.into(), line, owner));
                }
            }
            ("Rust", "scoped_use_list") | ("Rust", "scoped_identifier") => {
                // In use crate::{a::Foo,b::{Bar,Baz}}, the outer path
                // alone is insufficient to identify modules a and b.
                if let Some(parent) = n.parent()
                    && parent.kind() == "use_list"
                    && let Some(prefix) = parent.parent()
                    && let Some(base) = prefix.child_by_field_name("path")
                    && let Some(module) = n.child_by_field_name("path")
                {
                    let spec = format!("{}::{}", txt(base, s), txt(module, s));
                    result.imports.push(Import {
                        spec,
                        line,
                        raw: txt(n, s).to_owned(),
                    });
                }
            }
            ("Rust", "string_literal") => {
                if let Ok(name) = serde_json::from_str::<String>(txt(n, s))
                    && language(&name).is_some()
                {
                    let mut ancestor = n.parent();
                    while let Some(node) = ancestor {
                        if node.kind() == "call_expression" {
                            if let Some(target) = node.child_by_field_name("function")
                                && matches!(txt(leaf(target), s), "args" | "arg")
                            {
                                result.commands.push((name, line, owner));
                            }
                            break;
                        }
                        if !matches!(
                            node.kind(),
                            "arguments" | "array_expression" | "reference_expression"
                        ) {
                            break;
                        }
                        ancestor = node.parent();
                    }
                }
            }
            ("Rust", "macro_invocation") => {
                if let Some((mac, args)) = txt(n, s).split_once('!')
                    && matches!(mac.trim(), "include_str" | "include" | "include_bytes")
                    && let Some(lit) = args
                        .trim()
                        .strip_prefix('(')
                        .and_then(|a| a.strip_suffix(')'))
                    && let Ok(path) =
                        serde_json::from_str::<String>(lit.trim().trim_end_matches(','))
                {
                    result.embeds.push((path, line, owner));
                }
            }
            ("Blood", "attribute") => {
                if let Some(id) = owner
                    && let Some(arg) = txt(n, s)
                        .strip_prefix("@export(")
                        .and_then(|v| v.strip_suffix(')'))
                    && let Ok(name) = serde_json::from_str::<String>(arg.trim())
                {
                    result.exports.push((name, id));
                }
            }
            ("Blood", "field_initializer") if path.ends_with("package.blood") => {
                if let Some((key, value)) = txt(n, s).split_once(':')
                    && key.trim() == "symbols"
                    && let Ok(symbols) = serde_json::from_str::<Vec<String>>(value.trim())
                {
                    result
                        .ffi
                        .extend(symbols.into_iter().map(|symbol| (symbol, line)));
                }
            }
            ("JavaScript" | "TypeScript", "variable_declarator" | "assignment_expression") => {
                let lhs = n
                    .child_by_field_name("name")
                    .or_else(|| n.child_by_field_name("left"));
                let rhs = n
                    .child_by_field_name("value")
                    .or_else(|| n.child_by_field_name("right"));
                if let (Some(left), Some(right)) = (lhs, rhs)
                    && left.kind() == "identifier"
                    && right.kind() == "member_expression"
                    && txt(right, s).ends_with(".exports")
                    && (txt(right, s).contains("WebAssembly.instantiate")
                        || txt(right, s).ends_with(".instance.exports"))
                {
                    result.wasm.insert(txt(left, s).into());
                }
            }
            _ => {}
        }
        if n.kind() == "namespace_item" {
            result.ns = txt(n, s)
                .split_whitespace()
                .nth(1)
                .unwrap_or("")
                .to_string()
        }
        if let Some((name, mut kind, anchor)) = definition(n, lang, s) {
            result.anchors.push(anchor);
            if kind == "function"
                && owner
                    .is_some_and(|o| matches!(result.symbols[o].kind, "class" | "struct" | "impl"))
            {
                kind = "method"
            }
            let idx = result.symbols.len();
            if matches!(lang, "Rust" | "C++") && matches!(kind, "function" | "method") {
                c_link(n, s, lang, &name, idx, &mut result);
            }
            result.symbols.push(Symbol {
                name,
                kind,
                start: line,
                end: n.end_position().row + 1,
                parent: owner,
                complexity: usize::from(matches!(kind, "method" | "function")),
            });
            owner = Some(idx);
        }
        if let Some(id) = owner
            && matches!(
                n.kind(),
                "if_statement"
                    | "if_expression"
                    | "if_expr"
                    | "elif_clause"
                    | "for_statement"
                    | "for_expression"
                    | "for_in_statement"
                    | "for_expr"
                    | "while_statement"
                    | "while_expr"
                    | "while_expression"
                    | "except_clause"
                    | "catch_clause"
                    | "match_arm"
                    | "case_clause"
                    | "switch_case"
                    | "conditional_expression"
                    | "ternary_expression"
            )
        {
            result.symbols[id].complexity += 1;
        }
        if lang == "Python"
            && n.kind() == "assignment"
            && let Some(lhs) = n.child_by_field_name("left")
            && lhs.kind() == "identifier"
        {
            if let Some(target) = n
                .child_by_field_name("right")
                .filter(|r| r.kind() == "call")
                .and_then(|r| r.child_by_field_name("function"))
                && matches!(
                    txt(target, s),
                    "ctypes.CDLL" | "ctypes.WinDLL" | "ctypes.PyDLL"
                )
            {
                result.libraries.insert(txt(lhs, s).into());
            }
            let value = n
                .child_by_field_name("right")
                .filter(|r| r.kind() == "call")
                .and_then(|r| r.child_by_field_name("function"))
                .filter(|f| f.kind() == "identifier")
                .map(|f| txt(f, s))
                .unwrap_or("");
            result
                .bindings
                .entry((owner, txt(lhs, s).to_owned()))
                .and_modify(|prior| {
                    if prior != value {
                        prior.clear()
                    }
                })
                .or_insert_with(|| value.to_owned());
        }
        if let Some(spec) = spec(n, s) {
            if !spec.is_empty() {
                result.imports.push(Import {
                    spec,
                    line,
                    raw: txt(n, s).to_owned(),
                })
            }
        } else if matches!(
            n.kind(),
            "call"
                | "call_expression"
                | "new_expression"
                | "call_expr"
                | "generic_call_expr"
                | "call_block_expr"
        ) && let Some(target) = n
            .child_by_field_name("function")
            .or_else(|| n.child_by_field_name("constructor"))
        {
            let name = txt(leaf(target), s);
            if !name.is_empty() && name.len() < 160 {
                result.calls.push(Call {
                    end_byte: n.end_byte(),
                    name_byte: leaf(target).start_byte(),
                    receiver_byte: target
                        .child_by_field_name("value")
                        .or_else(|| target.child_by_field_name("argument"))
                        .filter(|v| matches!(v.kind(), "identifier" | "self" | "this"))
                        .map(|v| v.start_byte()),
                    name: name.into(),
                    owner,
                    line: if matches!(lang, "Rust" | "C++") {
                        leaf(target).start_position().row + 1
                    } else {
                        line
                    },
                    qualified: txt(target, s) != name,
                    receiver: target
                        .child_by_field_name("object")
                        .or_else(|| target.child_by_field_name("value"))
                        .or_else(|| target.child_by_field_name("path"))
                        .or_else(|| target.child_by_field_name("argument"))
                        .map(|r| txt(r, s))
                        .filter(|r| r.len() < 160)
                        .unwrap_or_default()
                        .into(),
                })
            }
        }
        let mut cursor = n.walk();
        let first = stack.len();
        for c in n.children(&mut cursor) {
            if c.is_named() || c.is_missing() {
                stack.push((c, owner))
            }
        }
        stack[first..].reverse();
    }
    result
}

// Flat preorder with depth, node kind, inclusive rows and UTF-8 byte columns.
fn syntax(tree: Option<&tree_sitter::Tree>) -> Vec<(u32, String, usize, usize, usize, usize)> {
    let mut out = vec![];
    if let Some(tree) = tree {
        let mut stack = vec![(tree.root_node(), 0)];
        while let Some((n, depth)) = stack.pop() {
            let a = n.start_position();
            let b = n.end_position();
            out.push((
                depth,
                n.kind().into(),
                a.row + 1,
                b.row + 1,
                a.column,
                b.column,
            ));
            let len = stack.len();
            let mut cursor = n.walk();
            for c in n.named_children(&mut cursor) {
                stack.push((c, depth + 1))
            }
            stack[len..].reverse();
        }
    }
    out
}

pub fn detail(path: &str, s: &str) -> serde_json::Value {
    let mut tokens = Vec::new();
    let parsed = parsed_tree(path, s);
    if let Some(tree) = parsed.as_ref() {
        let mut stack = vec![tree.root_node()];
        while let Some(n) = stack.pop() {
            let k = n.kind();
            let label = if k.contains("comment") {
                "comment"
            } else if matches!(
                k,
                "string"
                    | "string_literal"
                    | "template_string"
                    | "raw_string_literal"
                    | "char_literal"
                    | "character_literal"
                    | "raw_string"
                    | "block_string"
                    | "bytes_string"
                    | "system_lib_string"
            ) {
                "str"
            } else if matches!(
                k,
                "integer"
                    | "float"
                    | "number"
                    | "integer_literal"
                    | "float_literal"
                    | "number_literal"
                    | "true"
                    | "false"
                    | "null"
                    | "None"
                    | "True"
                    | "False"
                    | "boolean"
            ) {
                "num"
            } else if matches!(
                k,
                "type_identifier"
                    | "primitive_type"
                    | "predefined_type"
                    | "scalar_type"
                    | "type_path"
                    | "built_in_type"
            ) {
                "type"
            } else if n.child_count() == 0
                && !n.is_named()
                && k.starts_with(|c: char| c.is_alphabetic() || c == '#')
            {
                "key"
            } else if n.child_count() == 0
                && (k.contains("identifier") || k == "property")
                && s[n.end_byte()..].trim_start().starts_with('(')
            {
                "fn"
            } else {
                ""
            };
            if !label.is_empty() {
                tokens.push((n.start_byte(), n.end_byte(), label));
                continue;
            }
            let mut cursor = n.walk();
            let start = stack.len();
            for c in n.children(&mut cursor) {
                stack.push(c)
            }
            stack[start..].reverse();
        }
    }
    serde_json::json!({"source":s,"tokens":tokens,"ast":syntax(parsed.as_ref())})
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cpp_uses_declarator_and_not_return_type() {
        let p = parse("file.cc", "int work(int x) { return x; }");
        assert_eq!(p.symbols[0].name, "work");
    }
    #[test]
    fn unicode_ranges_and_owners() {
        let s = "class Цена:\n    def сумма(self):\n        return итог(5)\n";
        let p = parse("a.py", s);
        assert_eq!(p.symbols[1].parent, Some(0));
        assert_eq!(p.calls[0].owner, Some(1));
        assert_eq!(p.calls[0].name, "итог");
        let d = detail("a.py", s);
        for span in d["tokens"].as_array().unwrap() {
            let a = span[0].as_u64().unwrap() as usize;
            let b = span[1].as_u64().unwrap() as usize;
            assert!(s.get(a..b).is_some());
        }
    }
    #[test]
    fn grammars_produce_named_nodes() {
        for (file, code) in [
            ("a.blood", "namespace x\npub fn task() -> u64 { 4 }"),
            ("a.py", "def task(): pass"),
            ("a.rs", "fn task() {}"),
            ("a.cpp", "void task() {}"),
            ("a.ts", "const task = (): number => 2"),
            ("a.js", "export function task(){}"),
            ("a.tsx", "const task = () => <div/>"),
        ] {
            let p = parse(file, code);
            assert_eq!(p.errors, 0, "{file}");
            assert_eq!(p.symbols[0].name, "task", "{file}");
            assert!(syntax(parsed_tree(file, code).as_ref()).len() > 1);
        }
    }
}
