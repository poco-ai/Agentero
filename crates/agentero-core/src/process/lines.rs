//! Byte-first line framing for subprocess streams and log files.
//!
//! External tools (pdfTeX under 8-bit font encodings like `T1`, legacy BibTeX,
//! locale-encoded CLIs) emit arbitrary bytes on `stdout`/`stderr`.
//! `tokio::io::AsyncBufReadExt::lines()` couples `\n` framing with strict UTF-8
//! validation and fails with `InvalidData` on any non-UTF-8 byte — which causes
//! pipe readers to stop early, drop the read end, and kill the child with
//! `SIGPIPE`.
//!
//! Framing strictly on raw `b'\n'` / `b'\r'` bytes and decoding each complete
//! line with `String::from_utf8_lossy` keeps the pipe open until genuine EOF
//! and never splits a multi-byte UTF-8 sequence across incremental chunk reads.

use tokio::io::{AsyncBufReadExt, AsyncRead, BufReader};

fn decode_line(bytes: &[u8]) -> String {
    let trimmed = bytes.strip_suffix(b"\r").unwrap_or(bytes);
    String::from_utf8_lossy(trimmed).into_owned()
}

/// Incremental byte-level line framer for chunked readers (e.g. file tailing).
///
/// Bytes remain raw until `b'\n'` arrives, so a multi-byte UTF-8 character
/// split across two `read()` calls is decoded intact instead of becoming U+FFFD.
#[derive(Default)]
pub struct ByteLineDecoder {
    carry: Vec<u8>,
}

impl ByteLineDecoder {
    pub fn new() -> Self {
        Self::default()
    }

    /// Feed a raw byte chunk and return all newly completed lines.
    pub fn push(&mut self, bytes: &[u8]) -> Vec<String> {
        if !bytes.is_empty() {
            self.carry.extend_from_slice(bytes);
        }
        let mut lines = Vec::new();
        let mut start = 0;
        while let Some(offset) = self.carry[start..].iter().position(|&b| b == b'\n') {
            let end = start + offset;
            lines.push(decode_line(&self.carry[start..end]));
            start = end + 1;
        }
        if start > 0 {
            self.carry.drain(..start);
        }
        lines
    }

    /// Flush any remaining trailing bytes at EOF as one final line.
    pub fn finish(&mut self) -> Option<String> {
        if self.carry.is_empty() {
            return None;
        }
        let line = decode_line(&self.carry);
        self.carry.clear();
        Some(line)
    }
}

/// Async byte-first line reader over a subprocess pipe.
///
/// Unlike `tokio::io::Lines`, `next_line` only fails on real I/O errors —
/// never on invalid UTF-8 bytes.
pub struct LossyLines<R> {
    reader: BufReader<R>,
    buf: Vec<u8>,
}

impl<R: AsyncRead + Unpin> LossyLines<R> {
    pub fn new(reader: R) -> Self {
        Self {
            reader: BufReader::new(reader),
            buf: Vec::new(),
        }
    }

    pub async fn next_line(&mut self) -> std::io::Result<Option<String>> {
        self.buf.clear();
        let read = self.reader.read_until(b'\n', &mut self.buf).await?;
        if read == 0 {
            return Ok(None);
        }
        if self.buf.last() == Some(&b'\n') {
            self.buf.pop();
        }
        Ok(Some(decode_line(&self.buf)))
    }
}
