//! Persistent, non-secret settings for one Scope HTTP instance.
use ipnet::IpNet;
use serde::Deserialize;
use std::{
    fs,
    io::Write,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    path::{Path, PathBuf},
};
use url::Url;

const EXAMPLE: &str = include_str!("../config.example.toml");
#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct File {
    server: Listener,
    workspace: Workspace,
    analysis: Analysis,
}
#[derive(Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Listener {
    #[serde(alias = "host", alias = "bind")]
    listen: String,
    port: u16,
    allowed_clients: Vec<String>,
    public_url: String,
}
impl Default for Listener {
    fn default() -> Self {
        Self {
            listen: "127.0.0.1".into(),
            port: 7317,
            allowed_clients: vec!["127.0.0.1".into(), "::1".into()],
            public_url: String::new(),
        }
    }
}
#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Workspace {
    start_folder: String,
}
#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Analysis {
    types: Mode,
}
#[derive(Default, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Mode {
    #[default]
    Auto,
    On,
    Off,
}

pub struct Config {
    pub bind: SocketAddr,
    pub clients: Vec<IpNet>,
    public: Option<Url>,
    pub root: Option<PathBuf>,
    pub types: Option<bool>,
}
fn default_file() -> Result<PathBuf, String> {
    #[cfg(windows)]
    let dir = std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .map(|p| p.join("ScopeMap"));
    #[cfg(not(windows))]
    let dir = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .or_else(|| std::env::var_os("HOME").map(|p| PathBuf::from(p).join(".config")))
        .map(|p| p.join("scope-map"));
    dir.filter(|p| p.is_absolute())
        .map(|p| p.join("config.toml"))
        .ok_or_else(|| "Укажите путь через --config".into())
}
fn create(path: &Path) -> Result<(), String> {
    let mut options = fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    fs::create_dir_all(path.parent().ok_or("Укажите файл конфигурации")?)
        .and_then(|_| options.create_new(true).write(true).open(path))
        .and_then(|mut file| file.write_all(EXAMPLE.as_bytes()))
        .map_err(|e| format!("{} · {e}", path.display()))
}
impl Config {
    pub fn load(
        file: Option<&Path>,
        init: bool,
        port: Option<u16>,
    ) -> Result<(Self, PathBuf), String> {
        let path = match file {
            Some(p) => std::path::absolute(p).map_err(|e| e.to_string())?,
            None => default_file()?,
        };
        if init || (file.is_none() && !path.exists()) {
            create(&path)?;
        }
        let text = fs::read_to_string(&path).map_err(|e| format!("{} · {e}", path.display()))?;
        let cfg = Self::parse(&text, port).map_err(|e| format!("{} · {e}", path.display()))?;
        Ok((cfg, path))
    }
    fn parse(text: &str, port: Option<u16>) -> Result<Self, String> {
        let File {
            server,
            workspace,
            analysis,
        } = toml::from_str(text)
            .map_err(|e: toml::de::Error| format!("Проверьте TOML · {}", e.message()))?;
        let ip = match server.listen.as_str() {
            "localhost" => IpAddr::V4(Ipv4Addr::LOCALHOST),
            s => s
                .parse()
                .map_err(|_| "server.listen должен быть IP-адресом или localhost")?,
        };
        if ip.is_multicast() || server.port == 0 {
            return Err("Проверьте server.listen и server.port (1–65535)".into());
        }
        let clients = server
            .allowed_clients
            .iter()
            .map(|s| {
                s.parse::<IpNet>()
                    .or_else(|_| s.parse::<IpAddr>().map(IpNet::from))
                    .map_err(|_| format!("Некорректный IP или CIDR в server.allowed_clients · {s}"))
            })
            .collect::<Result<Vec<_>, _>>()?;
        if clients.is_empty() {
            return Err("Укажите адреса в server.allowed_clients".into());
        }
        let public = if server.public_url.is_empty() {
            None
        } else {
            let error = "server.public_url должен быть адресом HTTP(S) без логина, пароля, пути и параметров";
            let u = Url::parse(&server.public_url).map_err(|_| error)?;
            if !matches!(u.scheme(), "http" | "https")
                || u.host_str().is_none()
                || !u.username().is_empty()
                || u.password().is_some()
                || u.path() != "/"
                || u.query().is_some()
                || u.fragment().is_some()
            {
                return Err(error.into());
            }
            Some(u)
        };
        let root =
            (!workspace.start_folder.is_empty()).then(|| PathBuf::from(workspace.start_folder));
        if let Some(p) = &root
            && (!p.is_absolute() || !p.is_dir())
        {
            return Err(
                "workspace.start_folder должен указывать на доступную папку по абсолютному пути"
                    .into(),
            );
        }
        Ok(Self {
            bind: SocketAddr::new(ip, port.unwrap_or(server.port)),
            clients,
            public,
            root,
            types: match analysis.types {
                Mode::Auto => None,
                Mode::On => Some(true),
                Mode::Off => Some(false),
            },
        })
    }
    pub fn probe(&self) -> SocketAddr {
        match self.bind.ip() {
            ip if !ip.is_unspecified() => self.bind,
            IpAddr::V4(_) => SocketAddr::new(Ipv4Addr::LOCALHOST.into(), self.bind.port()),
            IpAddr::V6(_) => SocketAddr::new(Ipv6Addr::LOCALHOST.into(), self.bind.port()),
        }
    }
    pub fn origin(&self) -> String {
        if let Some(url) = &self.public {
            return url.origin().ascii_serialization();
        }
        let addr = self.probe();
        let host = if addr.ip() == Ipv4Addr::LOCALHOST {
            "localhost".into()
        } else if addr.is_ipv6() {
            format!("[{}]", addr.ip())
        } else {
            addr.ip().to_string()
        };
        if addr.port() == 80 {
            format!("http://{host}")
        } else {
            format!("http://{host}:{}", addr.port())
        }
    }
    pub fn valid_host(&self, host: &str, origin: Option<&str>) -> bool {
        let public = self.origin();
        if public.split_once("://").unwrap().1 == host {
            return origin.is_none_or(|o| o == public);
        }
        if self.public.is_some() {
            return false;
        }
        let addr = host.parse::<SocketAddr>().ok().or_else(|| {
            host.parse::<IpAddr>()
                .ok()
                .map(|ip| SocketAddr::new(ip, 80))
        });
        addr.is_some_and(|a| {
            a.port() == self.bind.port()
                && (self.bind.ip().is_unspecified() || a.ip() == self.bind.ip())
        }) && origin.is_none_or(|o| o == format!("http://{host}"))
    }
    pub fn allows(&self, ip: IpAddr) -> bool {
        self.clients
            .iter()
            .any(|net| net.contains(&ip.to_canonical()))
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn loopback_and_network_settings() {
        let c = Config::parse(EXAMPLE, None).unwrap();
        assert_eq!(c.origin(), "http://localhost:7317");
        assert!(c.valid_host("127.0.0.1:7317", None));
        assert!(!c.valid_host("localhost:7317", Some("http://elsewhere")));
        assert!(!c.allows("192.168.0.43".parse().unwrap()));
        let custom=Config::parse("[server]\nlisten='0.0.0.0'\nallowed_clients=['192.168.3.0/24']\n[analysis]\ntypes='off'",Some(8900)).unwrap();
        assert!(custom.valid_host("192.168.3.11:8900", Some("http://192.168.3.11:8900")));
        assert!(custom.allows("192.168.3.42".parse().unwrap()));
        assert!(!custom.allows("192.168.4.42".parse().unwrap()));
        assert!(!custom.valid_host("other.org:8900", None));
        assert_eq!(custom.types, Some(false));
        let proxied = Config::parse(
            "[server]\nlisten='::1'\npublic_url='https://scope.example.org'",
            None,
        )
        .unwrap();
        assert!(proxied.valid_host("scope.example.org", Some("https://scope.example.org")));
        assert!(!proxied.valid_host("scope.example.org", Some("http://scope.example.org")));
        assert_eq!(proxied.probe().to_string(), "[::1]:7317");
        for bad in [
            "port=99999",
            "allowed_clients=['::/130']",
            "listen='bad'",
            "portt=8000",
            "public_url='https://u:pass@example.org'",
            "allowed_clients=[]",
        ] {
            assert!(Config::parse(&format!("[server]\n{bad}"), None).is_err());
        }
    }
}
