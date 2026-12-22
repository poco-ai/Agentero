//! `web_fetch`: SSRF-guarded HTTP(S) page / JSON / image fetcher with Mozilla
//! Readability article extraction and LaTeX-math-preserving Markdown conversion.

use super::{Tool, ToolContext, ToolEffect, ToolKind, ToolOutput, MAX_TOOL_OUTPUT_CHARS};
use crate::llm::ContentPart;
use agentero_core::features::paper::discovery::feeds::body::{
    extract_article_html, html_to_markdown,
};
use async_trait::async_trait;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use futures_util::StreamExt;
use serde_json::{json, Value};
use std::net::{IpAddr, Ipv4Addr};
use std::time::Duration;
use url::Url;

const FETCH_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_FETCH_BYTES: usize = 5 * 1024 * 1024;

pub struct WebFetchTool;

/// True when `ip` is a loopback, private, link-local, metadata, unspecified or
/// multicast address that agent fetches must never reach (SSRF defense).
pub fn is_forbidden_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_forbidden_v4(v4),
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_forbidden_v4(mapped);
            }
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || v6.is_unique_local()
                || v6.is_unicast_link_local()
        }
    }
}

fn is_forbidden_v4(ip: Ipv4Addr) -> bool {
    let octets = ip.octets();
    ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_broadcast()
        || ip.is_documentation()
        || ip.is_unspecified()
        || ip.is_multicast()
        // Carrier-grade NAT 100.64.0.0/10
        || (octets[0] == 100 && (64..=127).contains(&octets[1]))
}

