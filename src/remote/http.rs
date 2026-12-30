use super::{Provider, Remote, Transport, cancelled};
use std::io::Read;
use std::time::Duration;
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};
use url::Url;

pub(super) struct Client<'a> {
    agent: ureq::Agent,
    source: &'a Remote,
}

// A dedicated HTTPS proxy takes precedence over ALL_PROXY. Preserve bypasses
// for intranet GitLab servers and never put proxy credentials in API requests.
fn https_proxy() -> Option<ureq::Proxy> {
    let get = |name: &str| {
        std::env::var(name)
            .or_else(|_| std::env::var(name.to_ascii_lowercase()))
            .ok()
    };
    let Some(proxy) = get("HTTPS_PROXY").and_then(|v| ureq::Proxy::new(&v).ok()) else {
        return ureq::Proxy::try_from_env();
    };
    let mut builder = ureq::Proxy::builder(proxy.protocol())
        .host(proxy.host())
        .port(proxy.port());
    if let Some(user) = proxy.username() {
        builder = builder.username(user);
    }
    if let Some(password) = proxy.password() {
        builder = builder.password(password);
    }
    if let Some(excluded) = get("NO_PROXY") {
        for host in excluded.split(',') {
            builder = builder.no_proxy(host.trim());
        }
    }
    builder.build().ok().or(Some(proxy))
}

impl<'a> Client<'a> {
    pub fn new(source: &'a Remote) -> Self {
        let config = ureq::Agent::config_builder()
            .https_only(true)
            .proxy(https_proxy())
            .max_redirects(0)
            .http_status_as_error(false)
            .timeout_connect(Some(Duration::from_secs(12)))
            .timeout_global(Some(Duration::from_secs(120)))
            .user_agent(concat!("Scope/", env!("CARGO_PKG_VERSION")))
            .tls_config(
                TlsConfig::builder()
                    .provider(TlsProvider::NativeTls)
                    .root_certs(RootCerts::PlatformVerifier)
                    .build(),
            )
            .build();
        Self {
            agent: config.into(),
            source,
        }
    }
}

// GitHub's temporary archive location contains its own authorization.
// Never copy the API token across an origin boundary.
fn redirect(src: &Remote, from: &str, location: &str) -> Option<String> {
    let next = Url::parse(from).ok()?.join(location).ok()?;
    if next.scheme() != "https" || next.password().is_some() || !next.username().is_empty() {
        return None;
    }
    let host = next.origin().ascii_serialization();
    let allowed = match src.provider {
        Provider::GitHub => host == "https://codeload.github.com",
        Provider::GitLab => host == Url::parse(&src.server).ok()?.origin().ascii_serialization(),
    };
    allowed.then(|| next.into())
}

impl Transport for Client<'_> {
    fn get(&self, url: &str, archive: bool) -> Result<Box<dyn Read>, String> {
        cancelled()?;
        let mut path = url.to_owned();
        for step in 0..=2 {
            let mut req = self
                .agent
                .get(&path)
                .header("Accept", if archive { "*/*" } else { "application/json" });
            if step == 0 && !self.source.token.is_empty() {
                req = match self.source.provider {
                    Provider::GitHub => {
                        req.header("Authorization", format!("Bearer {}", self.source.token))
                    }
                    Provider::GitLab => req.header("PRIVATE-TOKEN", &self.source.token),
                };
            }
            let response = req.call().map_err(|error| {
                use ureq::Error;
                match error {
                    Error::Timeout(_) => "Сервер не ответил вовремя. Повторите запрос.",
                    Error::NativeTls(_) | Error::Tls(_) => {
                        "Ошибка TLS. Проверьте сертификат сервера и доверенные корни ОС."
                    }
                    Error::ConnectProxyFailed(_) | Error::InvalidProxyUrl => {
                        "Не удалось подключиться через прокси."
                    }
                    Error::HostNotFound => "Сервер не найден. Проверьте домен и VPN.",
                    Error::Io(_) => "Ошибка соединения. Проверьте сеть и доступность API.",
                    Error::ConnectionFailed => "Не удалось установить соединение с сервером.",
                    _ => "Не удалось получить ответ API по HTTPS.",
                }
            })?;
            match response.status().as_u16() {
                200 => return Ok(Box::new(response.into_body().into_reader())),
                301 | 302 | 303 | 307 | 308 if archive => {
                    path = response.headers().get("location")
                        .and_then(|v| v.to_str().ok())
                        .and_then(|loc| redirect(self.source, &path, loc))
                        .ok_or("Недопустимый адрес перенаправления архива.")?;
                }
                401 => return Err("HTTP 401 · Укажите действующий токен чтения.".into()),
                403 | 429 => return Err("Сервер отклонил запрос. Проверьте права чтения и лимит запросов API.".into()),
                404 => return Err("HTTP 404 · Проверьте путь проекта, версию, номер ревью и доступ к репозиторию.".into()),
                code => return Err(format!("Сервер вернул HTTP {code}. Проверьте адрес API и доступ к проекту.")),
            }
        }
        Err("Слишком много перенаправлений архива.".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_trusted_archive_locations() {
        let src = Remote::new(super::super::Options {
            link: "https://github.com/org/project".into(),
            ..Default::default()
        })
        .unwrap();
        assert!(
            redirect(
                &src,
                &src.api(),
                "https://codeload.github.com/org/project/a"
            )
            .is_some()
        );
        for v in [
            "https://codeload.github.com.evil.test/",
            "http://codeload.github.com/",
            "https://codeload.github.com:777/",
            "https://token@codeload.github.com/",
        ] {
            assert!(redirect(&src, &src.api(), v).is_none());
        }
    }
}
