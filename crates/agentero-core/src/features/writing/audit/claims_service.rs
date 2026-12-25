//! Tier-2 claim entailment service (#1366, writing side): for every in-text
//! claim extracted from the user's LaTeX manuscript, read the cited work's full
//! text (attached file, library `PAPER.md` / PDF, or open-access PDF), select
//! the most relevant passages, and ask the shared System One provider whether
//! the cited work supports the claim. Verdicts merge into
//! `{vault}/.agentero/writing-audit/<key>/citation-audit.json` under the
//! per-target advisory lock.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;

use futures_util::stream::{self, StreamExt};
use tokio::sync::OnceCell;
use tokio_util::sync::CancellationToken;

use crate::decision::SystemOneProvider;
use crate::error::AppError;
use crate::features::paper::analyze::refs;

use super::check::{
    merge_claims_into_sidecar, read_check_sidecar, ClaimCheckEntry, ClaimCheckSummary,
    MatchedRecord,
};
use super::claims::{
    attached_evidence_fingerprint, attached_evidence_rel_path, claim_evidence,
    extract_claims_for_project, quote_is_grounded, top_passages, ClaimCandidate, EvidenceOutcome,
    EvidenceSource,
};
use super::source::AuditProject;

const VERIFY_CONCURRENCY: usize = 4;
const PASSAGES_PER_CLAIM: usize = 6;
const REQUEST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);

type EvidenceCache = Arc<HashMap<String, Arc<OnceCell<EvidenceOutcome>>>>;

