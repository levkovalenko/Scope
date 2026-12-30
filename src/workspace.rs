//! An open tab owns a frozen graph. History holds only reopen instructions.
//! Neither credentials, source text nor permission for temporary files persist here.
use crate::{Graph, graph, project, remote};
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, fs, path::PathBuf, sync::Arc};

const MAX_TABS: usize = 6;
const MAX_RECENT: usize = 20;

#[derive(Clone, Default)]
pub struct Session {
    pub remote: Option<remote::Remote>,
    pub root: Option<PathBuf>,
    pub base: String,
    pub head: String,
    pub committed: bool,
    pub review: String,
    pub saved: bool,
    pub graph: Option<Arc<Graph>>,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Recent {
    key: String,
    title: String,
    branch: String,
    root: Option<PathBuf>,
    link: String,
    server: String,
    base: String,
    head: String,
    committed: bool,
    review: String,
    saved: bool,
}

impl Session {
    fn recent(&self) -> Recent {
        let m = &self.graph.as_ref().unwrap().meta;
        let src = self.remote.as_ref();
        Recent {
            key: m.key.clone(),
            title: m.title.clone(),
            branch: m.branch.clone(),
            root: self
                .root
                .as_ref()
                .map(|p| std::path::absolute(p).unwrap_or_else(|_| p.clone())),
            link: src.map(|s| s.link()).unwrap_or_default(),
            server: src.map(|s| s.server.clone()).unwrap_or_default(),
            base: src.map_or_else(|| self.base.clone(), |s| s.base.clone()),
            head: src.map_or_else(|| self.head.clone(), |s| s.revision.clone()),
            committed: m.committed,
            review: self.review.clone(),
            saved: self.saved,
        }
    }
    pub fn compare(
        &mut self,
        base: &str,
        head: &str,
        committed: bool,
        review: &str,
    ) -> Result<(), String> {
        if let Some(s) = &self.remote {
            if s.review.is_some() {
                return Err("Пара версий PR/MR задаётся сервером.".into());
            }
            self.remote = Some(remote::Remote::new(remote::Options {
                link: s.link(),
                server: s.server.clone(),
                token: s.token.clone(),
                native: s.native,
                revision: head.into(),
                base: base.into(),
            })?);
        } else {
            self.base = base.into();
            self.head = head.into();
            self.committed = committed;
            self.review = review.split(['?', '#']).next().unwrap_or_default().into();
        }
        Ok(())
    }
    pub fn analyze(&mut self) -> Result<(), String> {
        self.graph = Some(Arc::new(if let Some(src) = &self.remote {
            let g = graph::analyze(src)?;
            remote::cancelled()?;
            g
        } else {
            graph::analyze(&project::Local {
                root: self.root.as_deref().ok_or("Сначала откройте проект")?,
                base: &self.base,
                head: &self.head,
                committed: self.committed,
                review: &self.review,
            })?
        }));
        Ok(())
    }
}

pub struct Workspace {
    pub active: Session,
    parked: HashMap<String, Session>,
    history: Vec<Recent>,
    file: Option<PathBuf>,
    pub stored: bool,
}

impl Workspace {
    pub fn new(active: Session, file: Option<PathBuf>) -> Self {
        let history: Vec<Recent> = file
            .as_ref()
            .and_then(|p| fs::read(p).ok())
            .and_then(|s| serde_json::from_slice(&s).ok())
            .unwrap_or_default();
        Self {
            active,
            parked: HashMap::new(),
            history,
            file,
            stored: true,
        }
    }
    fn persist(&mut self) {
        self.stored = self.file.as_ref().is_some_and(|p| {
            let tmp = p.with_extension("tmp");
            p.parent()
                .is_some_and(|dir| fs::create_dir_all(dir).is_ok())
                && serde_json::to_vec(&self.history).is_ok_and(|bytes| {
                    fs::write(&tmp, bytes).is_ok() && fs::rename(&tmp, p).is_ok()
                })
        });
    }
    pub fn list(&self) -> serde_json::Value {
        let active = self.active.graph.as_ref().map(|g| g.meta.key.as_str());
        serde_json::json!({"stored":self.stored,"recent":self.history.iter().map(|item|{
            let mut row=serde_json::to_value(item).unwrap();
            row["open"]=(Some(item.key.as_str())==active || self.parked.contains_key(&item.key)).into();
            row
        }).collect::<Vec<_>>()})
    }
    pub fn forget(&mut self, key: &str) {
        self.history.retain(|i| i.key != key);
        self.persist();
    }
    pub fn close(&mut self, key: &str) {
        self.parked.remove(key);
        if self
            .active
            .graph
            .as_ref()
            .is_some_and(|g| g.meta.key == key)
        {
            self.active = Session::default()
        }
    }
    pub fn reopen(&self, key: &str) -> Result<Session, String> {
        if self
            .active
            .graph
            .as_ref()
            .is_some_and(|g| g.meta.key == key)
        {
            return Ok(self.active.clone());
        }
        if let Some(open) = self.parked.get(key) {
            return Ok(open.clone());
        }
        let item = self
            .history
            .iter()
            .find(|r| r.key == key)
            .ok_or("Сравнение отсутствует в истории")?;
        let remote = if item.link.is_empty() {
            None
        } else {
            Some(remote::Remote::new(remote::Options {
                link: item.link.clone(),
                server: item.server.clone(),
                revision: item.head.clone(),
                base: item.base.clone(),
                ..Default::default()
            })?)
        };
        Ok(Session {
            remote,
            root: item.root.clone(),
            base: item.base.clone(),
            head: item.head.clone(),
            committed: item.committed,
            review: item.review.clone(),
            saved: item.saved,
            graph: None,
        })
    }
    #[cfg(test)]
    pub fn activate(&mut self, session: Session) -> Result<Vec<u8>, String> {
        self.activate_with(session, |_| Ok(()))
    }
    pub fn activate_with(
        &mut self,
        session: Session,
        before_switch: impl FnOnce(&Session) -> Result<(), String>,
    ) -> Result<Vec<u8>, String> {
        let graph = session.graph.as_ref().ok_or("Снимок отсутствует")?;
        let info = session.recent();
        let same = self
            .active
            .graph
            .as_ref()
            .is_some_and(|g| g.meta.key == info.key);
        if !same
            && !self.parked.contains_key(&info.key)
            && self.parked.len() + usize::from(self.active.graph.is_some()) >= MAX_TABS
        {
            return Err(format!(
                "Открыто {MAX_TABS} вкладок. Закройте одну из них, чтобы освободить память."
            ));
        }
        let bytes = serde_json::to_vec(graph.as_ref()).map_err(|e| e.to_string())?;
        before_switch(&session)?;
        self.parked.remove(&info.key);
        let old = std::mem::replace(&mut self.active, session);
        if !same && let Some(g) = &old.graph {
            self.parked.insert(g.meta.key.clone(), old);
        }
        self.history.retain(|item| item.key != info.key);
        self.history.insert(0, info);
        if self.history.len() > MAX_RECENT
            && let Some(i) = self
                .history
                .iter()
                .rposition(|r| !self.parked.contains_key(&r.key))
        {
            self.history.remove(i);
        }
        self.persist();
        Ok(bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn offline_tabs_reopen_without_secrets_or_changed_files() {
        let dir = std::env::temp_dir().join(format!("scope-tabs-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("workspaces.json");
        let repo = dir.join("repo");
        fs::create_dir_all(&repo).unwrap();
        fs::write(repo.join("hello.py"), "print(123)").unwrap();
        let mut desk = Workspace::new(Session::default(), Some(path.clone()));
        let mut local = Session {
            root: Some(repo.clone()),
            ..Default::default()
        };
        local.compare("HEAD", "", false, "").unwrap();
        local.analyze().unwrap();
        let mut other = Session {
            root: Some(repo.clone()),
            ..Default::default()
        };
        other.analyze().unwrap();
        let local_key = local.recent().key;
        let frozen = desk.activate(local).unwrap();
        let mut remote = remote::Remote::new(remote::Options {
            link: "https://gitlab.example/team/repo/-/merge_requests/41".into(),
            server: "https://gitlab.example".into(),
            ..Default::default()
        })
        .unwrap();
        remote.token = "unit-only-secret".into();
        other.remote = Some(remote);
        other.root = None;
        Arc::get_mut(other.graph.as_mut().unwrap())
            .unwrap()
            .meta
            .key = "mr".to_owned();
        assert!(
            desk.activate_with(other.clone(), |_| Err("vault".into()))
                .is_err()
        );
        assert_eq!(desk.active.recent().key, local_key);
        let mr = desk.activate(other).unwrap();
        fs::remove_dir_all(&repo).unwrap();
        assert_eq!(
            desk.activate(desk.reopen(&local_key).unwrap()).unwrap(),
            frozen
        );
        assert_eq!(desk.activate(desk.reopen("mr").unwrap()).unwrap(), mr);
        assert!(desk.stored);
        for s in [fs::read_to_string(&path).unwrap(), desk.list().to_string()] {
            assert!(!s.contains("unit-only-secret") && !s.contains("print(123)"));
        }
        desk.close(&local_key);
        let mut next = Workspace::new(Session::default(), Some(path));
        let item = next.reopen("mr").unwrap();
        let src = item.remote.unwrap();
        assert_eq!(src.review, Some(41));
        assert!(src.token.is_empty() && item.graph.is_none());
        next.forget("mr");
        assert!(next.reopen("mr").is_err());
        assert!(project::branches(&dir).is_err());
        fs::remove_dir_all(dir).unwrap();
    }
}
