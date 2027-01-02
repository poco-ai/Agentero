//! Unpaywall OA PDF URL source.

use async_trait::async_trait;
use serde_json::Value;

use crate::features::scholar_api::client;
use crate::features::scholar_api::traits::PdfUrlSource;
use crate::features::scholar_api::{ApiError, ApiQuery};

/// Unpaywall PDF URL resolver.
#[derive(Debug, Clone, Default)]
pub struct UnpaywallApi {
    /// Contact email required by the Unpaywall API Terms of Service.
    pub email: String,
}

impl UnpaywallApi {
    pub fn new(email: impl Into<String>) -> Self {
        Self {
            email: email.into(),
        }
    }

    /// Return all deduplicated OA PDF URLs reported by Unpaywall (`best_oa_location`
    /// plus every entry in `oa_locations[]`, prioritizing repository copies right
    /// after `best_oa_location` so publisher bot walls fall through to archives).
    pub async fn pdf_urls(&self, doi: &str) -> Result<Vec<String>, ApiError> {
        let doi = doi.trim();
        if doi.is_empty() {
            return Ok(Vec::new());
        }
        let url = format!(
            "https://api.unpaywall.org/v2/{}?email={}",
            urlencoding::encode(doi),
            urlencoding::encode(&self.email)
        );
        let value = client::get_json(&url).await?;
        Ok(extract_pdf_urls(&value))
    }
}

pub(crate) fn extract_pdf_urls(value: &Value) -> Vec<String> {
    let mut out = Vec::new();
    let mut push = |raw: &str| {
        let trimmed = raw.trim();
        if !trimmed.is_empty() && !out.iter().any(|u| u == trimmed) {
            out.push(trimmed.to_string());
        }
    };

    if let Some(best) = value
        .pointer("/best_oa_location/url_for_pdf")
        .and_then(Value::as_str)
    {
        push(best);
    }
    if let Some(locations) = value.get("oa_locations").and_then(Value::as_array) {
        // Repository copies (arXiv, PMC, Zenodo, institutional archives) rarely
        // sit behind publisher WAFs, so place them ahead of secondary publisher links.
        for loc in locations {
            let is_repo = loc
                .get("host_type")
                .and_then(Value::as_str)
                .is_some_and(|t| t.eq_ignore_ascii_case("repository"));
            if is_repo {
                if let Some(url) = loc.get("url_for_pdf").and_then(Value::as_str) {
                    push(url);
                }
            }
        }
        for loc in locations {
            if let Some(url) = loc.get("url_for_pdf").and_then(Value::as_str) {
                push(url);
            }
        }
    }
    out
}

#[async_trait]
impl PdfUrlSource for UnpaywallApi {
    fn name(&self) -> &'static str {
        "unpaywall"
    }

    async fn pdf_url(&self, query: &ApiQuery) -> Result<Option<String>, ApiError> {
        let ApiQuery::Doi(doi) = query else {
            return Err(ApiError::UnsupportedQuery(query.clone()));
        };
        Ok(self.pdf_urls(doi).await?.into_iter().next())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn extracts_best_and_repository_oa_locations_deduped() {
        let payload = json!({
            "best_oa_location": {
                "host_type": "publisher",
                "url_for_pdf": "https://publisher.example/article.pdf"
            },
            "oa_locations": [
                {
                    "host_type": "publisher",
                    "url_for_pdf": "https://publisher.example/article.pdf"
                },
                {
                    "host_type": "publisher",
                    "url_for_pdf": "https://publisher.example/alt.pdf"
                },
                {
                    "host_type": "repository",
                    "url_for_pdf": "https://zenodo.org/record/1/files/paper.pdf"
                }
            ]
        });
        assert_eq!(
            extract_pdf_urls(&payload),
            vec![
                "https://publisher.example/article.pdf",
                "https://zenodo.org/record/1/files/paper.pdf",
                "https://publisher.example/alt.pdf",
            ]
        );
    }
}
