//! Rasterize PDF pages or normalized `[x, y, w, h]` sub-regions to PNG via the
//! shared PDFium binding, so agents and layout analysis can export crisp
//! figures, tables, algorithms, and formulas without external tools.

use crate::error::AppError;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use flate2::{write::ZlibEncoder, Compression};
use std::collections::BTreeMap;
use std::io::Write;

pub const DEFAULT_RENDER_MAX_PX: u32 = 1568;
const MIN_RENDER_MAX_PX: u32 = 256;
const MAX_RENDER_MAX_PX: u32 = 2400;
const MAX_FULL_PAGE_SIDE_PX: f32 = 4000.0;

#[derive(Debug, Clone)]
pub struct RenderedPdfPage {
    /// 1-based rendered page number.
    pub page: u32,
    /// Total pages in the PDF document.
    pub page_count: u32,
    /// Output PNG width in pixels.
    pub width: u32,
    /// Output PNG height in pixels.
    pub height: u32,
    /// Raw PNG image bytes (`image/png`).
    pub png: Vec<u8>,
}

impl RenderedPdfPage {
    pub fn to_base64(&self) -> String {
        BASE64.encode(&self.png)
    }
}

/// One region render request sharing a single PDF load and per-page bitmap.
#[derive(Debug, Clone, Copy)]
pub struct RegionRenderRequest {
    pub page_1based: u32,
    pub crop_xywh: Option<[f32; 4]>,
    pub max_px: Option<u32>,
}

/// Expand a normalized `[x, y, w, h]` box by `padding` on each side and clamp
/// to `[0.0, 1.0]`. Returns an error for non-finite or non-positive boxes.
pub fn validate_and_pad_crop(crop_xywh: [f32; 4], padding: f32) -> Result<[f32; 4], AppError> {
    let [x, y, w, h] = crop_xywh;
    if ![x, y, w, h, padding].iter().all(|v| v.is_finite()) || w <= 0.0 || h <= 0.0 {
        return Err(AppError::domain(
            "usage",
            "crop box [x, y, w, h] must have finite positive width and height",
        ));
    }
    if !(0.0..=0.25).contains(&padding) {
        return Err(AppError::domain(
            "usage",
            "padding must be between 0.0 and 0.25",
        ));
    }
    let pad = padding;
    let x0 = (x - pad).clamp(0.0, 0.99);
    let y0 = (y - pad).clamp(0.0, 0.99);
    let x1 = (x + w + pad).clamp(x0 + 0.01, 1.0);
    let y1 = (y + h + pad).clamp(y0 + 0.01, 1.0);
    Ok([x0, y0, (x1 - x0).max(0.01), (y1 - y0).max(0.01)])
}

/// Render `page_1based` of `pdf` to an RGB PNG.
///
/// When `crop_xywh` is `Some([x, y, w, h])` (normalized `0.0..=1.0` top-left
/// origin coordinates matching `paper_regions`), the page is rasterized at a
/// boosted DPI and cropped to that sub-rectangle so figure labels remain crisp.
pub fn render_page_png(
    pdf: &[u8],
    page_1based: u32,
    crop_xywh: Option<[f32; 4]>,
    max_px: Option<u32>,
) -> Result<RenderedPdfPage, AppError> {
    let mut results = render_regions_png(
        pdf,
        &[RegionRenderRequest {
            page_1based,
            crop_xywh,
            max_px,
        }],
    )?;
    results
        .pop()
        .unwrap_or_else(|| Err(AppError::message("missing render result")))
}

