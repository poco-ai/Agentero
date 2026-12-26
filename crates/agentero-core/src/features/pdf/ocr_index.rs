//! Disposable, local-only scan index. Page directory + UTF-8 + four little-endian
//! u16 edges per Unicode scalar. No PDF bytes, model state or raster survives.
use crate::error::AppError;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};

const MAGIC: &[u8; 4] = b"OCR1";
const MAX_PAGE: usize = 256 * 1024;
type Bounds = [u16; 4];

#[derive(Default)]
pub(crate) struct Page {
    pub text: String,
    pub boxes: Vec<Bounds>,
}

impl Page {
    pub fn push(&mut self, ch: char, edges: [f32; 4]) {
        self.text.push(ch);
        self.boxes
            .push(edges.map(|v| (v.clamp(0., 1.) * 65535.).round() as u16));
    }
}

pub(crate) fn cache_path(pdf: &Path) -> std::io::Result<PathBuf> {
    let path = pdf.canonicalize()?;
    let meta = path.metadata()?;
    let mut key = Sha256::new();
    key.update(path.as_os_str().as_encoded_bytes());
    key.update(meta.len().to_le_bytes());
    key.update(
        meta.modified()?
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
            .to_le_bytes(),
    );
    Ok(crate::paths::agentero_cache_dir()
        .join("ocr")
        .join(format!("{}.bin", hex::encode(key.finalize()))))
}

pub(crate) struct Index {
    data: Vec<u8>,
    count: usize,
}

impl Index {
    pub fn new(count: usize, scans_only: bool) -> Self {
        let mut data = vec![0; 8 + 12 * count];
        data[..4].copy_from_slice(if scans_only { b"ALL1" } else { MAGIC });
        data[4..8].copy_from_slice(&(count as u32).to_le_bytes());
        Self { data, count }
    }
    pub fn add(&mut self, index: usize, page: Page) {
        if index >= self.count
            || page.text.is_empty()
            || page.text.len() > MAX_PAGE
            || page.boxes.len() != page.text.chars().count()
        {
            return;
        }
        let pos = 8 + 12 * index;
        for (i, value) in [self.data.len(), page.text.len(), page.boxes.len()]
            .into_iter()
            .enumerate()
        {
            let start = pos + 4 * i;
            self.data[start..start + 4].copy_from_slice(&(value as u32).to_le_bytes());
        }
        self.data.extend_from_slice(page.text.as_bytes());
        for edges in page.boxes {
            for edge in edges {
                self.data.extend_from_slice(&edge.to_le_bytes());
            }
        }
    }
    pub fn publish(self, path: &Path) -> Result<(), AppError> {
        if self.data.len() > 8 + 12 * self.count {
            fs::create_dir_all(path.parent().unwrap())?;
            crate::fs::atomic_write(path, &self.data)?;
        }
        Ok(())
    }
}

#[derive(serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct OcrSlice {
    pub page_index: u32,
    pub text: String,
    pub start: u32,
    pub boxes: Vec<[u16; 4]>,
}

#[derive(serde::Serialize, specta::Type, Default)]
#[serde(rename_all = "camelCase")]
pub struct OcrRead {
    pub scans_only: bool,
    pub slices: Vec<OcrSlice>,
}

fn number(bytes: &[u8]) -> usize {
    u32::from_le_bytes(bytes[..4].try_into().unwrap()) as usize
}

