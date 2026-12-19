//! Tier-2 claim entailment service (#1366): for every in-text claim the
//! references pipeline extracted, read the cited paper's full text
//! (library `PAPER.md` or the tier-1 match's open-access PDF), select the
//! relevant passages and ask the shared System One provider whether the
//! cited work supports the claim. Verdicts persist into the tier-1
//! citation-check sidecar's `claims` section.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::decision::SystemOneProvider;
use crate::error::AppError;
use crate::features::paper::analyze::refs;
use crate::features::paper::analyze::refs::{
    attached_evidence_rel_path, claim_evidence, extract_claims, quote_is_grounded, top_passages,
    ClaimCandidate, ClaimCheckEntry, ClaimCheckSummary, EvidenceOutcome, EvidenceSource,
};
use crate::features::paper::with_paper_target;
use futures_util::stream::{self, StreamExt};
use tokio::sync::OnceCell;
use tokio_util::sync::CancellationToken;

/// Claims verified concurrently (each is one provider request plus possibly
/// one cached evidence download; the HTTP pool polices the rest).
const VERIFY_CONCURRENCY: usize = 4;
/// Passages handed to the model per claim.
const PASSAGES_PER_CLAIM: usize = 6;
const REQUEST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);

type EvidenceCache = Arc<HashMap<String, Arc<OnceCell<EvidenceOutcome>>>>;

/// Public entry: run tier 2 for one paper and merge the verdicts into the
/// citation-check sidecar. Requires references to be parsed; tier-1 matched
/// records improve evidence (open-access PDFs) but are not required.
///
/// When `force` is false, previously settled verdicts (`supported`,
/// `contradicted`, `inconclusive`) are preserved unless the user attached a
/// new full text for that citation; unsettled verdicts (`no-text`, `paywalled`,
/// `error`) are re-verified.
pub async fn check_claims(
    provider: Arc<SystemOneProvider>,
    vault: &Path,
    paper_path: &str,
    force: bool,
    cancel_token: &CancellationToken,
    on_progress: impl Fn(usize, usize) + Send + Sync + 'static,
) -> Result<ClaimCheckSummary, AppError> {
    let paper = vault.join(paper_path);
    let identity = with_paper_target(&paper, None, Ok)?;
    // Fail fast before downloading dozens of PDFs when the user has not yet
    // configured a System One decision provider API key.
    provider.ensure_configured().map_err(|_| {
        AppError::domain(
            "decision_unconfigured",
            "decision provider API key is not configured",
        )
    })?;
    let cite_sidecar_path = vault
        .join(paper_path)
        .join("source")
        .join(refs::SIDECAR_FILE);
    let Some(cite) = refs::read_sidecar(&cite_sidecar_path) else {
        return Err(AppError::message(
            "references have not been parsed for this paper yet",
        ));
    };
    let check = refs::read_check_sidecar(
        &vault
            .join(paper_path)
            .join("source")
            .join(refs::CHECK_SIDECAR_FILE),
    );
    let matched_by_id: HashMap<String, refs::MatchedRecord> = check
        .as_ref()
        .map(|check| {
            check
                .entries
                .iter()
                .filter_map(|e| e.matched.clone().map(|m| (e.citation_id.clone(), m)))
                .collect()
        })
        .unwrap_or_default();
    let previous_claims: HashMap<(String, String), ClaimCheckEntry> = if force {
        HashMap::new()
    } else {
        check
            .as_ref()
            .map(|c| {
                c.claims
                    .iter()
                    .map(|entry| {
                        (
                            (entry.sentence.clone(), entry.citation_id.clone()),
                            entry.clone(),
                        )
                    })
                    .collect()
            })
            .unwrap_or_default()
    };

    let claims = extract_claims(vault, paper_path, &cite);
    if claims.is_empty() {
        return Err(AppError::message(
            "no citable claims found in the paper sources (LaTeX \\cite commands, PAPER.md, or PDF text)",
        ));
    }
    let citation_by_id: HashMap<String, refs::Citation> = cite
        .citations
        .iter()
        .map(|c| (c.id.clone(), c.clone()))
        .collect();

    // One shared OnceCell per cited reference so a paper cited by multiple
    // claims is downloaded and PDFium-extracted at most once per run.
    let mut cache_map: HashMap<String, Arc<OnceCell<EvidenceOutcome>>> = HashMap::new();
    for claim in &claims {
        cache_map
            .entry(claim.citation_id.clone())
            .or_insert_with(|| Arc::new(OnceCell::new()));
    }
    let evidence_cache: EvidenceCache = Arc::new(cache_map);

    let total = claims.len();
    let done = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let vault: PathBuf = vault.to_path_buf();
    let paper_rel = paper_path.to_string();
    let entries: Vec<ClaimCheckEntry> = stream::iter(claims)
        .map(|claim| {
            let provider = provider.clone();
            let cancel_token = cancel_token.clone();
            let citation = citation_by_id.get(&claim.citation_id).cloned();
            let matched = matched_by_id.get(&claim.citation_id).cloned();
            let evidence_cache = evidence_cache.clone();
            let reused = reusable_previous_claim(
                previous_claims.get(&(claim.sentence.clone(), claim.citation_id.clone())),
                &vault,
                &paper_rel,
                &claim,
            );
            let vault = vault.clone();
            let paper_rel = paper_rel.clone();
            let done = done.clone();
            let on_progress = &on_progress;
            async move {
                let entry = match reused {
                    Some(entry) => entry,
                    None => {
                        verify_claim(
                            provider,
                            &vault,
                            &paper_rel,
                            claim,
                            citation.as_ref(),
                            matched.as_ref(),
                            &evidence_cache,
                            cancel_token.clone(),
                        )
                        .await
                    }
                };
                if !cancel_token.is_cancelled() {
                    let done_now = done.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
                    on_progress(done_now, total);
                }
                entry
            }
        })
        .buffer_unordered(VERIFY_CONCURRENCY)
        .collect()
        .await;

    if cancel_token.is_cancelled() {
        return Err(AppError::domain("cancelled", "claim check cancelled"));
    }

    let summary = summarize_claims(&entries);
    with_paper_target(&paper, Some(&identity), |_| {
        if cancel_token.is_cancelled() {
            return Err(AppError::domain("cancelled", "claim check cancelled"));
        }
        merge_into_sidecar(vault.as_path(), paper_path, entries, &summary)
    })?;
    Ok(summary)
}

