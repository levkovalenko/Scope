//! Windows user vault. Keys cover an exact validated provider URL, including
//! port and installation path. Encode the path since target names ignore case.
use windows_sys::Win32::{
    Foundation::{ERROR_NOT_FOUND, GetLastError},
    Security::Credentials::*,
};

pub fn label() -> &'static str {
    "Windows"
}

fn key(server: &str) -> Vec<u16> {
    let (origin, path) = server[8..].split_once('/').unwrap_or((&server[8..], ""));
    let suffix: String = path.bytes().map(|b| format!("{b:02x}")).collect();
    format!("ScopeMap:https://{origin}/{suffix}\0")
        .encode_utf16()
        .collect()
}
const ERROR: &str = "Не удалось обратиться к Диспетчеру учётных данных Windows.";
pub fn save(server: &str, token: &str) -> Result<(), String> {
    let mut name = key(server);
    let mut bytes = token.as_bytes().to_vec();
    if bytes.is_empty() || bytes.len() > 2560 {
        return Err("Укажите токен длиной до 2560 байт.".into());
    }
    let entry = CREDENTIALW {
        Type: CRED_TYPE_GENERIC,
        TargetName: name.as_mut_ptr(),
        CredentialBlobSize: bytes.len() as u32,
        CredentialBlob: bytes.as_mut_ptr(),
        Persist: CRED_PERSIST_LOCAL_MACHINE,
        ..Default::default()
    };
    // SAFETY: name is NUL terminated. Both buffers outlive this synchronous call.
    if unsafe { CredWriteW(&entry, 0) } == 0 {
        return Err(ERROR.into());
    }
    Ok(())
}
pub fn read(server: &str) -> Result<String, String> {
    let mut ptr = std::ptr::null_mut();
    let name = key(server);
    // SAFETY: the OS owns the returned buffer until CredFree. Copy before release.
    unsafe {
        if CredReadW(name.as_ptr(), CRED_TYPE_GENERIC, 0, &mut ptr) == 0 {
            return Err(if GetLastError() == ERROR_NOT_FOUND {
                "Токен для этого сервера не сохранён. Укажите его в настройках доступа."
            } else {
                ERROR
            }
            .into());
        }
        let entry = &*ptr;
        let size = entry.CredentialBlobSize as usize;
        let result = if entry.CredentialBlob.is_null() || !(1..=2560).contains(&size) {
            Err(ERROR.to_owned())
        } else {
            String::from_utf8(std::slice::from_raw_parts(entry.CredentialBlob, size).to_vec())
                .map_err(|_| ERROR.to_owned())
        };
        CredFree(ptr.cast());
        result
    }
}
pub fn forget(server: &str) -> Result<(), String> {
    let name = key(server);
    // SAFETY: only the Scope target for a validated server can be deleted.
    unsafe {
        if CredDeleteW(name.as_ptr(), CRED_TYPE_GENERIC, 0) == 0
            && GetLastError() != ERROR_NOT_FOUND
        {
            return Err(ERROR.into());
        }
    }
    Ok(())
}
#[test]
fn vault_roundtrip() {
    let url = format!("https://test-{}.invalid:8443/Team", std::process::id());
    save(&url, "test-value").unwrap();
    let data = read(&url);
    let different = read(&url.to_lowercase());
    forget(&url).unwrap();
    assert_eq!(data.unwrap(), "test-value");
    assert!(different.is_err() && read(&url).is_err());
}
