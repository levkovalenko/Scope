use super::cancelled;
use crate::{
    parse::language,
    project::{self, Sources},
};
use std::{
    collections::BTreeSet,
    io::{self, Read},
};
const MIB: u64 = 1024 * 1024;
const CORRUPT: &str = "Не удалось прочитать tar.gz. Проверьте версию, доступ и размер архива.";

struct Limit<R> {
    inner: R,
    remaining: u64,
}
impl<R: Read> Read for Limit<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        cancelled().map_err(io::Error::other)?;
        let len = buf.len().min(self.remaining as usize + 1);
        let n = self.inner.read(&mut buf[..len])?;
        self.remaining = self
            .remaining
            .checked_sub(n as u64)
            .ok_or_else(|| io::Error::other("limit"))?;
        Ok(n)
    }
}

/// Read regular files directly from the archive, never extract it. Each
/// provider wraps the project in exactly one generated directory.
pub(super) fn read(body: Box<dyn Read>, skipped: &mut BTreeSet<String>) -> Result<Sources, String> {
    let compressed = Limit {
        inner: body,
        remaining: 192 * MIB,
    };
    let gzip = flate2::read::GzDecoder::new(compressed);
    let mut tar = tar::Archive::new(Limit {
        inner: gzip,
        remaining: 768 * MIB,
    });
    let mut tree = Sources::new();
    let mut bytes = 0;
    let mut prefix = None;
    for (count, row) in tar.entries().map_err(|_| CORRUPT)?.enumerate() {
        cancelled()?;
        if count > 250_000 {
            return Err("В архиве более 250 000 записей.".into());
        }
        let mut entry = row.map_err(|_| CORRUPT)?;
        if !entry.header().entry_type().is_file() {
            continue;
        }
        let full = String::from_utf8(entry.path_bytes().into_owned())
            .map_err(|_| "Путь в архиве не в UTF-8.")?;
        let (root, path) = full.split_once('/').ok_or(CORRUPT)?;
        if full.len() > 4096
            || full.contains(['\\', ':'])
            || full.chars().any(char::is_control)
            || full.split('/').any(|s| matches!(s, "" | "." | ".."))
            || full.split('/').count() > 128
            || prefix.get_or_insert_with(|| root.to_owned()) != root
        {
            return Err("Недопустимый путь в архиве проекта.".into());
        }
        if (project::excluded(path) && path != "build/compile_commands.json")
            || (!project::manifest(path) && language(path).is_none())
        {
            continue;
        }
        if entry.size() > project::MAX {
            skipped.insert(path.to_owned());
            continue;
        }
        bytes += entry.size();
        if bytes > 128 * MIB || tree.len() >= 30_000 {
            return Err("Лимит одного снимка — 30 000 файлов и 128 МиБ исходников.".into());
        }
        let mut content = Vec::new();
        entry.read_to_end(&mut content).map_err(|_| CORRUPT)?;
        let Ok(text) = String::from_utf8(content) else {
            skipped.insert(path.to_owned());
            continue;
        };
        if tree.insert(path.to_owned(), text).is_some() {
            return Err("Повторяющийся путь в архиве.".into());
        }
    }
    // Drain past the tar end marker to verify the gzip checksum and reject truncation.
    io::copy(&mut tar.into_inner(), &mut io::sink()).map_err(|_| CORRUPT)?;
    if prefix.is_none() {
        return Err("В архиве нет обычных файлов.".into());
    }
    Ok(tree)
}
