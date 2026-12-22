//! Baseline for tier-1 citation verdicts against a labeled sample.
//!
//! Ignored by default because every reference is resolved against the live
//! Semantic Scholar / Crossref / OpenAlex APIs:
//!
//! ```text
//! cargo test -p agentero-core --test citation_eval -- --ignored --nocapture
//! ```
//!
//! The sample mixes real references, real references with one wrong
//! attribute, and fabricated ones. Labels state what a careful reader would
//! call the reference, so a mismatch is either a checker error or a stale
//! label — both are worth seeing before tuning thresholds.
//!
//! Baseline measured on 2026-12-18 against the live APIs: every settled
//! sample matches its label (18/18 and 21/21 on two runs), fabricated recall
//! 1.00. How many of the 24 settle depends on how hard the databases throttle
//! that minute — 3 to 8 lookups ended as retryable failures — so unsettled
//! lookups are reported, not scored.
//!
//! The same sample scored 17/24 exact with fabricated recall 0.50 before a
//! throttled identifier lookup stopped falling back to a same-titled record
//! by another author, and before the duplicate Semantic Scholar title search
//! went away.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use agentero_core::features::paper::analyze::refs::{
    check_citations, CheckHooks, Citation, CitationMeta, CiteSidecar, CiteSource, SIDECAR_FILE,
};

struct Sample {
    id: &'static str,
    /// What a careful reader would call this reference.
    expected: &'static str,
    title: &'static str,
    authors: &'static [&'static str],
    year: i32,
    venue: &'static str,
    arxiv: Option<&'static str>,
}

const fn verified(
    id: &'static str,
    title: &'static str,
    authors: &'static [&'static str],
    year: i32,
    venue: &'static str,
    arxiv: &'static str,
) -> Sample {
    Sample {
        id,
        expected: "verified",
        title,
        authors,
        year,
        venue,
        arxiv: Some(arxiv),
    }
}

/// A real reference that carries no identifier: only a title search can find it.
const fn verified_by_title(
    id: &'static str,
    title: &'static str,
    authors: &'static [&'static str],
    year: i32,
    venue: &'static str,
) -> Sample {
    Sample {
        id,
        expected: "verified",
        title,
        authors,
        year,
        venue,
        arxiv: None,
    }
}

const fn drifted(
    id: &'static str,
    title: &'static str,
    authors: &'static [&'static str],
    year: i32,
    venue: &'static str,
    arxiv: &'static str,
) -> Sample {
    Sample {
        id,
        expected: "minor",
        title,
        authors,
        year,
        venue,
        arxiv: Some(arxiv),
    }
}

const fn fabricated(
    id: &'static str,
    title: &'static str,
    authors: &'static [&'static str],
    year: i32,
    venue: &'static str,
) -> Sample {
    Sample {
        id,
        expected: "major",
        title,
        authors,
        year,
        venue,
        arxiv: None,
    }
}

