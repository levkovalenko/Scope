//! Resolve provider metadata once, then read immutable SHA-addressed trees.
//! Only a native session has access to credentials. Only Origin is visible to the graph/UI.
mod archive;
mod http;
mod link;
use crate::project::{self, Meta, ProjectSource, Snapshot};
pub use link::{Options, Remote};
use link::{Provider, encode};
use serde::Serialize;
use serde_json::Value;
use std::{
    collections::BTreeSet,
    hash::{DefaultHasher, Hash, Hasher},
    io::Read,
    sync::atomic::{AtomicUsize, Ordering},
};

#[derive(Serialize)]
pub struct Origin {
    pub provider: &'static str,
    pub link: String,
    pub server: String,
    pub revision: String,
    pub base: String,
    pub review: Option<u64>,
    pub native: bool,
    pub target: String,
}

static STAGE: AtomicUsize = AtomicUsize::new(0);
const STOP: usize = 9;
#[cfg(windows)]
pub fn status(cancel: bool) -> Vec<u8> {
    if cancel {
        STAGE.store(STOP, Ordering::Relaxed);
    }
    STAGE.load(Ordering::Relaxed).to_string().into_bytes()
}
pub fn cancelled() -> Result<(), String> {
    if STAGE.load(Ordering::Relaxed) == STOP {
        Err("Загрузка отменена.".into())
    } else {
        Ok(())
    }
}
fn stage(n: usize) -> Result<(), String> {
    STAGE
        .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |v| {
            (v != STOP).then_some(n)
        })
        .ok();
    cancelled()
}