fn reusable_previous_claim(
    previous: Option<&ClaimCheckEntry>,
    vault: &Path,
    paper_path: &str,
    claim: &ClaimCandidate,
) -> Option<ClaimCheckEntry> {
    let prev = previous?;
    if !matches!(
        prev.verdict.as_str(),
        "supported" | "contradicted" | "inconclusive"
    ) {
        return None;
    }
    // If the user attached a new full text since the previous run, re-verify
    // against that attachment rather than reusing an older verdict.
    let current_attached = attached_evidence_rel_path(vault, paper_path, &claim.citation_id);
    if current_attached.is_some() && prev.evidence_path != current_attached {
        return None;
    }
    let mut kept = prev.clone();
    kept.claim_id = claim.claim_id.clone();
    Some(kept)
}

#[allow(clippy::too_many_arguments)]
async fn verify_claim(
    provider: Arc<SystemOneProvider>,
    vault: &Path,
    paper_path: &str,
    claim: ClaimCandidate,
    citation: Option<&refs::Citation>,
    matched: Option<&refs::MatchedRecord>,
    evidence_cache: &EvidenceCache,
    cancel_token: CancellationToken,
) -> ClaimCheckEntry {
    let mut entry = ClaimCheckEntry {
        claim_id: claim.claim_id.clone(),
        sentence: claim.sentence.clone(),
        citation_id: claim.citation_id.clone(),
        verdict: "error".into(),
        rationale: None,
        evidence: None,
        evidence_source: None,
        evidence_path: None,
    };
    if cancel_token.is_cancelled() {
        return entry;
    }
    let Some(citation) = citation else {
        return entry;
    };
    let cited_title = citation
        .metadata
        .title
        .clone()
        .or_else(|| matched.map(|m| m.title.clone()))
        .unwrap_or_else(|| citation.raw_key.clone().unwrap_or_default());

    // Fetch / extract each cited paper's full text at most once per run,
    // aborting promptly if the job is cancelled while downloading.
    let evidence_fut = async {
        if let Some(cell) = evidence_cache.get(&citation.id) {
            cell.get_or_init(|| claim_evidence(vault, paper_path, citation, matched))
                .await
                .clone()
        } else {
            claim_evidence(vault, paper_path, citation, matched).await
        }
    };
    let evidence_outcome = tokio::select! {
        biased;
        _ = cancel_token.cancelled() => return entry,
        outcome = evidence_fut => outcome,
    };
    let (text, source) = match evidence_outcome {
        EvidenceOutcome::Text(text, source) => (text, source),
        EvidenceOutcome::NoText => {
            entry.verdict = "no-text".into();
            return entry;
        }
        EvidenceOutcome::Paywalled => {
            entry.verdict = "paywalled".into();
            return entry;
        }
        EvidenceOutcome::Failed(reason) => {
            entry.verdict = "error".into();
            entry.rationale = Some(truncate_error_reason(&reason));
            return entry;
        }
    };
    // A full text the user attached is a file they can open: record where it
    // lives so the panel can jump to the quoted passage inside it.
    if matches!(source, EvidenceSource::Attached) {
        entry.evidence_path = attached_evidence_rel_path(vault, paper_path, &citation.id);
    }
    let passages = top_passages(&claim.sentence, &text, PASSAGES_PER_CLAIM);
    if passages.is_empty() {
        // Nothing in the full text relates to the claim: honest
        // "inconclusive" beats a guess.
        entry.verdict = "inconclusive".into();
        entry.evidence_source = Some(source.as_str().into());
        return entry;
    }

    // System One request: pure closed-set `choice` questions so every System
    // One endpoint (TypeSafe jEV, Cloudflare Clef, vLLM-SR, OpenAI Decisions)
    // evaluates the claim natively without unsupported free-form text outputs.
    // `evidence_index` selects the verbatim passage index directly from
    // `evidence_passages`, guaranteeing 100% grounded provenance.
    let indexed_passages: Vec<serde_json::Value> = passages
        .iter()
        .enumerate()
        .map(|(i, text)| serde_json::json!({ "index": i.to_string(), "text": text }))
        .collect();
    let mut passage_choices: Vec<String> = vec!["none".to_string()];
    for i in 0..passages.len() {
        passage_choices.push(i.to_string());
    }
    let request = serde_json::json!({
        "state": {
            "claim": claim.sentence,
            "cited_paper": {
                "title": cited_title,
                "year": matched.and_then(|m| m.year),
                "venue": matched.and_then(|m| m.venue.clone()),
            },
            "evidence_passages": indexed_passages,
        },
        "questions": {
            "verdict": {
                "type": "choice",
                "instructions": "Evaluate whether the cited paper's evidence_passages substantiate the specific claim attributed to it. Choose 'supported' ONLY when a passage explicitly and directly backs all nontrivial assertions in the claim (including direction, magnitude, and scope). Choose 'contradicted' when a passage states the opposite direction, incompatible numbers, or refutes the claim. Choose 'inconclusive' when the passages are only tangentially related, partially support only part of the claim, or lack enough detail to verify it.",
                "criteria": ["contradicted", "inconclusive", "supported"],
            },
            "evidence_index": {
                "type": "choice",
                "instructions": "Select the index ('0', '1', ...) of the single passage in evidence_passages that most directly settles your verdict, or 'none' if no passage settles it.",
                "criteria": passage_choices,
            }
        }
    });
    let completion = tokio::select! {
        biased;
        _ = cancel_token.cancelled() => return entry,
        response = provider.complete_with_timeout(request, Some(REQUEST_TIMEOUT)) => response,
    };
    match completion {
        Ok(response) => {
            let verdict = response
                .pointer("/answers/verdict/choice")
                .and_then(|v| v.as_str())
                .unwrap_or("inconclusive")
                .to_lowercase();
            let verdict = match verdict.as_str() {
                "supported" | "contradicted" | "inconclusive" => verdict,
                _ => "inconclusive".to_string(),
            };
            entry.verdict = verdict;
            entry.rationale = extract_text_answer(&response, "/answers/rationale", 400);

            // Prefer closed-set passage selection (`evidence_index`), falling
            // back to a verbatim text quote if a custom provider returned one.
            let selected_evidence = extract_indexed_passage(&response, &passages);
            let grounded_evidence = if let Some(passage) = selected_evidence {
                Some(passage)
            } else {
                extract_text_answer(&response, "/answers/evidence", 2000)
                    .filter(|quote| quote_is_grounded(quote, &passages))
            };
            if grounded_evidence.is_none()
                && matches!(entry.verdict.as_str(), "supported" | "contradicted")
            {
                log::warn!(
                    target: "agentero::paper",
                    "claim {} verdict {} dropped: no grounded passage selected",
                    claim.claim_id,
                    entry.verdict
                );
                entry.verdict = "inconclusive".into();
            }
            entry.evidence = grounded_evidence;
            entry.evidence_source = Some(source.as_str().into());
        }
        Err(e) => {
            let msg = e.to_string();
            log::warn!(
                target: "agentero::paper",
                "claim verification request failed for {}: {msg}",
                claim.claim_id
            );
            entry.verdict = "error".into();
            entry.rationale = Some(truncate_error_reason(&msg));
        }
    }
    entry
}