/// Real references, cited correctly.
const REAL: &[Sample] = &[
    verified(
        "vaswani2017",
        "Attention Is All You Need",
        &["Ashish Vaswani", "Noam Shazeer"],
        2017,
        "NeurIPS",
        "1706.03762",
    ),
    verified(
        "he2016",
        "Deep Residual Learning for Image Recognition",
        &["Kaiming He", "Xiangyu Zhang"],
        2016,
        "CVPR",
        "1512.03385",
    ),
    verified(
        "devlin2019",
        "BERT: Pre-training of Deep Bidirectional Transformers for Language Understanding",
        &["Jacob Devlin", "Ming-Wei Chang"],
        2019,
        "NAACL",
        "1810.04805",
    ),
    verified(
        "brown2020",
        "Language Models are Few-Shot Learners",
        &["Tom B. Brown", "Benjamin Mann"],
        2020,
        "NeurIPS",
        "2005.14165",
    ),
    verified(
        "dosovitskiy2021",
        "An Image is Worth 16x16 Words: Transformers for Image Recognition at Scale",
        &["Alexey Dosovitskiy", "Lucas Beyer"],
        2021,
        "ICLR",
        "2010.11929",
    ),
    verified(
        "radford2021",
        "Learning Transferable Visual Models From Natural Language Supervision",
        &["Alec Radford", "Jong Wook Kim"],
        2021,
        "ICML",
        "2103.00020",
    ),
    verified(
        "kingma2015",
        "Adam: A Method for Stochastic Optimization",
        &["Diederik P. Kingma", "Jimmy Ba"],
        2015,
        "ICLR",
        "1412.6980",
    ),
    verified(
        "russakovsky2015",
        "ImageNet Large Scale Visual Recognition Challenge",
        &["Olga Russakovsky", "Jia Deng"],
        2015,
        "International Journal of Computer Vision",
        "1409.0575",
    ),
    verified(
        "ba2016",
        "Layer Normalization",
        &["Jimmy Lei Ba", "Jamie Ryan Kiros"],
        2016,
        "arXiv",
        "1607.06450",
    ),
    verified(
        "sutskever2014",
        "Sequence to Sequence Learning with Neural Networks",
        &["Ilya Sutskever", "Oriol Vinyals"],
        2014,
        "NeurIPS",
        "1409.3215",
    ),
    verified(
        "goodfellow2014",
        "Generative Adversarial Networks",
        &["Ian J. Goodfellow", "Jean Pouget-Abadie"],
        2014,
        "NeurIPS",
        "1406.2661",
    ),
    verified_by_title(
        "krizhevsky2012",
        "ImageNet Classification with Deep Convolutional Neural Networks",
        &["Alex Krizhevsky", "Ilya Sutskever"],
        2012,
        "NeurIPS",
    ),
];

/// Real references with one attribute wrong: the record exists, the citation
/// does not describe it faithfully.
const DRIFTED: &[Sample] = &[
    drifted(
        "vaswani2017-year",
        "Attention Is All You Need",
        &["Ashish Vaswani", "Noam Shazeer"],
        2019,
        "NeurIPS",
        "1706.03762",
    ),
    drifted(
        "he2016-venue",
        "Deep Residual Learning for Image Recognition",
        &["Kaiming He", "Xiangyu Zhang"],
        2016,
        "Journal of Machine Learning Research",
        "1512.03385",
    ),
    drifted(
        "devlin2019-year",
        "BERT: Pre-training of Deep Bidirectional Transformers for Language Understanding",
        &["Jacob Devlin", "Ming-Wei Chang"],
        2016,
        "NAACL",
        "1810.04805",
    ),
    drifted(
        "radford2021-venue",
        "Learning Transferable Visual Models From Natural Language Supervision",
        &["Alec Radford", "Jong Wook Kim"],
        2021,
        "Journal of Machine Learning Research",
        "2103.00020",
    ),
    drifted(
        "kingma2015-author",
        "Adam: A Method for Stochastic Optimization",
        &["Yann LeCun", "Jimmy Ba"],
        2015,
        "ICLR",
        "1412.6980",
    ),
    drifted(
        "dosovitskiy2021-year",
        "An Image is Worth 16x16 Words: Transformers for Image Recognition at Scale",
        &["Alexey Dosovitskiy", "Lucas Beyer"],
        2018,
        "ICLR",
        "2010.11929",
    ),
];

