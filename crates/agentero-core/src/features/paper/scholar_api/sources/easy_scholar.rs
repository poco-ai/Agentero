//! EasyScholar journal/venue metrics source.

use async_trait::async_trait;
use serde_json::Value;
use std::collections::HashMap;

use crate::features::paper::catalog::papers::PaperTag;
use crate::features::scholar_api::client;
use crate::features::scholar_api::traits::VenueMetricsSource;
use crate::features::scholar_api::{ApiError, VenueIdentifiers, VenueMetrics, VenueRank};

/// Namespace for EasyScholar-derived metrics. Host-owned: the renderer never
/// writes these tags.
pub const EASY_SCHOLAR_TAG_PREFIX: &str = "#easyscholar:";
const EASY_SCHOLAR_JOURNAL_PREFIX: &str = "#easyscholar:journal=";
const EASY_SCHOLAR_IF_COLOR: &str = "green";
const EASY_SCHOLAR_OTHER_COLOR: &str = "blue";
/// Marker stored in `VenueRank.category` for entries selected in the user's
/// EasyScholar console (`data.officialRank.select`).
const EASY_SCHOLAR_SELECT_CATEGORY: &str = "select";

/// EasyScholar metrics source.
#[derive(Debug, Clone)]
pub struct EasyScholarApi {
    pub secret_key: String,
}

impl EasyScholarApi {
    pub const ENDPOINT: &str = "https://easyscholar.cc/open/getPublicationRank";

    pub fn new(secret_key: impl Into<String>) -> Self {
        Self {
            secret_key: secret_key.into(),
        }
    }

    /// Fetch the raw EasyScholar response for a publication name.
    /// This is exposed so the frontend can keep consuming the original
    /// `officialRank.all` JSON shape while the parsing logic lives here.
    pub async fn fetch_raw(&self, venue: &str) -> Result<Value, ApiError> {
        let url = format!(
            "{}?secretKey={}&publicationName={}",
            Self::ENDPOINT,
            urlencoding::encode(&self.secret_key),
            urlencoding::encode(venue.trim())
        );
        client::get_json_with_timeout(&url, client::DEFAULT_TIMEOUT).await
    }
}

#[async_trait]
impl VenueMetricsSource for EasyScholarApi {
    fn name(&self) -> &'static str {
        "easyscholar"
    }

    fn supports(&self, venue: &str, _identifiers: &VenueIdentifiers) -> bool {
        !venue.trim().is_empty() && !self.secret_key.trim().is_empty()
    }

    async fn fetch_metrics(
        &self,
        venue: &str,
        identifiers: &VenueIdentifiers,
    ) -> Result<VenueMetrics, ApiError> {
        let value = self.fetch_raw(venue).await?;
        parse_response(venue, identifiers, &value)
    }
}

fn parse_response(
    venue: &str,
    _identifiers: &VenueIdentifiers,
    value: &Value,
) -> Result<VenueMetrics, ApiError> {
    let code = value.get("code").and_then(|v| v.as_i64()).unwrap_or(0);
    if code != 200 {
        return Err(ApiError::Other(format!(
            "easyscholar API returned code {code}"
        )));
    }

    let all = value
        .pointer("/data/officialRank/all")
        .and_then(|v| v.as_object());
    let select = value
        .pointer("/data/officialRank/select")
        .and_then(|v| v.as_object());
    if all.is_none() && select.is_none() {
        return Err(ApiError::Parse("missing officialRank.all".to_string()));
    }

    let mut by_key: HashMap<String, VenueRank> = HashMap::new();
    if let Some(map) = all {
        for (system, value) in map {
            let key = system.trim();
            if key.is_empty() || is_numeric_metric(key) {
                continue;
            }
            let Some(value_str) = parse_rank_value(value) else {
                continue;
            };
            by_key.insert(
                key.to_ascii_lowercase(),
                VenueRank {
                    system: key.to_string(),
                    value: value_str,
                    category: None,
                },
            );
        }
    }
    if let Some(map) = select {
        for (system, value) in map {
            let key = system.trim();
            if key.is_empty() || is_numeric_metric(key) {
                continue;
            }
            let Some(value_str) = parse_rank_value(value).filter(|s| !s.is_empty()) else {
                continue;
            };
            let lookup = key.to_ascii_lowercase();
            by_key
                .entry(lookup)
                .and_modify(|entry| {
                    entry.value = value_str.clone();
                    entry.category = Some(EASY_SCHOLAR_SELECT_CATEGORY.to_string());
                })
                .or_insert_with(|| VenueRank {
                    system: key.to_string(),
                    value: value_str,
                    category: Some(EASY_SCHOLAR_SELECT_CATEGORY.to_string()),
                });
        }
    }

    let mut ranks: Vec<VenueRank> = by_key.into_values().collect();
    // Sort by system so tag projection is stable regardless of JSON key order
    // or serde_json's `preserve_order` feature unification.
    ranks.sort_by(|a, b| a.system.cmp(&b.system));

    Ok(VenueMetrics {
        venue_name: venue.to_string(),
        identifiers: VenueIdentifiers::default(),
        impact_factor: find_numeric_metric(all, select, "sciif"),
        impact_factor_5yr: find_numeric_metric(all, select, "sciif5"),
        jci: find_numeric_metric(all, select, "jci"),
        h_index: None,
        i10_index: None,
        two_year_mean_citedness: None,
        total_works: None,
        total_citations: None,
        ranks,
        source: "easyscholar",
        source_detail: None,
    })
}

