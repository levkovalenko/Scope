use super::*;
use serde_json::json;
use std::{cell::RefCell, collections::VecDeque, io::Cursor};

fn source(link: &str, server: &str) -> Result<Remote, String> {
    Remote::new(Options {
        link: link.into(),
        server: server.into(),
        ..Default::default()
    })
}

#[test]
fn validate_source_before_connecting() {
    for s in [
        "http://github.com/x/y",
        "https://u:pass@github.com/x/y",
        "https://github.com/a/b/tree/main",
        "https://github.com/a/b/pull/0",
        "https://github.com/a/b/pull/2/bad",
        "https://foo.github.com/a/b",
        "https://gitlab.com/group/../g/repo",
        "https://gitlab.com/g/%2e%2e/repo",
        "https://gitlab.com/g/a/-/blob/x",
        "https://gitlab.com/org/project/-/merge_requests/invalid",
    ] {
        assert!(source(s, "").is_err(), "{s}");
    }
    let root = "https://git.corp.example:8443/gitlab";
    for s in [
        "https://git.corp.example/gitlab/g/p",
        "https://git.corp.example:8443/gitlab-other/g/p",
        "https://other.example:8443/gitlab/g/p",
    ] {
        assert!(source(s, root).is_err());
    }
    let gl = source(
        &format!("{root}/a/b/x/-/merge_requests/52/diffs#note_12"),
        root,
    )
    .unwrap();
    assert_eq!(gl.api(), format!("{root}/api/v4/projects/a%2Fb%2Fx"));
    assert_eq!(gl.review, Some(52));
    assert_eq!(
        source("https://gitlab.com/group/sub/repo.git/", "")
            .unwrap()
            .project,
        "group/sub/repo"
    );
    assert_eq!(
        source("https://github.com/a/b/pull/21/files?test=1", "")
            .unwrap()
            .link(),
        "https://github.com/a/b/pull/21"
    );
}

struct Mock(RefCell<VecDeque<(String, Vec<u8>)>>);
impl Transport for Mock {
    fn get(&self, url: &str, _archive: bool) -> Result<Box<dyn Read>, String> {
        let (expected, raw) = self.0.borrow_mut().pop_front().unwrap();
        assert_eq!(url, expected);
        Ok(Box::new(Cursor::new(raw)))
    }
}
fn pack(rows: &[(&str, &str)]) -> Vec<u8> {
    use flate2::{Compression, write::GzEncoder};
    let mut tar = tar::Builder::new(GzEncoder::new(Vec::new(), Compression::fast()));
    for (name, data) in rows {
        let mut h = tar::Header::new_gnu();
        h.set_size(data.len() as u64);
        h.set_mode(0o644);
        h.set_cksum();
        tar.append_data(&mut h, name, data.as_bytes()).unwrap();
    }
    tar.into_inner().unwrap().finish().unwrap()
}

#[test]
fn github_frozen_pr_uses_merge_base() {
    let src = source("https://github.com/owner/project/pull/5", "").unwrap();
    let api = src.api();
    let head = "a".repeat(40);
    let base = "b".repeat(40);
    let target = "c".repeat(40);
    let mock = Mock(RefCell::new(VecDeque::from([
        (
            format!("{api}/pulls/5"),
            json!({"head":{"sha":head,"ref":"fix"},"base":{"sha":target,"ref":"trunk"}})
                .to_string()
                .into_bytes(),
        ),
        (
            format!("{api}/compare/{target}...{head}?per_page=1"),
            json!({"merge_base_commit":{"sha":base}})
                .to_string()
                .into_bytes(),
        ),
        (
            format!("{api}/tarball/{head}"),
            pack(&[
                ("repo-head/code.py", "x=1"),
                ("repo-head/added.rs", "fn main(){}"),
                ("repo-head/target/b.rs", ""),
            ]),
        ),
        (
            format!("{api}/tarball/{base}"),
            pack(&[
                ("repo-base/code.py", "x=0"),
                ("repo-base/deleted.py", "x=2"),
            ]),
        ),
    ])));
    let snapshot = src.read(&mock).unwrap();
    assert_eq!(snapshot.meta.base, base);
    assert_eq!(snapshot.meta.head, head);
    assert_eq!(snapshot.meta.remote.unwrap().target, target);
    assert_eq!(
        snapshot
            .files
            .iter()
            .map(|f| f.diff.status.as_str())
            .collect::<Vec<_>>(),
        ["A", "M", "D"]
    );
    assert_eq!(snapshot.baseline.unwrap().1.len(), 2);
    assert!(mock.0.borrow().is_empty());
}

#[test]
fn github_repository_uses_pinned_version() {
    let src = source("https://github.com/org/repo", "").unwrap();
    let api = src.api();
    let head = "2".repeat(40);
    let mock = Mock(RefCell::new(VecDeque::from([
        (api.clone(), br#"{"default_branch":"team/main"}"#.to_vec()),
        (
            format!("{api}/commits?sha=team%2Fmain&per_page=1"),
            json!([{"sha":head}]).to_string().into_bytes(),
        ),
        (
            format!("{api}/tarball/{head}"),
            pack(&[("project/src/ok.py", "print(1)")]),
        ),
    ])));
    let s = src.read(&mock).unwrap();
    assert_eq!(s.files[0].diff.status, "");
    assert!(s.baseline.is_none());
    assert_eq!(s.meta.branch, "team/main");
    assert_eq!(s.meta.head, head);
}

#[test]
fn reject_ambiguous_or_corrupt_archives() {
    let mut short = pack(&[("a/x.py", "x")]);
    short.truncate(short.len() - 5);
    for input in [
        short,
        pack(&[("a/x.py", "x"), ("a/x.py", "y")]),
        pack(&[("a/x.py", "x"), ("b/y.py", "b")]),
        b"not-gzip".to_vec(),
    ] {
        assert!(archive::read(Box::new(Cursor::new(input)), &mut BTreeSet::new()).is_err())
    }
}
