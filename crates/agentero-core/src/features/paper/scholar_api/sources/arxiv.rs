//! arXiv Atom API source.

use async_trait::async_trait;

use crate::features::paper::date::PublicationDate;
use crate::features::paper::discovery::coolpapers::decode_entities;
use crate::features::scholar_api::client;
use crate::features::scholar_api::identifiers::strip_arxiv_version;
use crate::features::scholar_api::traits::AcademicApi;
use crate::features::scholar_api::{
    ApiCapability, ApiError, ApiPaper, ApiQuery, PaperIdentifiers, PaperUrls, SearchQuery,
    SearchSort,
};

const SOURCE: &str = "arxiv";
const API_BASE: &str = "https://export.arxiv.org/api/query";

/// arXiv metadata source.
#[derive(Debug, Clone, Default)]
pub struct ArxivApi;

impl ArxivApi {
    /// Max arXiv identifiers per `id_list=` batch call.
    pub const BATCH_MAX: usize = 20;

    /// Fetch multiple arXiv records in one Atom API call (`id_list=a,b,...`).
    pub async fn fetch_by_ids(&self, ids: &[String]) -> Result<Vec<ApiPaper>, ApiError> {
        let cleaned: Vec<String> = ids
            .iter()
            .map(|id| strip_arxiv_version(id.trim()))
            .filter(|id| !id.is_empty())
            .collect();
        if cleaned.is_empty() {
            return Ok(Vec::new());
        }
        let id_list = cleaned
            .iter()
            .map(|id| urlencoding::encode(id).into_owned())
            .collect::<Vec<_>>()
            .join(",");
        let url = format!("{API_BASE}?id_list={id_list}&max_results={}", cleaned.len());
        let xml = client::get_text(&url).await?;
        Ok(parse_entries(&xml, cleaned.len()))
    }
}

#[async_trait]
impl AcademicApi for ArxivApi {
    fn name(&self) -> &'static str {
        SOURCE
    }

    fn capabilities(&self) -> ApiCapability {
        ApiCapability::SEARCH_BY_TITLE
            | ApiCapability::FETCH_BY_ARXIV
            | ApiCapability::PROVIDE_ABSTRACT
            | ApiCapability::PROVIDE_VENUE
    }

    fn priority(&self) -> i32 {
        70
    }

    async fn fetch(&self, query: &ApiQuery) -> Result<Vec<ApiPaper>, ApiError> {
        match query {
            ApiQuery::ArxivId(id) => fetch_by_id(id).await.map(|p| vec![p]),
            ApiQuery::Title(title) => search_by_title(title, 5).await,
            _ => Err(ApiError::UnsupportedQuery(query.clone())),
        }
    }

    async fn search(&self, request: &SearchQuery) -> Result<Vec<ApiPaper>, ApiError> {
        let limit = request.per_source_limit().clamp(5, 50);
        let search_expr = build_arxiv_discovery_query(request);
        if search_expr.is_empty() {
            return Ok(Vec::new());
        }
        let sort_by = match request.sort {
            SearchSort::Date => "submittedDate&sortOrder=descending",
            SearchSort::Relevance | SearchSort::Citations => "relevance",
        };
        let url = format!(
            "{API_BASE}?search_query={}&start=0&max_results={limit}&sortBy={sort_by}",
            urlencoding::encode(&search_expr)
        );
        let xml = client::get_text(&url).await?;
        Ok(parse_entries(&xml, limit))
    }
}

/// Build an arXiv Atom keyword query using term conjunction (`all:t1 AND all:t2`)
/// instead of literal exact-title quoting so topic queries actually match.
fn build_arxiv_discovery_query(request: &SearchQuery) -> String {
    let tokens = crate::features::scholar_api::scoring::query_tokens(&request.query);
    let mut clauses: Vec<String> = if tokens.is_empty() {
        Vec::new()
    } else if tokens.len() <= 6 {
        tokens.iter().map(|t| format!("all:{t}")).collect()
    } else {
        // Long pasted titles work better when truncated to the first 6 content
        // terms so arXiv's Atom parser does not reject overly deep boolean trees.
        tokens.iter().take(6).map(|t| format!("all:{t}")).collect()
    };
    if let Some(author) = request
        .author
        .as_deref()
        .map(str::trim)
        .filter(|a| !a.is_empty())
    {
        let clean = author.replace('"', " ");
        clauses.push(format!("au:\"{}\"", clean.trim()));
    }
    if !request.year.is_empty() {
        let start = request
            .year
            .from
            .map(|y| format!("{y}01010000"))
            .unwrap_or_else(|| "199101010000".to_string());
        let end = request
            .year
            .to
            .map(|y| format!("{y}12312359"))
            .unwrap_or_else(|| "209912312359".to_string());
        clauses.push(format!("submittedDate:[{start} TO {end}]"));
    }
    clauses.join(" AND ")
}

async fn fetch_by_id(id: &str) -> Result<ApiPaper, ApiError> {
    let bare = strip_arxiv_version(id);
    let url = format!("{API_BASE}?id_list={}", urlencoding::encode(&bare));
    let xml = client::get_text(&url).await?;
    parse_entries(&xml, 1)
        .into_iter()
        .next()
        .ok_or(ApiError::NotFound)
}

async fn search_by_title(title: &str, limit: usize) -> Result<Vec<ApiPaper>, ApiError> {
    let phrase = title.replace('"', " ");
    let url = format!(
        "{API_BASE}?search_query={}&start=0&max_results={}&sortBy=relevance",
        urlencoding::encode(&format!("ti:\"{}\"", phrase.trim())),
        (limit * 2).min(50)
    );
    let xml = client::get_text(&url).await?;
    Ok(parse_entries(&xml, limit))
}