/// Render multiple pages or sub-regions while loading the PDF once and
/// rasterizing each referenced page once at the highest DPI needed for its
/// crops (capped at `MAX_FULL_PAGE_SIDE_PX`).
pub fn render_regions_png(
    pdf: &[u8],
    requests: &[RegionRenderRequest],
) -> Result<Vec<Result<RenderedPdfPage, AppError>>, AppError> {
    if requests.is_empty() {
        return Ok(Vec::new());
    }
    type PreparedRequest = (u32, Option<[f32; 4]>, f32);
    let mut prepared: Vec<Result<PreparedRequest, AppError>> = Vec::with_capacity(requests.len());
    let mut by_page: BTreeMap<u32, Vec<usize>> = BTreeMap::new();
    for (idx, req) in requests.iter().enumerate() {
        if req.page_1based == 0 {
            prepared.push(Err(AppError::domain(
                "usage",
                "page number is 1-based and must be >= 1",
            )));
            continue;
        }
        let target_px = req
            .max_px
            .unwrap_or(DEFAULT_RENDER_MAX_PX)
            .clamp(MIN_RENDER_MAX_PX, MAX_RENDER_MAX_PX) as f32;
        let crop = match req.crop_xywh {
            Some(raw) => match validate_and_pad_crop(raw, 0.0) {
                Ok(c) => Some(c),
                Err(err) => {
                    prepared.push(Err(err));
                    continue;
                }
            },
            None => None,
        };
        by_page.entry(req.page_1based).or_default().push(idx);
        prepared.push(Ok((req.page_1based, crop, target_px)));
    }

    let mut out: Vec<Option<Result<RenderedPdfPage, AppError>>> =
        (0..requests.len()).map(|_| None).collect();
    for (idx, item) in prepared.iter().enumerate() {
        if let Err(err) = item {
            out[idx] = Some(Err(AppError::domain(err.code(), err.to_string())));
        }
    }

    if by_page.is_empty() {
        return Ok(out
            .into_iter()
            .map(|r| r.unwrap_or_else(|| Err(AppError::message("missing render result"))))
            .collect());
    }

    let lib = super::open_library()?;
    let doc = lib
        .load_document_from_bytes(pdf, None)
        .map_err(|e| AppError::message(format!("open pdf: {e:?}")))?;
    let page_count = doc.page_count().max(0) as u32;
    if page_count == 0 {
        return Err(AppError::domain("empty_pdf", "PDF has no pages"));
    }

    for (page_1based, indices) in by_page {
        if page_1based > page_count {
            for idx in indices {
                out[idx] = Some(Err(AppError::domain(
                    "page_out_of_range",
                    format!(
                        "page {page_1based} is out of range (document has {page_count} page(s))"
                    ),
                )));
            }
            continue;
        }
        let page_idx = match i32::try_from(page_1based - 1) {
            Ok(i) => i,
            Err(_) => {
                for idx in indices {
                    out[idx] = Some(Err(AppError::message("page index")));
                }
                continue;
            }
        };
        let page = match doc.page(page_idx) {
            Ok(p) => p,
            Err(e) => {
                for idx in indices {
                    out[idx] = Some(Err(AppError::message(format!(
                        "load page {page_1based}: {e:?}"
                    ))));
                }
                continue;
            }
        };
        let page_w_pt = page.width().abs().max(1.0);
        let page_h_pt = page.height().abs().max(1.0);
        let max_full_dpi = (MAX_FULL_PAGE_SIDE_PX * 72.0 / page_w_pt.max(page_h_pt)).max(72.0);
        let desired_dpi = indices
            .iter()
            .filter_map(|&idx| match prepared[idx] {
                Ok((_, crop, target_px)) => {
                    let (rw, rh) = match crop {
                        Some([_, _, cw, ch]) => (page_w_pt * cw, page_h_pt * ch),
                        None => (page_w_pt, page_h_pt),
                    };
                    Some((target_px * 72.0 / rw.max(rh)).clamp(72.0, 300.0))
                }
                Err(_) => None,
            })
            .fold(72.0f32, f32::max);
        let dpi = desired_dpi.min(max_full_dpi);

        let bitmap = match page.render(dpi) {
            Ok(b) => b,
            Err(e) => {
                for idx in indices {
                    out[idx] = Some(Err(AppError::message(format!(
                        "render page {page_1based}: {e:?}"
                    ))));
                }
                continue;
            }
        };
        let full_w = bitmap.width().max(1) as usize;
        let full_h = bitmap.height().max(1) as usize;
        let rgb = bitmap.to_rgb();
        drop(bitmap);
        drop(page);

        for idx in indices {
            let Ok((_, crop, _)) = prepared[idx] else {
                continue;
            };
            let (x0, y0, out_w, out_h) = match crop {
                Some([cx, cy, cw, ch]) => {
                    let x0 = ((cx * full_w as f32).floor() as usize).min(full_w - 1);
                    let y0 = ((cy * full_h as f32).floor() as usize).min(full_h - 1);
                    let x1 = (((cx + cw) * full_w as f32).ceil() as usize).clamp(x0 + 1, full_w);
                    let y1 = (((cy + ch) * full_h as f32).ceil() as usize).clamp(y0 + 1, full_h);
                    (x0, y0, x1 - x0, y1 - y0)
                }
                None => (0, 0, full_w, full_h),
            };
            let rendered =
                encode_rgb_png(&rgb, full_w, x0, y0, out_w, out_h).map(|png| RenderedPdfPage {
                    page: page_1based,
                    page_count,
                    width: out_w as u32,
                    height: out_h as u32,
                    png,
                });
            out[idx] = Some(rendered);
        }
    }

    drop(doc);
    drop(lib);

    Ok(out
        .into_iter()
        .map(|r| r.unwrap_or_else(|| Err(AppError::message("missing render result"))))
        .collect())
}

