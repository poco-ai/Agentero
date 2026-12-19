//! Shared HTTP proxy helpers used by both the generic `agentero-web://`
//! proxy and the Plaza site proxies (`features::paper::discovery::proxy`).

/// Request headers worth forwarding.
///
/// Deliberately excludes `Origin`, `Referer`, `Cookie` and everything else
/// credential-bearing: proxied frames carry no login state.
pub(crate) fn is_forwardable(name: &str) -> bool {
    matches!(name, "content-type" | "accept" | "accept-language")
}

/// Whether a body is a full page rather than an XHR fragment.
///
/// Sites fetch `text/html` fragments and write the response text straight into
/// the DOM (papers.cool does this for the Kimi analysis and the bare star
/// counter). Injecting into those renders the bridge source as visible text, so
/// only real documents may be touched.
pub fn looks_like_document(body: &str) -> bool {
    let head: String = body
        .trim_start_matches('\u{feff}')
        .trim_start()
        .chars()
        .take(16)
        .collect::<String>()
        .to_ascii_lowercase();
    head.starts_with("<!doctype") || head.starts_with("<html")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn treats_full_pages_as_documents() {
        assert!(looks_like_document("<!DOCTYPE html>\n<html>\n<head>"));
        assert!(looks_like_document("\n  <!doctype html><html>"));
        assert!(looks_like_document("<html lang=\"en\">"));
    }

    /// papers.cool's `toggleKimi` writes this body into the DOM; a bridge here
    /// shows up as text.
    #[test]
    fn treats_kimi_fragment_as_non_document() {
        let fragment = "<p class=\"faq-q\"><strong>Q1</strong>: 试图解决什么问题？</p>\n\n<div class=\"faq-a\">\n\n答案\n\n</div>";
        assert!(!looks_like_document(fragment));
    }

    /// papers.cool's `POST /star` answers with a bare count — the stray `0` users
    /// saw rendered as a page.
    #[test]
    fn treats_star_counter_as_non_document() {
        assert!(!looks_like_document("1060"));
        assert!(!looks_like_document("0"));
        assert!(!looks_like_document(""));
    }

    /// Forwarding `Cookie` / `Origin` would leak the WebView's state (and our
    /// private scheme) upstream; the sources are all browsed anonymously.
    #[test]
    fn forwards_only_content_negotiation_headers() {
        assert!(is_forwardable("content-type"));
        assert!(is_forwardable("accept"));
        assert!(!is_forwardable("cookie"));
        assert!(!is_forwardable("origin"));
        assert!(!is_forwardable("authorization"));
    }
}