trait Transport {
    fn get(&self, url: &str, archive: bool) -> Result<Box<dyn Read>, String>;
    fn json(&self, url: &str) -> Result<Value, String> {
        let mut data = Vec::new();
        const LIMIT: u64 = 16 * 1024 * 1024;
        self.get(url, false)?
            .take(LIMIT + 1)
            .read_to_end(&mut data)
            .map_err(|_| "Не удалось прочитать ответ API.")?;
        if data.len() > LIMIT as usize {
            return Err("Ответ API превышает 16 МиБ.".into());
        }
        serde_json::from_slice(&data)
            .map_err(|_| "Неверный ответ API. Проверьте адрес GitLab и доступ по токену.".into())
    }
}
struct Revision {
    branch: String,
    reference: String,
    head: String,
    base: String,
    target: String,
    head_api: String,
}
fn field(v: &Value, key: &str) -> Result<String, String> {
    v.pointer(key)
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty() && s.len() <= 512 && !s.chars().any(char::is_control))
        .map(str::to_string)
        .ok_or_else(|| {
            "API не вернул данные версии. Если MR создан недавно, повторите запрос.".into()
        })
}
fn sha(v: &Value, key: &str) -> Result<String, String> {
    let s = field(v, key)?;
    if !matches!(s.len(), 40 | 64) || !s.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("API вернул неверный SHA.".into());
    }
    Ok(s)
}
impl Remote {
    #[cfg(windows)]
    pub fn branches(&self) -> Result<Vec<String>, String> {
        STAGE.store(1, Ordering::Relaxed);
        let path = match self.provider {
            Provider::GitLab => "repository/branches",
            Provider::GitHub => "branches",
        };
        let page = http::Client::new(self).json(&format!("{}/{path}?per_page=100", self.api()))?;
        page.as_array()
            .ok_or("Список веток недоступен")?
            .iter()
            .map(|b| field(b, "/name"))
            .collect()
    }
    fn commit(&self, client: &dyn Transport, reference: &str) -> Result<String, String> {
        let name = encode(reference);
        let api = self.api();
        match self.provider {
            Provider::GitHub => sha(
                &client.json(&format!("{api}/commits?sha={name}&per_page=1"))?,
                "/0/sha",
            ),
            Provider::GitLab => sha(
                &client.json(&format!("{api}/repository/commits/{name}"))?,
                "/id",
            ),
        }
    }
    fn common(&self, client: &dyn Transport, target: &str, head: &str) -> Result<String, String> {
        let api = self.api();
        if target == head {
            return Ok(head.into());
        }
        match self.provider {
            Provider::GitHub => sha(
                &client.json(&format!("{api}/compare/{target}...{head}?per_page=1"))?,
                "/merge_base_commit/sha",
            ),
            Provider::GitLab => sha(
                &client.json(&format!(
                    "{api}/repository/merge_base?refs%5B%5D={target}&refs%5B%5D={head}"
                ))?,
                "/id",
            ),
        }
    }
    fn resolve(&self, client: &dyn Transport) -> Result<Revision, String> {
        let api = self.api();
        if let Some(id) = self.review {
            return match self.provider {
                Provider::GitHub => {
                    let pr = client.json(&format!("{api}/pulls/{id}"))?;
                    let target = sha(&pr, "/base/sha")?;
                    let head = sha(&pr, "/head/sha")?;
                    Ok(Revision {
                        branch: format!("PR #{id} · {}", field(&pr, "/head/ref")?),
                        reference: field(&pr, "/base/ref")?,
                        base: self.common(client, &target, &head)?,
                        target,
                        head,
                        head_api: api,
                    })
                }
                Provider::GitLab => {
                    let mr = client.json(&format!("{api}/merge_requests/{id}"))?;
                    let head_api = mr["source_project_id"]
                        .as_u64()
                        .map(|n| format!("{}/api/v4/projects/{n}", self.server))
                        .unwrap_or(api);
                    Ok(Revision {
                        branch: format!("MR !{id} · {}", field(&mr, "/source_branch")?),
                        reference: field(&mr, "/target_branch")?,
                        base: sha(&mr, "/diff_refs/base_sha")?,
                        target: sha(&mr, "/diff_refs/start_sha")?,
                        head: sha(&mr, "/diff_refs/head_sha")?,
                        head_api,
                    })
                }
            };
        }
        let branch = if self.revision.is_empty() {
            field(&client.json(&api)?, "/default_branch")?
        } else {
            self.revision.clone()
        };
        let head = self.commit(client, &branch)?;
        let (reference, target, base) = if self.base.is_empty() {
            (branch.clone(), head.clone(), head.clone())
        } else {
            let target = self.commit(client, &self.base)?;
            let base = self.common(client, &target, &head)?;
            (self.base.clone(), target, base)
        };
        Ok(Revision {
            reference,
            branch,
            base,
            target,
            head,
            head_api: api,
        })
    }
    fn archive_url(&self, api: &str, id: &str) -> String {
        match self.provider {
            Provider::GitHub => format!("{api}/tarball/{id}"),
            Provider::GitLab => {
                format!("{api}/repository/archive.tar.gz?sha={id}&include_lfs_blobs=false")
            }
        }
    }
    fn read(&self, client: &dyn Transport) -> Result<Snapshot, String> {
        let rev = self.resolve(client)?;
        let mut skipped = BTreeSet::new();
        stage(2)?;
        let mut files = archive::read(
            client.get(&self.archive_url(&rev.head_api, &rev.head), true)?,
            &mut skipped,
        )?;
        let mut base = if rev.base != rev.head {
            stage(3)?;
            Some(archive::read(
                client.get(&self.archive_url(&self.api(), &rev.base), true)?,
                &mut skipped,
            )?)
        } else {
            None
        };
        stage(4)?;
        let mut warnings = vec![];
        for path in skipped {
            files.remove(&path);
            if let Some(tree) = base.as_mut() {
                tree.remove(&path);
            }
            warnings.push(format!(
                "{path} · пропущен в сравнении (больше 2 МиБ или не UTF-8)"
            ));
        }
        let link = self.link();
        let mut key = DefaultHasher::new();
        (&link, &self.revision).hash(&mut key);
        if !self.base.is_empty() {
            self.base.hash(&mut key);
        }
        let origin = Origin {
            provider: if self.provider == Provider::GitHub {
                "GitHub"
            } else {
                "GitLab"
            },
            link,
            server: self.server.clone(),
            revision: self.revision.clone(),
            base: self.base.clone(),
            review: self.review,
            native: self.native,
            target: rev.target.clone(),
        };
        let meta = Meta {
            title: self.project.clone(),
            key: format!("remote-{:016x}", key.finish()),
            git: true,
            target: rev.target,
            selected: self.revision.clone(),
            head: rev.head,
            base: rev.base,
            branch: rev.branch,
            reference: rev.reference,
            committed: true,
            root: "/scope-remote".into(),
            warnings,
            remote: Some(origin),
            ..Default::default()
        };
        Ok(project::from_trees(meta, files, base))
    }
}
impl ProjectSource for Remote {
    fn snapshot(&self) -> Result<Snapshot, String> {
        STAGE.store(1, Ordering::Relaxed);
        let result = self.read(&http::Client::new(self));
        cancelled()?;
        result
    }
}
#[cfg(test)]
mod tests;