fn is_numeric_metric(system: &str) -> bool {
    matches!(
        system.to_ascii_lowercase().as_str(),
        "sciif" | "sciif5" | "jci"
    )
}

fn find_numeric_metric(
    all: Option<&serde_json::Map<String, Value>>,
    select: Option<&serde_json::Map<String, Value>>,
    target: &str,
) -> Option<f64> {
    let from_map = |map: Option<&serde_json::Map<String, Value>>| {
        map?.iter()
            .find(|(k, _)| k.trim().eq_ignore_ascii_case(target))
            .and_then(|(_, v)| parse_f64(v))
    };
    from_map(all).or_else(|| from_map(select))
}

fn parse_rank_value(value: &Value) -> Option<String> {
    match value {
        Value::String(s) => Some(s.trim().to_string()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

fn parse_f64(value: &Value) -> Option<f64> {
    let parsed = match value {
        Value::String(s) => s.trim().parse::<f64>().ok()?,
        Value::Number(n) => n.as_f64()?,
        _ => return None,
    };
    parsed.is_finite().then_some(parsed)
}

pub fn is_easyscholar_tag(name: &str) -> bool {
    name.trim()
        .to_ascii_lowercase()
        .starts_with(EASY_SCHOLAR_TAG_PREFIX)
}

fn is_easyscholar_journal_tag(name: &str) -> bool {
    name.trim()
        .to_ascii_lowercase()
        .starts_with(EASY_SCHOLAR_JOURNAL_PREFIX)
}

/// Drop the retired `journal=` projection; `publication` carries the name now.
pub fn strip_easyscholar_journal_tags(tags: &[PaperTag]) -> Vec<PaperTag> {
    tags.iter()
        .filter(|tag| !is_easyscholar_journal_tag(&tag.name))
        .cloned()
        .collect()
}

/// Drop all EasyScholar metrics (used when a paper no longer has a real venue).
pub fn strip_easyscholar_tags(tags: &[PaperTag]) -> Vec<PaperTag> {
    tags.iter()
        .filter(|tag| !is_easyscholar_tag(&tag.name))
        .cloned()
        .collect()
}

fn core_rank_label(system: &str) -> Option<&'static str> {
    match system.to_ascii_lowercase().as_str() {
        "sci" => Some("SCI"),
        "ssci" => Some("SSCI"),
        "eii" => Some("EI检索"),
        "cssci" => Some("CSSCI"),
        "pku" => Some("北大中文核心"),
        "ccf" => Some("CCF"),
        "fms" => Some("FMS"),
        "utd24" => Some("UTD24"),
        "sciup" => Some("中科院升级版"),
        "sciupsmall" => Some("中科院小类"),
        "sciuptop" => Some("中科院Top"),
        "scibase" => Some("中科院基础版"),
        "sciwarn" => Some("中科院预警"),
        "ahci" => Some("A&HCI"),
        "esci" => Some("ESCI"),
        "cscd" => Some("CSCD"),
        "ft50" => Some("FT50"),
        "ajg" => Some("AJG"),
        "abdc" => Some("ABDC"),
        _ => None,
    }
}

fn sanitize_label(raw: &str) -> Option<String> {
    let cleaned = raw.trim().replace('=', "-");
    (!cleaned.is_empty()).then_some(cleaned)
}

fn rank_label(rank: &VenueRank) -> Option<String> {
    if let Some(core) = core_rank_label(&rank.system) {
        return Some(core.to_string());
    }
    if rank.category.as_deref() == Some(EASY_SCHOLAR_SELECT_CATEGORY) {
        return sanitize_label(&rank.system);
    }
    None
}

fn number_text(value: f64) -> String {
    if value.fract() == 0.0 {
        format!("{value:.0}")
    } else {
        value.to_string()
    }
}

fn push_tag(tags: &mut Vec<PaperTag>, name: String, color: &str) {
    if tags.iter().any(|tag| tag.name.eq_ignore_ascii_case(&name)) {
        return;
    }
    tags.push(PaperTag {
        name,
        color: Some(color.to_string()),
    });
}

/// Build the metrics tag projection from parsed EasyScholar data.
/// The venue name is intentionally not emitted: `publication` is authoritative.
pub fn tags_from_metrics(metrics: &VenueMetrics) -> Vec<PaperTag> {
    let mut tags = Vec::new();
    if let Some(value) = metrics.impact_factor {
        push_tag(
            &mut tags,
            format!("{EASY_SCHOLAR_TAG_PREFIX}if={}", number_text(value)),
            EASY_SCHOLAR_IF_COLOR,
        );
    }
    if let Some(value) = metrics.impact_factor_5yr {
        push_tag(
            &mut tags,
            format!("{EASY_SCHOLAR_TAG_PREFIX}if5={}", number_text(value)),
            EASY_SCHOLAR_IF_COLOR,
        );
    }
    if let Some(value) = metrics.jci {
        push_tag(
            &mut tags,
            format!("{EASY_SCHOLAR_TAG_PREFIX}jci={}", number_text(value)),
            EASY_SCHOLAR_OTHER_COLOR,
        );
    }
    for rank in &metrics.ranks {
        let Some(label) = rank_label(rank) else {
            continue;
        };
        let value = rank.value.trim();
        let name = if value.is_empty() || value.eq_ignore_ascii_case(&label) {
            format!("{EASY_SCHOLAR_TAG_PREFIX}rank={label}")
        } else {
            format!("{EASY_SCHOLAR_TAG_PREFIX}rank={label}={value}")
        };
        push_tag(&mut tags, name, EASY_SCHOLAR_OTHER_COLOR);
    }
    tags
}

/// Replace the EasyScholar namespace, preserving colors the user gave to
/// same-named tags (including an explicit no-color state).
pub fn merge_easyscholar_tags(existing: &[PaperTag], generated: &[PaperTag]) -> Vec<PaperTag> {
    let mut colors: HashMap<String, Option<String>> = HashMap::new();
    for tag in existing.iter().filter(|tag| is_easyscholar_tag(&tag.name)) {
        colors
            .entry(tag.name.to_ascii_lowercase())
            .or_insert_with(|| tag.color.clone());
    }
    let mut out = strip_easyscholar_tags(existing);
    for tag in generated {
        let mut tag = tag.clone();
        if let Some(color) = colors.get(&tag.name.to_ascii_lowercase()) {
            tag.color = color.clone();
        }
        out.push(tag);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::features::scholar_api::VenueRank;

    fn metrics() -> VenueMetrics {
        VenueMetrics {
            venue_name: "CVPR".into(),
            identifiers: VenueIdentifiers::default(),
            impact_factor: Some(25.6),
            impact_factor_5yr: Some(30.0),
            jci: None,
            h_index: None,
            i10_index: None,
            two_year_mean_citedness: None,
            total_works: None,
            total_citations: None,
            ranks: vec![VenueRank {
                system: "ccf".into(),
                value: "A".into(),
                category: None,
            }],
            source: "easyscholar",
            source_detail: None,
        }
    }

    #[test]
    fn metrics_tags_drop_journal_and_use_semantic_colors() {
        let tags = tags_from_metrics(&metrics());
        assert_eq!(
            tags,
            vec![
                PaperTag {
                    name: "#easyscholar:if=25.6".into(),
                    color: Some("green".into()),
                },
                PaperTag {
                    name: "#easyscholar:if5=30".into(),
                    color: Some("green".into()),
                },
                PaperTag {
                    name: "#easyscholar:rank=CCF=A".into(),
                    color: Some("blue".into()),
                },
            ]
        );
        assert!(tags.iter().all(|tag| !tag.name.contains("journal=")));
    }

    #[test]
    fn business_rankings_survive_response_to_tag_projection() {
        let response = serde_json::json!({
            "code": 200,
            "data": { "officialRank": { "all": {
                "fms": "A(T1)",
                "utd24": "UTD24",
                "sciif": "4.2",
                "ccf": "A",
                "unrecognized": "A"
            } } }
        });
        let metrics = parse_response(
            "Management Science",
            &VenueIdentifiers::default(),
            &response,
        )
        .unwrap();
        let tags = tags_from_metrics(&metrics);
        assert_eq!(
            tags.iter().map(|tag| tag.name.as_str()).collect::<Vec<_>>(),
            vec![
                "#easyscholar:if=4.2",
                "#easyscholar:rank=CCF=A",
                "#easyscholar:rank=FMS=A(T1)",
                "#easyscholar:rank=UTD24",
            ]
        );
        assert!(tags[1..]
            .iter()
            .all(|tag| tag.color.as_deref() == Some("blue")));
    }

    #[test]
    fn merge_replaces_namespace_and_keeps_same_name_color() {
        let existing = vec![
            PaperTag::new("nlp"),
            PaperTag {
                name: "#easyscholar:if=25.6".into(),
                color: Some("red".into()),
            },
            PaperTag::new("#easyscholar:journal=CVPR"),
            PaperTag::new("#easyscholar:rank=CCF=B"),
        ];
        let merged = merge_easyscholar_tags(&existing, &tags_from_metrics(&metrics()));
        assert!(merged.iter().any(|tag| tag.name == "nlp"));
        assert!(merged
            .iter()
            .all(|tag| !tag.name.starts_with("#easyscholar:journal=")));
        assert!(merged
            .iter()
            .any(|tag| tag.name == "#easyscholar:if=25.6" && tag.color.as_deref() == Some("red")));
        // Old rank data is replaced, not merged.
        assert!(!merged
            .iter()
            .any(|tag| tag.name == "#easyscholar:rank=CCF=B"));
    }

    #[test]
    fn journal_cleanup_preserves_metric_tags() {
        let tags = vec![
            PaperTag::new("#easyscholar:journal=CVPR"),
            PaperTag::new("#easyscholar:if=25.6"),
            PaperTag::new("nlp"),
        ];
        assert_eq!(
            strip_easyscholar_journal_tags(&tags),
            vec![PaperTag::new("#easyscholar:if=25.6"), PaperTag::new("nlp")]
        );
    }

    #[test]
    fn official_rank_select_passes_through_extra_fields_and_keeps_core_deduped() {
        let response = serde_json::json!({
            "code": 200,
            "data": { "officialRank": {
                "all": {
                    "sciif": "4.2",
                    "ccf": "A",
                    "sciUp": "旧值",
                    "unrecognized": "A"
                },
                "select": {
                    "sciif": "4.2",
                    "sciif5": "5.1",
                    "ccf": "A",
                    "sciUp": "计算机科学1区",
                    "ft50": "FT50",
                    "swjtu": "A++",
                    "weird=key": "T1",
                    "empty": "   ",
                    "nullish": null,
                    "  ": "ignored"
                }
            } }
        });
        let metrics = parse_response(
            "Management Science",
            &VenueIdentifiers::default(),
            &response,
        )
        .unwrap();
        let tags = tags_from_metrics(&metrics);
        assert_eq!(
            tags.iter().map(|tag| tag.name.as_str()).collect::<Vec<_>>(),
            vec![
                "#easyscholar:if=4.2",
                "#easyscholar:if5=5.1",
                "#easyscholar:rank=CCF=A",
                "#easyscholar:rank=FT50",
                "#easyscholar:rank=中科院升级版=计算机科学1区",
                "#easyscholar:rank=swjtu=A++",
                "#easyscholar:rank=weird-key=T1",
            ]
        );
    }

    #[test]
    fn extended_builtin_rankings_survive_from_all_without_select() {
        let response = serde_json::json!({
            "code": 200,
            "data": { "officialRank": { "all": {
                "sciUp": "计算机科学1区",
                "sciUpTop": "TOP",
                "sciwarn": "低",
                "ahci": "A&HCI",
                "esci": "ESCI",
                "cscd": "CSCD",
                "ft50": "FT50",
                "ajg": "4*",
                "abdc": "A*",
                "unrecognized": "X"
            } } }
        });
        let metrics = parse_response("Example Journal", &VenueIdentifiers::default(), &response)
            .unwrap();
        let tags = tags_from_metrics(&metrics);
        assert_eq!(
            tags.iter().map(|tag| tag.name.as_str()).collect::<Vec<_>>(),
            vec![
                "#easyscholar:rank=ABDC=A*",
                "#easyscholar:rank=A&HCI",
                "#easyscholar:rank=AJG=4*",
                "#easyscholar:rank=CSCD",
                "#easyscholar:rank=ESCI",
                "#easyscholar:rank=FT50",
                "#easyscholar:rank=中科院升级版=计算机科学1区",
                "#easyscholar:rank=中科院Top=TOP",
                "#easyscholar:rank=中科院预警=低",
            ]
        );
    }

    #[test]
    fn select_only_payload_is_accepted() {
        let response = serde_json::json!({
            "code": 200,
            "data": { "officialRank": {
                "select": {
                    "jci": "1.8",
                    "ajg": "4*"
                }
            } }
        });
        let metrics = parse_response("Academy", &VenueIdentifiers::default(), &response).unwrap();
        let tags = tags_from_metrics(&metrics);
        assert_eq!(
            tags.iter().map(|tag| tag.name.as_str()).collect::<Vec<_>>(),
            vec!["#easyscholar:jci=1.8", "#easyscholar:rank=AJG=4*"]
        );
    }
}
