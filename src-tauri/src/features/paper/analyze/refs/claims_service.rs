//! Tier-2 claim entailment service (#1366): for every in-text claim the
//! references pipeline extracted, read the cited paper's full text
//! (library `PAPER.md` or the tier-1 match's open-access PDF), select the
//! relevant passages and ask the shared System One provider whether the
//! cited work supports the claim. Verdicts persist into the tier-1
//! citation-check sidecar's `claims` section.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::core::decision::SystemOneProvider;
use crate::core::error::AppError;
use agentero_core::features::paper::analyze::refs;
use agentero_core::features::paper::analyze::refs::{
    attached_evidence_rel_path, claim_evidence, extract_claims, quote_is_grounded, top_passages,
    ClaimCandidate, ClaimCheckEntry, ClaimCheckSummary, EvidenceOutcome, EvidenceSource,
};
use agentero_core::features::paper::with_paper_target;
use futures_util::stream::{self, StreamExt};
use tokio_util::sync::CancellationToken;

/// Claims verified concurrently (each is one provider request plus possibly
/// one evidence download; the HTTP pool polices the rest).
const VERIFY_CONCURRENCY: usize = 4;
/// Passages handed to the model per claim.
const PASSAGES_PER_CLAIM: usize = 6;
const REQUEST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);

/// Public entry: run tier 2 for one paper and merge the verdicts into the
/// citation-check sidecar. Requires references to be parsed; tier-1 matched
/// records improve evidence (open-access PDFs) but are not required.
pub async fn check_claims(
    provider: Arc<SystemOneProvider>,
    vault: &Path,
    paper_path: &str,
    cancel_token: &CancellationToken,
    on_progress: impl Fn(usize, usize) + Send + Sync + 'static,
) -> Result<ClaimCheckSummary, AppError> {
    let paper = vault.join(paper_path);
    let identity = with_paper_target(&paper, None, Ok)?;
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
    let matched_by_id: std::collections::HashMap<String, refs::MatchedRecord> = check
        .as_ref()
        .map(|check| {
            check
                .entries
                .iter()
                .filter_map(|e| e.matched.clone().map(|m| (e.citation_id.clone(), m)))
                .collect()
        })
        .unwrap_or_default();

    let claims = extract_claims(vault, paper_path, &cite);
    if claims.is_empty() {
        return Err(AppError::message(
            "no citable claims found in the paper sources (LaTeX \\cite commands or PAPER.md markers)",
        ));
    }
    let citation_by_id: std::collections::HashMap<String, refs::Citation> = cite
        .citations
        .iter()
        .map(|c| (c.id.clone(), c.clone()))
        .collect();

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
            let vault = vault.clone();
            let paper_rel = paper_rel.clone();
            let done = done.clone();
            let on_progress = &on_progress;
            async move {
                let entry = verify_claim(
                    provider,
                    &vault,
                    &paper_rel,
                    claim,
                    citation.as_ref(),
                    matched.as_ref(),
                    cancel_token.clone(),
                )
                .await;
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

async fn verify_claim(
    provider: Arc<SystemOneProvider>,
    vault: &Path,
    paper_path: &str,
    claim: ClaimCandidate,
    citation: Option<&refs::Citation>,
    matched: Option<&refs::MatchedRecord>,
    cancel_token: CancellationToken,
) -> ClaimCheckEntry {
    let mut entry = ClaimCheckEntry {
        claim_id: claim.claim_id.clone(),
        sentence: claim.sentence.clone(),
        citation_id: claim.citation_id.clone(),
        verdict: "error".into(),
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

    // Evidence full text: the library paper's PAPER.md, or the open-access
    // PDF the tier-1 match recorded. A fetch that fails is reported as a
    // failure, not as "the cited paper has no text"; an auth wall is
    // reported as needing access.
    let evidence_outcome = tokio::select! {
        biased;
        _ = cancel_token.cancelled() => return entry,
        outcome = claim_evidence(vault, paper_path, citation, matched) => outcome,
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
        EvidenceOutcome::Failed => {
            entry.verdict = "error".into();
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

    // System One request: one state (claim + cited paper + passages), two
    // questions (verdict choice + verbatim evidence quote).
    let request = serde_json::json!({
        "state": {
            "claim": claim.sentence,
            "cited_paper": {
                "title": cited_title,
                "year": matched.and_then(|m| m.year),
                "venue": matched.and_then(|m| m.venue.clone()),
            },
            "evidence_passages": passages,
        },
        "questions": {
            "verdict": {
                "type": "choice",
                "instructions": "Does the cited paper's evidence passages support the claim attributed to it? Answer 'supported' only when a passage directly states or clearly implies the claim; 'contradicted' when a passage states the opposite; otherwise 'inconclusive'.",
                "criteria": ["contradicted", "inconclusive", "supported"],
            },
            "evidence": {
                "type": "text",
                "instructions": "Quote verbatim the single passage that most directly settles your verdict (one short excerpt, no commentary). Empty string if none.",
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
            let evidence = response
                .pointer("/answers/evidence")
                .and_then(|v| {
                    v.get("text")
                        .or_else(|| v.get("value"))
                        .or_else(|| v.get("answer"))
                        .and_then(|t| t.as_str())
                })
                .map(str::trim)
                .filter(|t| !t.is_empty() && t.chars().count() < 2000)
                .map(str::to_string);
            // A verdict the user cannot find in the cited text is not one they
            // can check: keep the quote only when it really occurs in the
            // passages we handed the model, and fall back to inconclusive.
            let grounded = evidence
                .as_deref()
                .is_some_and(|quote| quote_is_grounded(quote, &passages));
            if !grounded && matches!(entry.verdict.as_str(), "supported" | "contradicted") {
                log::warn!(
                    target: "agentero::paper",
                    "claim {} verdict {} dropped: quoted evidence not found in the cited passages",
                    claim.claim_id,
                    entry.verdict
                );
                entry.verdict = "inconclusive".into();
            }
            entry.evidence = if grounded { evidence } else { None };
            entry.evidence_source = Some(source.as_str().into());
        }
        Err(e) => {
            log::warn!(
                target: "agentero::paper",
                "claim verification request failed for {}: {e}",
                claim.claim_id
            );
            entry.verdict = "error".into();
        }
    }
    entry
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