fn extract_indexed_passage(response: &serde_json::Value, passages: &[String]) -> Option<String> {
    let raw = response
        .pointer("/answers/evidence_index/choice")
        .or_else(|| response.pointer("/answers/evidence_index/value"))
        .and_then(|v| v.as_str())
        .map(str::trim)?;
    if raw.eq_ignore_ascii_case("none") || raw.is_empty() {
        return None;
    }
    let idx: usize = raw.parse().ok()?;
    passages.get(idx).cloned()
}

fn truncate_error_reason(message: &str) -> String {
    let cleaned = message.split_whitespace().collect::<Vec<_>>().join(" ");
    if cleaned.chars().count() <= 220 {
        return cleaned;
    }
    let mut truncated: String = cleaned.chars().take(217).collect();
    truncated.push('…');
    truncated
}

fn extract_text_answer(
    response: &serde_json::Value,
    pointer: &str,
    max_chars: usize,
) -> Option<String> {
    response
        .pointer(pointer)
        .and_then(|v| {
            v.get("text")
                .or_else(|| v.get("value"))
                .or_else(|| v.get("answer"))
                .and_then(|t| t.as_str())
        })
        .map(str::trim)
        .filter(|t| !t.is_empty() && t.chars().count() < max_chars)
        .map(str::to_string)
}