// Read a single page, or scan just the UTF-8 sections and fetch geometry
// only on matching pages. A missing/expired cache is a normal native PDF.
pub fn read(
    path: &Path,
    page: Option<u32>,
    query: Option<&str>,
    case_sensitive: bool,
    whole_word: bool,
) -> Result<OcrRead, AppError> {
    let mut result = OcrRead::default();
    let out = &mut result.slices;
    let Ok(mut file) = File::open(cache_path(path)?) else {
        return Ok(result);
    };
    let mut head = [0; 8];
    file.read_exact(&mut head)?;
    let count = number(&head[4..]);
    result.scans_only = &head[..4] == b"ALL1";
    if (!result.scans_only && &head[..4] != MAGIC) || count > 1_000_000 {
        return Ok(result);
    }
    let first = page.unwrap_or_default() as usize;
    if first >= count {
        return Ok(result);
    }
    file.seek(SeekFrom::Start((8 + first * 12) as u64))?;
    let mut dir = vec![0; if page.is_some() { 12 } else { count * 12 }];
    file.read_exact(&mut dir)?;
    let pattern = if page.is_none() {
        let Some(q) = query.filter(|q| !q.is_empty()) else {
            return Ok(result);
        };
        // Paddle can insert physical line breaks even inside a Chinese term.
        // Match in the original string so the byte and glyph offsets stay valid.
        let mut pattern = String::new();
        let mut prev_han = false;
        for ch in q.chars() {
            let han = matches!(ch as u32,0x3400..=0x9fff | 0xf900..=0xfaff | 0x20000..=0x323af);
            if prev_han && han {
                pattern.push_str(r"\r?\n?");
            }
            pattern.push_str(&regex::escape(&ch.to_string()));
            prev_han = han;
        }
        if whole_word {
            pattern = format!(r"\b{pattern}\b");
        }
        Some(
            regex::RegexBuilder::new(&pattern)
                .case_insensitive(!case_sensitive)
                .build()
                .map_err(|e| AppError::message(e.to_string()))?,
        )
    } else {
        None
    };
    let mut bytes = Vec::new();
    let range = match page {
        Some(i) => i as usize..count.min(i as usize + 1),
        None => 0..count,
    };
    for index in range {
        let entry = &dir[(index - first) * 12..];
        let (offset, len, n) = (number(entry), number(&entry[4..]), number(&entry[8..]));
        if len == 0 || len > MAX_PAGE || n > len {
            continue;
        }
        file.seek(SeekFrom::Start(offset as u64))?;
        bytes.resize(len, 0);
        file.read_exact(&mut bytes)?;
        let Ok(text) = std::str::from_utf8(&bytes) else {
            continue;
        };
        if pattern.as_ref().is_some_and(|re| !re.is_match(text)) {
            continue;
        }
        if text.chars().count() != n {
            continue;
        }
        let mut raw = vec![0; n * 8];
        file.read_exact(&mut raw)?;
        let bounds = |i: usize| {
            std::array::from_fn(|k| {
                let p = i * 8 + 2 * k;
                u16::from_le_bytes([raw[p], raw[p + 1]])
            })
        };
        if let Some(re) = &pattern {
            let (mut prev, mut pos) = (0, 0);
            for m in re.find_iter(text) {
                pos += text[prev..m.start()].chars().count();
                let end = pos + m.as_str().chars().count();
                let mut boxes: Vec<Bounds> = vec![];
                for i in pos..end {
                    let b: Bounds = bounds(i);
                    if b[0] >= b[2] || b[1] >= b[3] {
                        continue;
                    }
                    if let Some(last) = boxes
                        .last_mut()
                        .filter(|a| a[1] < b[3] && a[3] > b[1] && a[0] <= b[0])
                    {
                        last[1] = last[1].min(b[1]);
                        last[2] = last[2].max(b[2]);
                        last[3] = last[3].max(b[3]);
                    } else {
                        boxes.push(b)
                    }
                }
                if !boxes.is_empty() {
                    out.push(OcrSlice {
                        page_index: index as u32,
                        text: m.as_str().into(),
                        start: pos as u32,
                        boxes,
                    });
                }
                pos = end;
                prev = m.end();
            }
        } else {
            out.push(OcrSlice {
                page_index: index as u32,
                text: text.to_owned(),
                start: 0,
                boxes: (0..n).map(bounds).collect(),
            });
        }
    }
    Ok(result)
}