/// Run tier 2 for a writing manuscript and merge verdicts into the target's
/// `citation-audit.json`. When `force` is false, settled verdicts (`supported`,
/// `contradicted`, `inconclusive`) are reused unless the attached full text
/// changed; unsettled verdicts (`no-text`, `paywalled`, `error`) are retried.
pub async fn check_claims(
    provider: Arc<SystemOneProvider>,
    vault: &Path,
    target_rel: &str,
    force: bool,
    cancel_token: &CancellationToken,
    on_progress: impl Fn(usize, usize) + Send + Sync + 'static,
) -> Result<ClaimCheckSummary, AppError> {
    let project = AuditProject::resolve(vault, target_rel)?;
    if project.standalone_bib {
        return Err(AppError::domain(
            "standalone_bib",
            "Open a .tex manuscript to verify in-text claims.",
        ));
    }
    provider.ensure_configured().map_err(|_| {
        AppError::domain(
            "decision_unconfigured",
            "decision provider API key is not configured",
        )
    })?;

    let cite = project.cite_sidecar();
    if cite.citations.is_empty() {
        return Err(AppError::message(
            "no bibliography entries found in this writing project",
        ));
    }

    let sidecar_path = project.sidecar_path();
    let check = read_check_sidecar(&sidecar_path);
    let matched_by_id: HashMap<String, MatchedRecord> = check
        .as_ref()
        .map(|c| {
            c.entries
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

    let claims = extract_claims_for_project(&project, &cite);
    if claims.is_empty() {
        return Err(AppError::message(
            "no citable claims found in this manuscript's .tex files",
        ));
    }

    let citation_by_id: HashMap<String, refs::Citation> = cite
        .citations
        .iter()
        .map(|c| (c.id.clone(), c.clone()))
        .collect();

    let mut cache_map: HashMap<String, Arc<OnceCell<EvidenceOutcome>>> = HashMap::new();
    for claim in &claims {
        cache_map
            .entry(claim.citation_id.clone())
            .or_insert_with(|| Arc::new(OnceCell::new()));
    }
    let evidence_cache: EvidenceCache = Arc::new(cache_map);

    let total = claims.len();
    let done = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let project_arc = Arc::new(project);
    let entries: Vec<ClaimCheckEntry> = stream::iter(claims)
        .map(|claim| {
            let provider = provider.clone();
            let cancel_token = cancel_token.clone();
            let citation = citation_by_id.get(&claim.citation_id).cloned();
            let matched = matched_by_id.get(&claim.citation_id).cloned();
            let evidence_cache = evidence_cache.clone();
            let reused = reusable_previous_claim(
                previous_claims.get(&(claim.sentence.clone(), claim.citation_id.clone())),
                &project_arc,
                &claim,
            );
            let project_arc = project_arc.clone();
            let done = done.clone();
            let on_progress = &on_progress;
            async move {
                let entry = match reused {
                    Some(entry) => entry,
                    None => {
                        verify_claim(
                            provider,
                            &project_arc,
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
    let _lock = project_arc.lock()?;
    if cancel_token.is_cancelled() {
        return Err(AppError::domain("cancelled", "claim check cancelled"));
    }
    merge_claims_into_sidecar(&sidecar_path, entries, &summary)?;
    Ok(summary)
}

fn reusable_previous_claim(
    previous: Option<&ClaimCheckEntry>,
    project: &AuditProject,
    claim: &ClaimCandidate,
) -> Option<ClaimCheckEntry> {
    let prev = previous?;
    if !matches!(
        prev.verdict.as_str(),
        "supported" | "contradicted" | "inconclusive"
    ) {
        return None;
    }
    // If an attachment exists now and either its path or content fingerprint
    // changed since `prev` was produced, re-verify against the new attachment.
    let current_attached = attached_evidence_rel_path(project, &claim.citation_id);
    let current_fp = attached_evidence_fingerprint(project, &claim.citation_id);
    if current_attached.is_some()
        && (prev.evidence_path != current_attached || prev.evidence_fingerprint != current_fp)
    {
        return None;
    }
    let mut kept = prev.clone();
    kept.claim_id = claim.claim_id.clone();
    kept.path = claim.path.clone();
    kept.line = claim.line;
    Some(kept)
}

async fn verify_claim(
    provider: Arc<SystemOneProvider>,
    project: &AuditProject,
    claim: ClaimCandidate,
    citation: Option<&refs::Citation>,
    matched: Option<&MatchedRecord>,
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
        evidence_fingerprint: None,
        path: claim.path.clone(),
        line: claim.line,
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

    let evidence_fut = async {
        if let Some(cell) = evidence_cache.get(&citation.id) {
            cell.get_or_init(|| claim_evidence(project, citation, matched))
                .await
                .clone()
        } else {
            claim_evidence(project, citation, matched).await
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
    if matches!(source, EvidenceSource::Attached) {
        entry.evidence_path = attached_evidence_rel_path(project, &citation.id);
        entry.evidence_fingerprint = attached_evidence_fingerprint(project, &citation.id);
    }
    let passages = top_passages(&claim.sentence, &text, PASSAGES_PER_CLAIM);
    if passages.is_empty() {
        entry.verdict = "inconclusive".into();
        entry.evidence_source = Some(source.as_str().into());
        return entry;
    }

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
                    target: "agentero::writing",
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
                target: "agentero::writing",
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::features::writing::audit::attach_claim_evidence;

    fn claim_entry(
        verdict: &str,
        evidence_path: Option<&str>,
        evidence_fingerprint: Option<&str>,
    ) -> ClaimCheckEntry {
        ClaimCheckEntry {
            claim_id: "claim-1".into(),
            sentence: "MAE masks 75% of patches [mae].".into(),
            citation_id: "cite-mae".into(),
            verdict: verdict.into(),
            rationale: Some("Matched.".into()),
            evidence: Some("We mask 75% of patches.".into()),
            evidence_source: Some("library".into()),
            evidence_path: evidence_path.map(str::to_string),
            evidence_fingerprint: evidence_fingerprint.map(str::to_string),
            path: "thesis/demo/main.tex".into(),
            line: 5,
        }
    }

    #[test]
    fn summarize_claims_counts_paywalled_separately_from_failed() {
        let summary = summarize_claims(&[
            claim_entry("supported", None, None),
            claim_entry("contradicted", None, None),
            claim_entry("inconclusive", None, None),
            claim_entry("no-text", None, None),
            claim_entry("paywalled", None, None),
            claim_entry("error", None, None),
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
    fn reusable_previous_claim_invalidates_on_same_extension_attachment_replacement() {
        let dir = tempfile::tempdir().unwrap();
        let vault = dir.path();
        std::fs::create_dir_all(vault.join("thesis/demo")).unwrap();
        std::fs::write(
            vault.join("thesis/demo/main.tex"),
            "\\documentclass{article}\n",
        )
        .unwrap();
        let project = AuditProject::resolve(vault, "thesis/demo/main.tex").unwrap();

        let src1 = vault.join("v1.txt");
        let src2 = vault.join("v2.txt");
        std::fs::write(&src1, "a".repeat(600)).unwrap();
        std::fs::write(&src2, "b".repeat(900)).unwrap();

        attach_claim_evidence(vault, "thesis/demo/main.tex", "cite-mae", &src1).unwrap();
        let rel1 = attached_evidence_rel_path(&project, "cite-mae").unwrap();
        let fp1 = attached_evidence_fingerprint(&project, "cite-mae").unwrap();

        let candidate = ClaimCandidate {
            claim_id: "claim-7".into(),
            sentence: "MAE masks 75% of patches [mae].".into(),
            citation_id: "cite-mae".into(),
            path: "thesis/demo/main.tex".into(),
            line: 19,
        };
        let prev = claim_entry("supported", Some(&rel1), Some(&fp1));
        let reused = reusable_previous_claim(Some(&prev), &project, &candidate).unwrap();
        assert_eq!(reused.claim_id, "claim-7");
        assert_eq!(reused.line, 19);

        // Replacing `cite-mae.txt` with a different `.txt` keeps the same path
        // but changes the fingerprint, forcing re-verification.
        attach_claim_evidence(vault, "thesis/demo/main.tex", "cite-mae", &src2).unwrap();
        assert!(reusable_previous_claim(Some(&prev), &project, &candidate).is_none());
    }
}