fn encode_rgb_png(
    rgb: &[u8],
    stride_px: usize,
    x0: usize,
    y0: usize,
    width: usize,
    height: usize,
) -> Result<Vec<u8>, AppError> {
    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::default());
    for row in y0..(y0 + height) {
        let start = (row * stride_px + x0) * 3;
        let end = start + width * 3;
        encoder
            .write_all(&[0u8])
            .and_then(|()| encoder.write_all(&rgb[start..end]))
            .map_err(|e| AppError::message(format!("encode png row: {e}")))?;
    }
    let idat = encoder
        .finish()
        .map_err(|e| AppError::message(format!("finish png stream: {e}")))?;

    let mut out = Vec::with_capacity(64 + idat.len());
    out.extend_from_slice(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);

    let mut ihdr = [0u8; 13];
    ihdr[0..4].copy_from_slice(&(width as u32).to_be_bytes());
    ihdr[4..8].copy_from_slice(&(height as u32).to_be_bytes());
    ihdr[8] = 8; // 8 bits per channel
    ihdr[9] = 2; // RGB truecolor
    write_png_chunk(&mut out, b"IHDR", &ihdr);
    write_png_chunk(&mut out, b"IDAT", &idat);
    write_png_chunk(&mut out, b"IEND", &[]);
    Ok(out)
}

fn write_png_chunk(out: &mut Vec<u8>, tag: &[u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    out.extend_from_slice(tag);
    out.extend_from_slice(data);
    out.extend_from_slice(&crc32_ieee(tag, data).to_be_bytes());
}

fn crc32_ieee(tag: &[u8], data: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &byte in tag.iter().chain(data.iter()) {
        crc ^= u32::from(byte);
        for _ in 0..8 {
            crc = if crc & 1 != 0 {
                (crc >> 1) ^ 0xEDB8_8320
            } else {
                crc >> 1
            };
        }
    }
    !crc
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::features::pdf::tiny_pdf;

    #[test]
    fn crc32_matches_png_iend_spec_vector() {
        assert_eq!(crc32_ieee(b"IEND", &[]), 0xAE42_6082);
    }

    #[test]
    fn renders_full_page_and_multiple_crops_to_valid_png() {
        let pdf = tiny_pdf("Figure 1: MAE masking curve");
        let full = render_page_png(&pdf, 1, None, Some(800)).expect("render full page");
        assert_eq!(full.page, 1);
        assert_eq!(full.page_count, 1);
        assert!(full.width > 100 && full.width <= 802);
        assert!(full.height > 50);
        assert!(full
            .png
            .starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]));
        assert!(!full.to_base64().is_empty());

        let batch = render_regions_png(
            &pdf,
            &[
                RegionRenderRequest {
                    page_1based: 1,
                    crop_xywh: Some([0.1, 0.2, 0.5, 0.5]),
                    max_px: Some(600),
                },
                RegionRenderRequest {
                    page_1based: 2,
                    crop_xywh: None,
                    max_px: None,
                },
            ],
        )
        .expect("batch render");
        assert_eq!(batch.len(), 2);
        let cropped = batch[0].as_ref().expect("render crop");
        assert!(cropped.width > 50 && cropped.height > 25);
        assert!(cropped
            .png
            .starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]));
        assert_eq!(batch[1].as_ref().unwrap_err().code(), "page_out_of_range");
    }

    #[test]
    fn validate_and_pad_crop_rejects_invalid_padding_and_dimensions() {
        assert_eq!(
            validate_and_pad_crop([0.1, 0.2, 0.5, 0.4], -0.01)
                .unwrap_err()
                .code(),
            "usage"
        );
        assert_eq!(
            validate_and_pad_crop([0.1, 0.2, 0.5, 0.4], 0.3)
                .unwrap_err()
                .code(),
            "usage"
        );
        assert_eq!(
            validate_and_pad_crop([0.1, 0.2, 0.0, 0.4], 0.0)
                .unwrap_err()
                .code(),
            "usage"
        );
        assert_eq!(
            validate_and_pad_crop([0.1, 0.2, 0.5, f32::NAN], 0.0)
                .unwrap_err()
                .code(),
            "usage"
        );
        let padded = validate_and_pad_crop([0.1, 0.2, 0.5, 0.4], 0.05).unwrap();
        assert!((padded[0] - 0.05).abs() < 1e-5);
        assert!((padded[1] - 0.15).abs() < 1e-5);
        assert!((padded[2] - 0.6).abs() < 1e-5);
        assert!((padded[3] - 0.5).abs() < 1e-5);
    }
}
