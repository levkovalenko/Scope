use serde::Deserialize;
use url::Url;

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Options {
    pub link: String,
    pub server: String,
    pub revision: String,
    pub base: String,
    pub token: String,
    pub native: bool,
}

#[derive(PartialEq, Eq, Clone, Copy, Debug)]
pub enum Provider {
    GitHub,
    GitLab,
}

#[derive(Clone)]
pub struct Remote {
    pub provider: Provider,
    pub server: String,
    pub project: String,
    pub review: Option<u64>,
    pub revision: String,
    pub base: String,
    pub native: bool,
    // This type deliberately implements neither Serialize nor Debug.
    pub token: String,
}

fn address(raw: &str) -> Result<Url, String> {
    let bad = "Нужна HTTPS-ссылка без логина, пароля и специальных сегментов пути.";
    if raw.len() > 2048
        || !raw.starts_with("https://")
        || raw.contains(['\\', '@', '%'])
        || raw.chars().any(|c| c.is_control() || c.is_whitespace())
        || raw[8..].split('/').any(|p| matches!(p, "." | ".."))
    {
        return Err(bad.into());
    }
    let url = Url::parse(raw).map_err(|_| bad)?;
    if url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(bad.into());
    }
    Ok(url)
}
fn segment(v: &str) -> bool {
    !matches!(v, "" | "." | "..")
        && v.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}
pub(super) fn encode(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes())
        .collect::<String>()
        .replace('+', "%20")
}

impl Remote {
    pub fn new(opts: Options) -> Result<Self, String> {
        let input = opts.link.trim().split(['?', '#']).next().unwrap();
        let url = address(input)?;
        let origin = url.origin().ascii_serialization();
        let (provider, server, path) = match origin.as_str() {
            "https://github.com" | "https://gitlab.com" => {
                if !opts.server.is_empty() && opts.server.trim_end_matches('/') != origin {
                    return Err("Адрес сервера не соответствует ссылке.".into());
                }
                (
                    if origin == "https://github.com" {
                        Provider::GitHub
                    } else {
                        Provider::GitLab
                    },
                    origin,
                    url.path().to_string(),
                )
            }
            _ => {
                if opts.server.is_empty() {
                    return Err("Укажите доверенный HTTPS-адрес корпоративного GitLab в настройках доступа.".into());
                }
                let server = address(opts.server.trim())?;
                let prefix = server.path().trim_end_matches('/');
                let path = url
                    .path()
                    .strip_prefix(prefix)
                    .filter(|s| s.starts_with('/'));
                if server.origin() != url.origin()
                    || path.is_none()
                    || (!prefix.is_empty() && !prefix[1..].split('/').all(segment))
                {
                    return Err(
                        "Ссылка не соответствует доверенному серверу GitLab и его пути.".into(),
                    );
                }
                (
                    Provider::GitLab,
                    format!("{origin}{prefix}"),
                    path.unwrap().to_string(),
                )
            }
        };
        let path = path
            .trim_end_matches('/')
            .strip_prefix('/')
            .unwrap_or_default();
        let marker = match provider {
            Provider::GitHub => "/pull/",
            Provider::GitLab => "/-/merge_requests/",
        };
        let (project, review) = if let Some((p, rest)) = path.split_once(marker) {
            let (number, suffix) = rest.split_once('/').unwrap_or((rest, ""));
            if !(matches!(
                suffix,
                "" | "files" | "diffs" | "commits" | "checks" | "pipelines"
            ) && number.bytes().all(|b| b.is_ascii_digit()))
            {
                return Err("Проверьте ссылку на PR или MR.".into());
            }
            let id = number
                .parse::<u64>()
                .ok()
                .filter(|&v| v > 0)
                .ok_or("Неверный номер PR или MR.")?;
            (p, Some(id))
        } else {
            (path, None)
        };
        let project = project.strip_suffix(".git").unwrap_or(project);
        let parts = project.split('/').count();
        if parts < 2
            || (provider == Provider::GitHub && parts != 2)
            || !project.split('/').all(|v| segment(v) && v != "-")
        {
            return Err("Вставьте ссылку на корень репозитория, GitHub PR или GitLab MR.".into());
        }
        for rev in [opts.revision.trim(), opts.base.trim()] {
            if !rev.is_empty()
                && (review.is_some()
                    || rev.len() > 255
                    || rev.split('/').any(|s| matches!(s, "" | "." | ".."))
                    || rev
                        .chars()
                        .any(|c| c.is_whitespace() || c.is_control() || "~^:?*[\\".contains(c)))
            {
                return Err("Ветку, тег или SHA можно указать только для репозитория. Проверьте имя версии.".into());
            }
        }
        if opts.token.len() > 4096 || !opts.token.bytes().all(|b| b.is_ascii_graphic()) {
            return Err("Проверьте формат токена.".into());
        }
        Ok(Self {
            provider,
            server,
            project: project.to_string(),
            review,
            revision: opts.revision.trim().into(),
            base: opts.base.trim().into(),
            token: opts.token,
            native: opts.native,
        })
    }
    pub fn link(&self) -> String {
        let mut path = format!("{}/{}", self.server, self.project);
        if let Some(id) = self.review {
            let kind = if self.provider == Provider::GitHub {
                "pull"
            } else {
                "-/merge_requests"
            };
            path.push_str(&format!("/{kind}/{id}"));
        }
        path
    }
    pub(super) fn api(&self) -> String {
        match self.provider {
            Provider::GitHub => format!("https://api.github.com/repos/{}", self.project),
            Provider::GitLab => {
                format!("{}/api/v4/projects/{}", self.server, encode(&self.project))
            }
        }
    }
}
