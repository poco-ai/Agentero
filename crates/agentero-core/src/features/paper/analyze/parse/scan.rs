//! Use the same recognition pass for LiteParse words and reader symbols.
use crate::features::pdf::ocr_index::{Index, Page};
use liteparse::ocr::{OcrEngine, OcrFuture, OcrOptions, OcrResult};
use std::{path::PathBuf, sync::Mutex};
use tesseract_rs::{TessPageIteratorLevel::*, TessPageSegMode, TesseractAPI};

mod projection;

pub(super) struct ReaderOcr {
    pub index: Mutex<Index>,
    api: Mutex<Option<TesseractAPI>>,
    dir: PathBuf,
}

impl ReaderOcr {
    pub fn new(count: usize, scans_only: bool) -> Self {
        Self {
            index: Mutex::new(Index::new(count, scans_only)),
            api: Mutex::new(None),
            dir: std::env::var_os("TESSDATA_PREFIX")
                .map(PathBuf::from)
                .or_else(tesseract_rs::default_tessdata_dir)
                .unwrap_or_else(|| "tessdata".into()),
        }
    }
}

fn cjk(c: char) -> bool {
    matches!(c as u32,0x3000..=0x9fff|0xf900..=0xfaff|0xff00..=0xffef|0x20000..=0x323af)
}

#[derive(Default)]
struct Builder {
    page: Page,
    line: Option<[i32; 4]>,
    word: Option<[i32; 4]>,
    prev: f32,
}

impl Builder {
    fn symbol(
        &mut self,
        s: &str,
        b: [i32; 4],
        line: [i32; 4],
        word: [i32; 4],
        width: u32,
        height: u32,
    ) {
        let (w, h) = (width as f32, height as f32);
        let [x, y, r, bottom] = b.map(|v| v as f32);
        if x >= r || y >= bottom || s.is_empty() {
            return;
        }
        if let Some(last) = self.page.text.chars().next_back() {
            let first = s.chars().next().unwrap();
            let newline = self.line != Some(line);
            if newline {
                self.page.push('\n', [0.; 4]);
            } else if self.word != Some(word) && !cjk(last) && !cjk(first) && x > self.prev {
                self.page
                    .push(' ', [self.prev / w, y / h, x / w, bottom / h]);
            }
        }
        self.line = Some(line);
        self.word = Some(word);
        self.prev = r;
        let step = (r - x) / s.chars().count() as f32;
        for (i, c) in s.chars().enumerate() {
            let left = x + i as f32 * step;
            self.page
                .push(c, [left / w, y / h, (left + step) / w, bottom / h]);
        }
    }
}

fn edges((l, t, r, b): (i32, i32, i32, i32)) -> [i32; 4] {
    [l, t, r, b]
}

impl OcrEngine for ReaderOcr {
    fn name(&self) -> &str {
        "tesseract"
    }
    fn prefers_grayscale(&self) -> bool {
        true
    }
    fn recognize<'a, 'b: 'a, 'c: 'a>(
        &'a self,
        pixels: &'c [u8],
        w: u32,
        h: u32,
        opts: &'b OcrOptions,
    ) -> OcrFuture<'a> {
        Box::pin(async move {
            let page = opts
                .request_fields
                .get("reader_page")
                .and_then(|v| v.parse::<usize>().ok());
            let mut row = Builder::default();
            let words = self
                .read_pixels(pixels, w, h, opts, page.map(|_| &mut row))
                .await?;
            if let Some(i) = page {
                self.index.lock().unwrap().add(i, row.page);
            }
            Ok(words)
        })
    }
}

impl ReaderOcr {
    async fn read_pixels(
        &self,
        pixels: &[u8],
        w: u32,
        h: u32,
        opts: &OcrOptions,
        symbols: Option<&mut Builder>,
    ) -> Result<Vec<OcrResult>, Box<dyn std::error::Error + Send + Sync>> {
        if opts
            .language
            .split('+')
            .any(|l| !self.dir.join(format!("{l}.traineddata")).is_file())
        {
            // Let LiteParse install missing language data on first use. Even
            // that first page retains the measured word bounds.
            let engine = liteparse::ocr::tesseract::TesseractOcrEngine::new(None);
            let words = engine.recognize(pixels, w, h, opts).await?;
            if let Some(row) = symbols {
                let mut line = [0; 4];
                for word in &words {
                    let b = word.bbox.map(|v| v as i32);
                    if b[1] >= line[3] || b[3] <= line[1] {
                        line = b
                    }
                    row.symbol(&word.text, b, line, b, w, h);
                }
            }
            return Ok(words);
        }
        let mut slot = self.api.lock().unwrap();
        if slot.is_none() {
            let api = TesseractAPI::new();
            api.init(&self.dir, &opts.language)?;

            *slot = Some(api);
        }
        let api = slot.as_ref().unwrap();
        api.set_page_seg_mode(TessPageSegMode::PSM_AUTO)?;
        api.set_image(pixels, w as i32, h as i32, 1, w as i32)?;
        api.set_source_resolution(opts.dpi.round() as i32)?;
        api.recognize()?;
        let mut words = vec![];
        {
            let iter = api.get_iterator()?;
            loop {
                if let Ok((text, l, t, r, b, conf)) = iter.get_word_with_bounds() {
                    if conf > 30. && !text.trim().is_empty() {
                        words.push(OcrResult {
                            text,
                            bbox: [l, t, r, b].map(|v| v as f32),
                            confidence: conf / 100.,
                            polygon: None,
                            rotation: None,
                            faint: false,
                            words: vec![],
                        });
                    }
                }
                if !iter.next(RIL_WORD).unwrap_or(false) {
                    break;
                }
            }
        }
        if let Some(row) = symbols {
            let iter = api.get_iterator()?;
            loop {
                if let (Ok(s), Ok(b), Ok(line), Ok(word)) = (
                    iter.get_utf8_text(RIL_SYMBOL),
                    iter.get_bounding_box(RIL_SYMBOL),
                    iter.get_bounding_box(RIL_TEXTLINE),
                    iter.get_bounding_box(RIL_WORD),
                ) {
                    row.symbol(&s, edges(b), edges(line), edges(word), w, h);
                }
                if !iter.next(RIL_SYMBOL).unwrap_or(false) {
                    break;
                }
            }
        }
        api.clear()?;
        Ok(words)
    }
}