pub fn validate_public_url(raw: &str) -> Result<Url, String> {
    let url = Url::parse(raw.trim()).map_err(|e| format!("invalid URL `{raw}`: {e}"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("only `http` and `https` URLs are supported".into());
    }
    let host = url
        .host_str()
        .ok_or_else(|| "URL is missing a hostname".to_string())?;
    let lower = host.trim_end_matches('.').to_ascii_lowercase();
    if lower == "localhost"
        || lower.ends_with(".localhost")
        || lower.ends_with(".local")
        || lower.ends_with(".internal")
    {
        return Err(format!("fetching local/internal host `{host}` is blocked"));
    }
    match url.host() {
        Some(url::Host::Ipv4(v4)) if is_forbidden_v4(v4) => {
            return Err(format!("fetching private/local IP `{v4}` is blocked"));
        }
        Some(url::Host::Ipv6(v6)) if is_forbidden_ip(IpAddr::V6(v6)) => {
            return Err(format!("fetching private/local IP `{v6}` is blocked"));
        }
        _ => {}
    }
    Ok(url)
}

async fn verify_dns_is_public(url: &Url) -> Result<(), String> {
    let Some(host) = url.host_str() else {
        return Err("URL has no host".into());
    };
    let port = url.port_or_known_default().unwrap_or(443);
    let addrs = tokio::net::lookup_host((host, port))
        .await
        .map_err(|e| format!("DNS lookup failed for `{host}`: {e}"))?;
    let mut any = false;
    for sock in addrs {
        any = true;
        if is_forbidden_ip(sock.ip()) {
            return Err(format!(
                "host `{host}` resolves to restricted address `{}`",
                sock.ip()
            ));
        }
    }
    if !any {
        return Err(format!("host `{host}` resolved to no addresses"));
    }
    Ok(())
}

pub(crate) fn render_fetched_html(html: &str, url: &str, raw_mode: bool) -> String {
    if raw_mode {
        return html_to_markdown(html);
    }
    let article = extract_article_html(html, Some(url));
    if article.trim().len() >= 120 {
        let md = html_to_markdown(&article);
        if md.trim().len() >= 80 {
            return md;
        }
    }
    html_to_markdown(html)
}

#[async_trait]
impl Tool for WebFetchTool {
    fn name(&self) -> &str {
        "web_fetch"
    }

    fn description(&self) -> String {
        "Fetch a public HTTP(S) URL (paper abstract pages, arXiv HTML, documentation, GitHub \
         READMEs, JSON endpoints or public figures) and convert HTML cleanly into readable \
         Markdown with LaTeX math preserved. Private/local network addresses are blocked."
            .into()
    }

    fn parameters(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "url": {
                    "type": "string",
                    "description": "Public `https://` or `http://` URL to fetch."
                },
                "raw": {
                    "type": "boolean",
                    "description": "Skip article extraction and convert the full HTML page (default false)."
                }
            },
            "required": ["url"],
            "additionalProperties": false
        })
    }

    fn kind(&self) -> ToolKind {
        ToolKind::Fetch
    }

    fn effect(&self) -> ToolEffect {
        // Advertised in Plan mode too; PermissionPolicy still asks in non-Bypass
        // modes before contacting an external host.
        ToolEffect::Read
    }

    fn title(&self, _ctx: &ToolContext, args: &Value) -> String {
        let u = args.get("url").and_then(Value::as_str).unwrap_or("URL");
        format!("Fetch {}", u.chars().take(72).collect::<String>())
    }

    async fn call(&self, ctx: &ToolContext, args: Value) -> ToolOutput {
        let Some(raw_url) = args.get("url").and_then(Value::as_str) else {
            return ToolOutput::error("missing required argument `url`");
        };
        let raw_mode = args.get("raw").and_then(Value::as_bool).unwrap_or(false);
        let url = match validate_public_url(raw_url) {
            Ok(u) => u,
            Err(e) => return ToolOutput::error(e),
        };
        if let Err(e) = tokio::select! {
            r = verify_dns_is_public(&url) => r,
            () = ctx.cancel.cancelled() => return ToolOutput::error("cancelled by user"),
        } {
            return ToolOutput::error(e);
        }

        let client = match agentero_core::http::streaming_client(FETCH_TIMEOUT) {
            Ok(c) => c,
            Err(e) => return ToolOutput::error(format!("HTTP client error: {e}")),
        };
        let send_fut = client
            .get(url.clone())
            .header(
                "Accept",
                "text/markdown, text/html;q=0.9, application/json;q=0.9, text/plain;q=0.8, */*;q=0.5",
            )
            .send();
        let response = match tokio::select! {
            r = send_fut => r,
            () = ctx.cancel.cancelled() => return ToolOutput::error("cancelled by user"),
        } {
            Ok(resp) => resp,
            Err(e) => return ToolOutput::error(format!("fetch failed: {e}")),
        };

        // Re-check final URL after redirects to defeat open-redirect SSRF.
        if let Err(e) = validate_public_url(response.url().as_str()) {
            return ToolOutput::error(format!("redirect blocked: {e}"));
        }
        if let Err(e) = verify_dns_is_public(response.url()).await {
            return ToolOutput::error(format!("redirect blocked: {e}"));
        }

        let status = response.status();
        let final_url = response.url().to_string();
        let content_type = response
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default()
            .to_ascii_lowercase();

        let mut bytes: Vec<u8> = Vec::new();
        let mut stream = response.bytes_stream();
        let mut truncated_download = false;
        loop {
            let next = tokio::select! {
                n = stream.next() => n,
                () = ctx.cancel.cancelled() => return ToolOutput::error("cancelled by user"),
            };
            match next {
                Some(Ok(chunk)) => {
                    let remaining = MAX_FETCH_BYTES.saturating_sub(bytes.len());
                    if chunk.len() > remaining {
                        bytes.extend_from_slice(&chunk[..remaining]);
                        truncated_download = true;
                        break;
                    }
                    bytes.extend_from_slice(&chunk);
                }
                Some(Err(e)) => return ToolOutput::error(format!("read response body: {e}")),
                None => break,
            }
        }

        if !status.is_success() {
            let snippet = agentero_core::http::http_err_snippet(&String::from_utf8_lossy(&bytes));
            return ToolOutput::error(format!(
                "HTTP {} from {final_url}: {snippet}",
                status.as_u16()
            ));
        }

        if matches!(
            content_type.split(';').next().unwrap_or("").trim(),
            "image/png" | "image/jpeg" | "image/gif" | "image/webp"
        ) {
            let mime = content_type
                .split(';')
                .next()
                .unwrap_or("image/png")
                .trim()
                .to_string();
            return ToolOutput {
                content: format!(
                    "Fetched image from {final_url} ({mime}, {} KB)",
                    bytes.len().div_ceil(1024)
                ),
                is_error: false,
                diffs: Vec::new(),
                plan: None,
                images: vec![ContentPart::Image {
                    media_type: mime,
                    data: BASE64.encode(&bytes),
                }],
            };
        }

        let raw_text = String::from_utf8_lossy(&bytes);
        let looks_html = content_type.contains("text/html")
            || content_type.contains("application/xhtml")
            || raw_text.trim_start().starts_with("<!DOCTYPE")
            || raw_text.trim_start().starts_with("<html");

        let rendered = if looks_html {
            render_fetched_html(&raw_text, &final_url, raw_mode)
        } else if content_type.contains("application/json") {
            serde_json::from_str::<Value>(&raw_text)
                .ok()
                .and_then(|v| serde_json::to_string_pretty(&v).ok())
                .unwrap_or_else(|| raw_text.into_owned())
        } else {
            raw_text.into_owned()
        };

        let mut full = format!("URL: {final_url}\n\n{}", rendered.trim());
        if truncated_download {
            full.push_str("\n\n[download capped at 5 MiB]");
        }
        ToolOutput::ok(ctx.cap_tool_output("web_fetch", &full, MAX_TOOL_OUTPUT_CHARS))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_ssrf_targets_and_allows_public_https() {
        assert!(validate_public_url("http://127.0.0.1:8080/secret").is_err());
        assert!(validate_public_url("http://localhost:11434/api").is_err());
        assert!(validate_public_url("http://169.254.169.254/latest/meta-data/").is_err());
        assert!(validate_public_url("http://10.0.0.5/admin").is_err());
        assert!(validate_public_url("http://192.168.1.1/").is_err());
        assert!(validate_public_url("http://[::1]/").is_err());
        assert!(validate_public_url("file:///etc/passwd").is_err());
        assert!(validate_public_url("https://arxiv.org/abs/2111.06377").is_ok());
    }

    #[test]
    fn converts_scientific_html_to_markdown_preserving_latex() {
        let html = r#"<!DOCTYPE html><html><head><title>MAE Paper</title></head>
        <body><nav>Navigation noise</nav><article><h1>Masked Autoencoders</h1>
        <p>We minimize reconstruction loss $$\mathcal{L} = \|x - \hat{x}\|_2^2$$ over masked patches,
        achieving high accuracy across ImageNet-1K benchmarks with 75% masking.</p>
        </article></body></html>"#;
        let md = render_fetched_html(html, "https://example.org/mae", false);
        assert!(md.contains("Masked Autoencoders"));
        assert!(md.contains(r"\mathcal{L}"));
    }
}