/// References that do not exist: the failure mode citation checking exists for.
const FABRICATED: &[Sample] = &[
    fabricated(
        "fab-1",
        "Hierarchical Quantum Attention for Sub-Word Speech Segmentation",
        &["Mira Halvorsen", "Tobias Renwick"],
        2021,
        "Journal of Computational Phonetics",
    ),
    fabricated(
        "fab-2",
        "Stochastic Manifold Alignment for Cross-Modal Citation Graphs",
        &["Anselm Varga", "Priya Raghunathan"],
        2020,
        "Transactions on Graph Learning",
    ),
    fabricated(
        "fab-3",
        "Reversible Prompt Routing in Frozen Multimodal Encoders",
        &["Lena Osterkamp", "Dmitri Vasiliev"],
        2023,
        "International Conference on Representation Engineering",
    ),
    fabricated(
        "fab-4",
        "Byzantine-Robust Prototype Routing for Federated Tabular Synthesis",
        &["Kofi Mensah-Bonsu", "Hanae Tsuboi"],
        2022,
        "Journal of Distributed Data Systems",
    ),
    fabricated(
        "fab-5",
        "Compositional Tangent Kernels for Program Synthesis with Holes",
        &["Eamon Fitzgibbon", "Soraia Quental"],
        2019,
        "Symposium on Neuro-Symbolic Programming",
    ),
    fabricated(
        "fab-6",
        "Calibrated Retrieval Distillation for Long-Horizon Tool Use",
        &["Nils Aaltonen", "Wenjun Zhao"],
        2024,
        "Workshop on Agentic Retrieval",
    ),
];

fn samples() -> Vec<&'static Sample> {
    REAL.iter().chain(DRIFTED).chain(FABRICATED).collect()
}

fn temp_vault() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("agentero-citation-eval-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(dir.join("papers/eval/source")).expect("create eval vault");
    dir
}

