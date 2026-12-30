//! Optional Linux desktop Secret Service. Never pass an access token in argv.
use std::{
    io::Write,
    path::Path,
    process::{Command, Stdio},
};

const HELPER: &str = "/usr/bin/secret-tool";
const UNAVAILABLE: &str = "Хранилище Secret Service недоступно. Установите libsecret-tools, разблокируйте связку ключей или выберите «Только в этой вкладке».";

pub fn label() -> &'static str {
    if Path::new(HELPER).is_file() {
        "Secret Service"
    } else {
        ""
    }
}
fn command(server: &str, action: &str) -> Command {
    let mut cmd = Command::new(HELPER);
    cmd.arg(action);
    if action == "store" {
        cmd.arg(format!("--label=Scope · {server}"));
    }
    cmd.args(["application", "scope-map", "server", server])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    cmd
}
pub fn save(server: &str, token: &str) -> Result<(), String> {
    let mut child = command(server, "store")
        .stdin(Stdio::piped())
        .spawn()
        .map_err(|_| UNAVAILABLE)?;
    let sent = child
        .stdin
        .take()
        .is_some_and(|mut pipe| pipe.write_all(token.as_bytes()).is_ok());
    if !child.wait().is_ok_and(|s| s.success()) || !sent {
        return Err(UNAVAILABLE.into());
    }
    Ok(())
}
pub fn read(server: &str) -> Result<String, String> {
    let result = command(server, "lookup")
        .stdout(Stdio::piped())
        .output()
        .map_err(|_| UNAVAILABLE)?;
    let token = String::from_utf8(result.stdout).map_err(|_| UNAVAILABLE)?;
    let token = token.trim_end_matches(['\r', '\n']);
    if !result.status.success()
        || token.is_empty()
        || token.len() > 2560
        || !token.bytes().all(|b| b.is_ascii_graphic())
    {
        return Err(
            "Не найден токен для этого сервера. Проверьте связку ключей или введите токен заново."
                .into(),
        );
    }
    Ok(token.to_owned())
}
pub fn forget(server: &str) -> Result<(), String> {
    if !command(server, "clear").status().is_ok_and(|s| s.success()) {
        return Err(UNAVAILABLE.into());
    }
    Ok(())
}