#[derive(serde::Serialize, serde::Deserialize, Debug, Clone)]
pub(crate) struct Region {
    pub text: String,
    pub boxes: Vec<[f32; 4]>,
}
impl Region {
    pub fn new(text: String, rect: [f32; 4]) -> Self {
        Self {
            text,
            boxes: vec![rect],
        }
    }
}

/// Ordered text regions, normalized to the source page.
#[derive(serde::Serialize, serde::Deserialize, Default, Debug, Clone)]
pub(crate) struct Hints {
    pub chinese: bool,
    #[serde(default)]
    pub has_regions: bool,
    pub lines: std::collections::BTreeMap<usize, Vec<Region>>,
}

// Hosted Markdown already exists. Render only missing scan pages, one at a
// time, without running LiteParse's Markdown reconstruction again.
pub(super) async fn hosted(
    pdf: &std::path::Path,
    request: &std::path::Path,
) -> Result<(), crate::error::AppError> {
    use crate::{error::AppError, features::pdf::ocr_index::cache_path};
    let cache = cache_path(pdf)?;
    let hints: Hints = serde_json::from_slice(&std::fs::read(request)?)?;
    if !hints.has_regions && cache.is_file() {
        return Ok(());
    }
    if hints.has_regions && hints.lines.is_empty() {
        return Err(AppError::message(
            "Parser returned no text regions for the OCR index",
        ));
    }
    let lib = liteparse_pdfium::Library::init();
    let data;
    let doc = if cfg!(windows) || pdf.to_str().is_none() {
        data = std::fs::read(pdf)?;
        lib.load_document_from_bytes(&data, None)
    } else {
        lib.load_document(pdf.to_str().unwrap(), None)
    }
    .map_err(|e| AppError::message(format!("open scan: {e:?}")))?;
    let count = doc.page_count().max(0) as usize;
    let mut empty = Vec::new();
    for i in 0..count {
        if let Ok(page) = doc.page(i as i32) {
            if page.text().is_ok_and(|t| t.char_count() == 0) {
                empty.push(i)
            }
        }
    }
    if empty.is_empty() {
        return Ok(());
    }
    let engine = ReaderOcr::new(count, empty.len() == count);
    for i in empty {
        let regions = hints.lines.get(&i).filter(|_| hints.has_regions);
        if hints.has_regions && regions.is_none() {
            continue;
        }
        let Ok(page) = doc.page(i as i32) else {
            continue;
        };
        let longest = page.width().max(page.height()).max(1.);
        let dpi = (3500. * 72. / longest).min(150.);
        let Ok(bitmap) = page.render(dpi) else {
            continue;
        };
        let (w, h) = (bitmap.width() as u32, bitmap.height() as u32);
        let pixels = bitmap.to_luma();
        drop(bitmap);
        drop(page);
        if let Some(regions) = regions {
            let layer = projection::page(&pixels, w as usize, h as usize, regions);
            engine.index.lock().unwrap().add(i, layer);
        } else {
            let opts = OcrOptions {
                language: language(hints.chinese),
                dpi,
                request_fields: [("reader_page".into(), i.to_string())].into(),
                tiling: false,
            };
            if let Err(error) = engine.recognize(&pixels, w, h, &opts).await {
                return Err(AppError::message(format!("OCR page {}: {error}", i + 1)));
            }
        }
        heartbeat(i);
    }
    engine.index.into_inner().unwrap().publish(&cache)
}

pub(super) fn language(chinese: bool) -> String {
    let settings = crate::features::pdf::layout_analyze::settings::read_settings_json();
    let locale = settings["locale"].as_str().unwrap_or("system");
    let zh = chinese
        || locale.starts_with("zh")
        || (locale == "system" && std::env::var("LANG").is_ok_and(|l| l.starts_with("zh")));
    if zh { "chi_sim+eng" } else { "eng" }.into()
}

pub(super) fn heartbeat(page: usize) {
    if let Some(path) = std::env::var_os("AGENTERO_OCR_PROGRESS") {
        let _ = std::fs::write(path, page.to_string());
    }
}