fn write_cite_sidecar(vault: &Path, samples: &[&'static Sample]) {
    let citations: Vec<Citation> = samples
        .iter()
        .map(|sample| Citation {
            id: sample.id.to_string(),
            raw_key: Some(sample.id.to_string()),
            display: None,
            raw: None,
            metadata: CitationMeta {
                title: Some(sample.title.to_string()),
                authors: sample.authors.iter().map(|a| a.to_string()).collect(),
                year: Some(sample.year),
                venue: Some(sample.venue.to_string()),
                doi: None,
                arxiv_id: sample.arxiv.map(str::to_string),
                url: None,
            },
            local_match: None,
            source: "eval".to_string(),
            status: "resolved".to_string(),
        })
        .collect();
    let sidecar = CiteSidecar {
        schema_version: 1,
        source: CiteSource {
            mode: "eval".into(),
            generated_at: String::new(),
            fingerprint: String::new(),
        },
        citations,
        messages: Vec::new(),
    };
    let path = vault.join("papers/eval/source").join(SIDECAR_FILE);
    std::fs::write(
        &path,
        serde_json::to_string_pretty(&sidecar).expect("serialize sidecar"),
    )
    .expect("write cite sidecar");
}

/// Precision and recall of one binary question about the verdicts.
struct Score {
    precision: f64,
    recall: f64,
}

fn score(predicted: &[bool], truth: &[bool]) -> Score {
    let hits = predicted
        .iter()
        .zip(truth)
        .filter(|(p, t)| **p && **t)
        .count();
    let predicted_positive = predicted.iter().filter(|p| **p).count();
    let actual_positive = truth.iter().filter(|t| **t).count();
    Score {
        precision: if predicted_positive == 0 {
            0.0
        } else {
            hits as f64 / predicted_positive as f64
        },
        recall: if actual_positive == 0 {
            0.0
        } else {
            hits as f64 / actual_positive as f64
        },
    }
}

#[tokio::test]
#[ignore = "live network: resolves every sample against the scholarly APIs"]
async fn citation_verdicts_match_the_labeled_sample() {
    let vault = temp_vault();
    let samples = samples();
    write_cite_sidecar(&vault, &samples);

    let sidecar = check_citations(
        &vault,
        "papers/eval",
        CheckHooks {
            cancelled: None,
            progress: None,
        },
        false,
    )
    .await
    .expect("citation check");
    let _ = std::fs::remove_dir_all(&vault);

    let status_by_id: BTreeMap<&str, &str> = sidecar
        .entries
        .iter()
        .map(|entry| (entry.citation_id.as_str(), entry.status.as_str()))
        .collect();
    let entry_by_id: BTreeMap<&str, _> = sidecar
        .entries
        .iter()
        .map(|entry| (entry.citation_id.as_str(), entry))
        .collect();

    println!("\n{:<24} {:<10} {:<10}", "sample", "expected", "predicted");
    let mut mismatches = Vec::new();
    for sample in &samples {
        let predicted = status_by_id.get(sample.id).copied().unwrap_or("missing");
        println!(
            "{:<24} {:<10} {:<10}",
            sample.id, sample.expected, predicted
        );
        if predicted != sample.expected {
            let mut line = format!(
                "{}: expected {}, got {}",
                sample.id, sample.expected, predicted
            );
            if let Some(entry) = entry_by_id.get(sample.id) {
                for issue in &entry.issues {
                    line.push_str(&format!("\n      ! [{}] {}", issue.field, issue.message));
                }
                if let Some(matched) = &entry.matched {
                    line.push_str(&format!(
                        "\n      = {} ({}, {}) {:?}",
                        matched.title,
                        matched.source,
                        matched.year.unwrap_or(0),
                        matched.venue
                    ));
                }
            }
            mismatches.push(line);
        }
    }

    // A lookup that failed is neither a hit nor a miss: the check did not
    // settle it. Counting it as a wrong verdict would hide the difference
    // between "the checker is wrong" and "the databases were throttling".
    let settled: Vec<usize> = (0..samples.len())
        .filter(|i| {
            matches!(
                status_by_id.get(samples[*i].id).copied(),
                Some("verified") | Some("minor") | Some("major")
            )
        })
        .collect();
    let unsettled = samples.len() - settled.len();
    let expected: Vec<&str> = settled.iter().map(|i| samples[*i].expected).collect();
    let predicted: Vec<&str> = settled
        .iter()
        .map(|i| {
            status_by_id
                .get(samples[*i].id)
                .copied()
                .unwrap_or("missing")
        })
        .collect();
    let exact = expected
        .iter()
        .zip(&predicted)
        .filter(|(e, p)| e == p)
        .count();
    println!(
        "\nsettled: {}/{} ({} unsettled lookups)",
        settled.len(),
        samples.len(),
        unsettled
    );
    println!(
        "exact match: {}/{} ({:.1}%)",
        exact,
        expected.len(),
        100.0 * exact as f64 / expected.len().max(1) as f64
    );

    // "Is this reference safe to keep as written?" and "does it need a look?"
    let clean_truth: Vec<bool> = expected.iter().map(|e| *e == "verified").collect();
    let clean_predicted: Vec<bool> = predicted.iter().map(|p| *p == "verified").collect();
    let clean = score(&clean_predicted, &clean_truth);
    println!(
        "verified: precision {:.3}, recall {:.3}",
        clean.precision, clean.recall
    );

    let flagged_truth: Vec<bool> = expected.iter().map(|e| *e != "verified").collect();
    let flagged_predicted: Vec<bool> = predicted.iter().map(|p| *p != "verified").collect();
    let flagged = score(&flagged_predicted, &flagged_truth);
    println!(
        "flagged (minor + major): precision {:.3}, recall {:.3}",
        flagged.precision, flagged.recall
    );

    // Fabricated references are the failure this feature exists for: a miss
    // here is a hallucination the reader would have trusted.
    let fake_truth: Vec<bool> = expected.iter().map(|e| *e == "major").collect();
    let fake_predicted: Vec<bool> = predicted.iter().map(|p| *p == "major").collect();
    let fake = score(&fake_predicted, &fake_truth);
    println!(
        "fabricated (major): precision {:.3}, recall {:.3}",
        fake.precision, fake.recall
    );

    if !mismatches.is_empty() {
        println!("\nmismatches:");
        for line in &mismatches {
            println!("  {line}");
        }
    }

    // A loose floor, not a target: the numbers above are the baseline, this
    // only catches a regression that would make the feature useless.
    assert!(
        fake.recall >= 0.8,
        "fabricated-reference recall fell to {:.3}",
        fake.recall
    );
    assert!(
        clean.precision >= 0.8,
        "verified precision fell to {:.3}",
        clean.precision
    );
}
