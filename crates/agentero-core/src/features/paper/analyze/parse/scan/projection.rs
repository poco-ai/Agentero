//! Position hosted text without loading a local recognizer. Work in page
//! pixels until the final conversion to normalized reader coordinates.
use super::{Page, Region};

struct Row {
    x: usize,
    top: usize,
    bottom: usize,
    ink: Vec<usize>,
}

// Horizontal projection separates the physical lines of a paragraph.
// Trim the columns per line, so indents and short last lines survive.
fn measure(pixels: &[u8], w: usize, h: usize, rect: [f32; 4], rows: &mut Vec<Row>) {
    let [l, t, r, b] = rect.map(|v| v.clamp(0., 1.));
    if !(l < r && t < b) {
        return;
    }
    let (x, y) = ((l * w as f32) as usize, (t * h as f32) as usize);
    let right = ((r * w as f32).ceil() as usize).min(w);
    let end = ((b * h as f32).ceil() as usize).min(h);
    if x >= right || y >= end {
        return;
    }
    let line = |i: usize| &pixels[i * w + x..i * w + right];
    let mut start = None;
    let mut last = y;
    let before = rows.len();
    let width = right - x;
    for i in y..=end {
        if i < end && line(i).iter().filter(|&&p| p < 185).count() > width / 160 {
            start.get_or_insert(i);
            last = i;
        }
        if let Some(top) = start {
            // Bridge narrow gaps within a glyph, but ignore isolated specks.
            if i < end && i - last <= 2 {
                continue;
            }
            start = None;
            if last - top < 3 {
                continue;
            }
            let mut ink = vec![0; width];
            for j in top..=last {
                for (col, p) in ink.iter_mut().zip(line(j)) {
                    *col += usize::from(*p < 185);
                }
            }
            if let (Some(a), Some(b)) = (
                ink.iter().position(|&v| v >= 2),
                ink.iter().rposition(|&v| v >= 2),
            ) {
                rows.push(Row {
                    x: x + a,
                    top,
                    bottom: last + 1,
                    ink: ink[a..=b].to_vec(),
                });
            }
        }
    }
    if rows.len() == before {
        rows.push(Row {
            x,
            top: y,
            bottom: end,
            ink: vec![0; width],
        });
    }
}

fn advance(c: char) -> f32 {
    match c {
        '\n' | '\r' => 0.,
        ',' | '.' | '，' | '。' | '、' => 0.28,
        'i' | 'l' | 'I' | '!' | ' ' | ':' | ';' => 0.32,
        'm' | 'w' | 'M' | 'W' => 0.83,
        _ if c.is_ascii() => 0.54,
        _ => 1.,
    }
}

impl Row {
    // Search locally around each expected boundary for a vertical valley.
    // Anchoring to the absolute estimate prevents cumulative drift.
    fn place(&self, chars: &[char], out: &mut Page, w: f32, h: f32) {
        let width = self.ink.len() as f32;
        let scale = width / chars.iter().copied().map(advance).sum::<f32>().max(0.01);
        let mut cursor = 0.;
        let mut left = 0.;
        for (i, &ch) in chars.iter().enumerate() {
            if ch == '\n' || ch == '\r' {
                out.push(ch, [0.; 4]);
                continue;
            }
            let step = advance(ch) * scale;
            cursor += step;
            let right = if i + 1 == chars.len() {
                width
            } else {
                let radius = step.min(advance(chars[i + 1]) * scale) * 0.38;
                let a = (cursor - radius).ceil() as usize;
                let b = ((cursor + radius) as usize).min(self.ink.len() - 1);
                (a..=b)
                    .min_by_key(|&j| self.ink[j] * 3 + j.abs_diff(cursor.round() as usize))
                    .map_or(cursor, |j| j as f32)
            };
            out.push(
                ch,
                [
                    (self.x as f32 + left) / w,
                    self.top as f32 / h,
                    (self.x as f32 + right) / w,
                    self.bottom as f32 / h,
                ],
            );
            left = right;
        }
    }
}

pub(super) fn page(pixels: &[u8], w: usize, h: usize, regions: &[Region]) -> Page {
    let mut out = Page::default();
    for region in regions {
        let mut rows = Vec::new();
        for &rect in &region.boxes {
            measure(pixels, w, h, rect, &mut rows);
        }
        if rows.is_empty() || region.text.trim().is_empty() {
            continue;
        }
        if !out.text.is_empty() {
            out.push('\n', [0.; 4]);
        }
        let chars: Vec<_> = region.text.chars().collect();
        // A logical line can wrap (especially a bilingual heading).
        // Anchor known breaks and allocate surplus rows to longer lines.
        let lines: Vec<_> = chars.split(|&c| c == '\n').collect();
        if lines.len() > 1 && lines.len() <= rows.len() && lines.iter().all(|l| !l.is_empty()) {
            let weights: Vec<f32> = lines
                .iter()
                .map(|l| l.iter().copied().map(advance).sum())
                .collect();
            let mut counts = vec![1; lines.len()];
            for _ in lines.len()..rows.len() {
                let score = |i: usize| weights[i] / counts[i] as f32;
                if let Some(i) = (0..lines.len()).max_by(|&a, &b| score(a).total_cmp(&score(b))) {
                    counts[i] += 1;
                }
            }
            let mut first = 0;
            for (i, line) in lines.iter().enumerate() {
                if i != 0 {
                    out.push('\n', [0.; 4]);
                }
                let end = first + counts[i];
                distribute(line, &rows[first..end], &mut out, w, h);
                first = end;
            }
        } else {
            distribute(&chars, &rows, &mut out, w, h);
        }
    }
    out
}

fn distribute(chars: &[char], rows: &[Row], out: &mut Page, w: usize, h: usize) {
    let mut width: usize = rows.iter().map(|r| r.ink.len()).sum();
    let mut units: f32 = chars.iter().copied().map(advance).sum();
    let mut start = 0;
    for (i, row) in rows.iter().enumerate() {
        if start == chars.len() {
            break;
        }
        let target = units * row.ink.len() as f32 / width as f32;
        let mut end = start;
        let mut used = 0.;
        while end < chars.len() {
            let step = advance(chars[end]);
            if i + 1 < rows.len() && end > start && used + step / 2. > target {
                break;
            }
            used += step;
            end += 1;
        }
        row.place(&chars[start..end], out, w as f32, h as f32);
        start = end;
        width -= row.ink.len();
        units -= used;
    }
}
