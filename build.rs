fn main() {
    let dir = "vendor/blood/src";
    println!("cargo:rerun-if-changed={dir}");
    cc::Build::new()
        .include(dir)
        .file(format!("{dir}/parser.c"))
        .file(format!("{dir}/scanner.c"))
        .warnings(false)
        .compile("tree-sitter-blood");
}