fn summarize_claims(entries: &[ClaimCheckEntry]) -> ClaimCheckSummary {
    let mut summary = ClaimCheckSummary {
        total: entries.len(),
        ..Default::default()
    };
    for e in entries {
        match e.verdict.as_str() {
            "supported" => summary.supported += 1,
            "contradicted" => summary.contradicted += 1,
            "inconclusive" => summary.inconclusive += 1,
            "no-text" => summary.no_text += 1,
            "paywalled" => summary.paywalled += 1,
            _ => summary.failed += 1,
        }
    }
    summary
}

/// Merge the claim verdicts into the tier-1 sidecar (read-modify-write so
/// tier-1 entries survive; an empty tier-1 sidecar is created when the
/// reference check has not run yet).
fn merge_into_sidecar(
    vault: &Path,
    paper_path: &str,
    claims: Vec<ClaimCheckEntry>,
    summary: &ClaimCheckSummary,
) -> Result<(), AppError> {
    let path = vault
        .join(paper_path)
        .join("source")
        .join(refs::CHECK_SIDECAR_FILE);
    refs::merge_claims_into_sidecar(&path, claims, summary)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn claim_entry(verdict: &str, evidence_path: Option<&str>) -> ClaimCheckEntry {
        ClaimCheckEntry {
            claim_id: "claim-1".into(),
            sentence: "MAE masks 75% of patches [mae].".into(),
            citation_id: "cite-mae".into(),
            verdict: verdict.into(),
            rationale: Some("Matched.".into()),
            evidence: Some("We mask 75% of patches.".into()),
            evidence_source: Some("library".into()),
            evidence_path: evidence_path.map(str::to_string),
        }
    }

    #[test]
    fn summarize_claims_counts_paywalled_separately_from_failed() {
        let summary = summarize_claims(&[
            claim_entry("supported", None),
            claim_entry("contradicted", None),
            claim_entry("inconclusive", None),
            claim_entry("no-text", None),
            claim_entry("paywalled", None),
            claim_entry("error", None),
        ]);
        assert_eq!(summary.total, 6);
        assert_eq!(summary.supported, 1);
        assert_eq!(summary.contradicted, 1);
        assert_eq!(summary.inconclusive, 1);
        assert_eq!(summary.no_text, 1);
        assert_eq!(summary.paywalled, 1);
        assert_eq!(summary.failed, 1);
    }

    #[test]
    fn reusable_previous_claim_keeps_settled_unless_new_attachment_arrives() {
        let dir = tempfile::tempdir().expect("tempdir");
        let vault = dir.path();
        let candidate = ClaimCandidate {
            claim_id: "claim-7".into(),
            sentence: "MAE masks 75% of patches [mae].".into(),
            citation_id: "cite-mae".into(),
        };

        // Settled verdict without new attachment is reused with updated id.
        let prev = claim_entry("supported", None);
        let reused =
            reusable_previous_claim(Some(&prev), vault, "papers/demo", &candidate).expect("reuse");
        assert_eq!(reused.claim_id, "claim-7");

        // Unsettled verdicts are never reused on incremental retry.
        for verdict in ["paywalled", "no-text", "error"] {
            let unsettled = claim_entry(verdict, None);
            assert!(
                reusable_previous_claim(Some(&unsettled), vault, "papers/demo", &candidate)
                    .is_none()
            );
        }

        // Attaching a new full text invalidates an older verdict for that citation.
        let src = vault.join("attached.md");
        std::fs::write(&src, "x".repeat(600)).expect("write src");
        refs::attach_claim_evidence(vault, "papers/demo", "cite-mae", &src).expect("attach");
        assert!(reusable_previous_claim(Some(&prev), vault, "papers/demo", &candidate).is_none());
    }

    #[test]
    fn extract_text_answer_reads_supported_shapes_and_drops_oversized() {
        let resp = json!({
            "answers": {
                "rationale": { "text": "  Directly supported by Table 1.  " },
                "evidence": { "value": "Table 1 shows a 75% masking ratio." },
                "empty": { "answer": "   " }
            }
        });
        assert_eq!(
            extract_text_answer(&resp, "/answers/rationale", 400).as_deref(),
            Some("Directly supported by Table 1.")
        );
        assert_eq!(
            extract_text_answer(&resp, "/answers/evidence", 2000).as_deref(),
            Some("Table 1 shows a 75% masking ratio.")
        );
        assert_eq!(extract_text_answer(&resp, "/answers/empty", 400), None);
    }

    #[test]
    fn extract_indexed_passage_resolves_choice_and_ignores_none_or_oob() {
        let passages = vec!["First passage.".into(), "Second passage.".into()];
        let hit = json!({ "answers": { "evidence_index": { "choice": "1" } } });
        assert_eq!(
            extract_indexed_passage(&hit, &passages).as_deref(),
            Some("Second passage.")
        );
        let none = json!({ "answers": { "evidence_index": { "choice": "none" } } });
        assert_eq!(extract_indexed_passage(&none, &passages), None);
        let oob = json!({ "answers": { "evidence_index": { "choice": "9" } } });
        assert_eq!(extract_indexed_passage(&oob, &passages), None);
    }
}