/// Free-form arXiv Atom query, newest submissions first.
///
/// `search_query` is the raw arXiv query expression (already composed by the
/// caller — e.g. `all:agent AND cat:cs.AI`); it is URL-encoded here. This is
/// the primitive behind keyword/category/date discovery, as opposed to the
/// single-record lookups used by the import resolver.
pub async fn query_atom(
    search_query: &str,
    start: usize,
    max_results: usize,
) -> Result<Vec<ApiPaper>, ApiError> {
    let url = format!(
        "{API_BASE}?search_query={}&start={start}&max_results={max_results}\
         &sortBy=submittedDate&sortOrder=descending",
        urlencoding::encode(search_query)
    );
    let xml = client::get_text(&url).await?;
    Ok(parse_entries(&xml, max_results))
}

fn parse_entries(xml: &str, limit: usize) -> Vec<ApiPaper> {
    let mut out = Vec::new();
    for entry in xml.split("<entry>").skip(1) {
        let entry = entry.split("</entry>").next().unwrap_or(entry);
        let Some(title) = tag_text(entry, "title") else {
            continue;
        };
        if title.eq_ignore_ascii_case("error") {
            continue;
        }
        let Some(raw_id) = tag_text(entry, "id") else {
            continue;
        };
        if raw_id.contains("/api/errors") {
            continue;
        }
        let Some(arxiv_id) = raw_id
            .rsplit('/')
            .next()
            .map(strip_arxiv_version)
            .filter(|id| !id.is_empty())
        else {
            continue;
        };
        let authors: Vec<String> = entry
            .split("<author>")
            .skip(1)
            .filter_map(|a| tag_text(a, "name"))
            .collect();
        let (date, year) = PublicationDate::normalize_raw(tag_text(entry, "published").as_deref());
        let bare = arxiv_id.clone();
        out.push(ApiPaper {
            identifiers: PaperIdentifiers {
                doi: tag_text(entry, "arxiv:doi"),
                arxiv_id: Some(arxiv_id),
                isbn: None,
                pmid: None,
            },
            title,
            authors,
            year,
            date,
            venue: tag_text(entry, "arxiv:journal_ref"),
            volume: None,
            issue: None,
            pages: None,
            publisher: None,
            abstract_text: tag_text(entry, "summary"),
            urls: PaperUrls {
                pdf: Some(format!("https://arxiv.org/pdf/{bare}")),
                html: Some(format!("https://arxiv.org/html/{bare}")),
                landing: Some(format!("https://arxiv.org/abs/{bare}")),
            },
            citation_count: None,
            language: None,
            source: SOURCE,
            raw: None,
        });
        if out.len() >= limit {
            break;
        }
    }
    out
}

/// First `<tag>…</tag>` in `xml`, whitespace collapsed and XML entities
/// decoded: the Atom feed escapes `&`, `<` and `>` (`&lt;0.5MB`).
fn tag_text(xml: &str, tag: &str) -> Option<String> {
    let body = xml
        .split(&format!("<{tag}>"))
        .nth(1)?
        .split(&format!("</{tag}>"))
        .next()?;
    let text = body.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.is_empty() {
        None
    } else {
        Some(decode_entities(&text))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_atom_entry() {
        let xml = r#"<feed>
            <entry>
                <id>http://arxiv.org/abs/1706.03762v7</id>
                <published>2017-06-12T17:57:34Z</published>
                <title>Attention Is All
  You Need</title>
                <summary>The dominant sequence transduction models.</summary>
                <author><name>Ashish Vaswani</name></author>
                <author><name>Noam Shazeer</name></author>
                <arxiv:journal_ref>NeurIPS 2017</arxiv:journal_ref>
                <arxiv:doi>10.48550/arXiv.1706.03762</arxiv:doi>
            </entry>
        </feed>"#;
        let papers = parse_entries(xml, 1);
        assert_eq!(papers.len(), 1);
        let p = &papers[0];
        assert_eq!(p.title, "Attention Is All You Need");
        assert_eq!(p.identifiers.arxiv_id.as_deref(), Some("1706.03762"));
        assert_eq!(p.year, Some(2017));
        assert_eq!(p.venue.as_deref(), Some("NeurIPS 2017"));
        assert_eq!(
            p.abstract_text.as_deref(),
            Some("The dominant sequence transduction models.")
        );
        assert_eq!(p.authors.len(), 2);
        assert!(p.urls.pdf.as_deref().unwrap().contains("/pdf/1706.03762"));
    }

    #[test]
    fn decodes_escaped_characters_in_atom_text() {
        // As export.arxiv.org returns 1602.07360 (SqueezeNet).
        let xml = r#"<feed>
            <entry>
                <id>http://arxiv.org/abs/1602.07360v4</id>
                <published>2016-02-24T20:41:44Z</published>
                <title>SqueezeNet: AlexNet-level accuracy with 50x fewer parameters and
  &lt;0.5MB model size</title>
                <summary>Smaller DNNs &amp; FPGAs: &quot;fewer&quot; parameters</summary>
                <author><name>Forrest N. Iandola</name></author>
            </entry>
        </feed>"#;
        let p = &parse_entries(xml, 1)[0];
        assert_eq!(
            p.title,
            "SqueezeNet: AlexNet-level accuracy with 50x fewer parameters and <0.5MB model size"
        );
        assert_eq!(
            p.abstract_text.as_deref(),
            Some("Smaller DNNs & FPGAs: \"fewer\" parameters")
        );
    }
}
