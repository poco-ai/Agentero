//! Built-in model facts and token pricing. Unknown models get conservative
//! defaults; hosts can override every field through configuration.

use crate::llm::Usage;
use serde::{Deserialize, Serialize};

/// Per-million-token USD pricing for cost estimation.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct ModelPricing {
    pub input_per_1m: f64,
    pub output_per_1m: f64,
    pub cache_read_per_1m: f64,
    pub cache_write_per_1m: f64,
}

impl ModelPricing {
    pub const fn new(
        input_per_1m: f64,
        output_per_1m: f64,
        cache_read_per_1m: f64,
        cache_write_per_1m: f64,
    ) -> Self {
        Self {
            input_per_1m,
            output_per_1m,
            cache_read_per_1m,
            cache_write_per_1m,
        }
    }

    pub fn estimate_usd(&self, usage: &Usage) -> f64 {
        (usage.input_tokens as f64 * self.input_per_1m
            + usage.output_tokens as f64 * self.output_per_1m
            + usage.cache_read_tokens as f64 * self.cache_read_per_1m
            + usage.cache_write_tokens as f64 * self.cache_write_per_1m)
            / 1_000_000.0
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ModelInfo {
    pub id: String,
    /// Human-readable name for model pickers.
    pub name: String,
    pub context_window: u32,
    pub max_output_tokens: u32,
    pub supports_images: bool,
    pub supports_reasoning: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pricing: Option<ModelPricing>,
}

impl ModelInfo {
    /// Look up a model id (case-insensitive substring families) and fall back
    /// to a 128k / 8k profile.
    pub fn lookup(id: &str) -> Self {
        let lower = id.to_ascii_lowercase();
        let (context_window, max_output_tokens, supports_images, supports_reasoning, pricing) =
            FAMILIES
                .iter()
                .find(|f| lower.contains(f.needle))
                .map(|f| {
                    (
                        f.context_window,
                        f.max_output_tokens,
                        f.supports_images,
                        f.supports_reasoning,
                        f.pricing,
                    )
                })
                .unwrap_or((128_000, 8_192, false, false, None));
        Self {
            id: id.to_string(),
            name: id.to_string(),
            context_window,
            max_output_tokens,
            supports_images,
            supports_reasoning,
            pricing,
        }
    }
}

struct Family {
    needle: &'static str,
    context_window: u32,
    max_output_tokens: u32,
    supports_images: bool,
    supports_reasoning: bool,
    pricing: Option<ModelPricing>,
}

const fn p(inp: f64, out: f64, cr: f64, cw: f64) -> Option<ModelPricing> {
    Some(ModelPricing::new(inp, out, cr, cw))
}

/// Most specific substring first.
const FAMILIES: &[Family] = &[
    Family {
        needle: "claude-opus-4",
        context_window: 200_000,
        max_output_tokens: 32_000,
        supports_images: true,
        supports_reasoning: true,
        pricing: p(15.0, 75.0, 1.5, 18.75),
    },
    Family {
        needle: "claude-opus",
        context_window: 200_000,
        max_output_tokens: 32_000,
        supports_images: true,
        supports_reasoning: true,
        pricing: p(15.0, 75.0, 1.5, 18.75),
    },
    Family {
        needle: "claude-sonnet",
        context_window: 200_000,
        max_output_tokens: 64_000,
        supports_images: true,
        supports_reasoning: true,
        pricing: p(3.0, 15.0, 0.30, 3.75),
    },
    Family {
        needle: "claude-haiku",
        context_window: 200_000,
        max_output_tokens: 64_000,
        supports_images: true,
        supports_reasoning: true,
        pricing: p(1.0, 5.0, 0.10, 1.25),
    },
    Family {
        needle: "claude",
        context_window: 200_000,
        max_output_tokens: 8_192,
        supports_images: true,
        supports_reasoning: false,
        pricing: p(3.0, 15.0, 0.30, 3.75),
    },
    Family {
        needle: "gpt-5-nano",
        context_window: 400_000,
        max_output_tokens: 128_000,
        supports_images: true,
        supports_reasoning: true,
        pricing: p(0.05, 0.40, 0.005, 0.05),
    },
    Family {
        needle: "gpt-5-mini",
        context_window: 400_000,
        max_output_tokens: 128_000,
        supports_images: true,
        supports_reasoning: true,
        pricing: p(0.25, 2.0, 0.025, 0.25),
    },
    Family {
        needle: "gpt-5",
        context_window: 400_000,
        max_output_tokens: 128_000,
        supports_images: true,
        supports_reasoning: true,
        pricing: p(1.25, 10.0, 0.125, 1.25),
    },
    Family {
        needle: "gpt-4.1-nano",
        context_window: 1_000_000,
        max_output_tokens: 32_768,
        supports_images: true,
        supports_reasoning: false,
        pricing: p(0.10, 0.40, 0.025, 0.10),
    },
    Family {
        needle: "gpt-4.1-mini",
        context_window: 1_000_000,
        max_output_tokens: 32_768,
        supports_images: true,
        supports_reasoning: false,
        pricing: p(0.40, 1.60, 0.10, 0.40),
    },
    Family {
        needle: "gpt-4.1",
        context_window: 1_000_000,
        max_output_tokens: 32_768,
        supports_images: true,
        supports_reasoning: false,
        pricing: p(2.0, 8.0, 0.50, 2.0),
    },
    Family {
        needle: "gpt-4o-mini",
        context_window: 128_000,
        max_output_tokens: 16_384,
        supports_images: true,
        supports_reasoning: false,
        pricing: p(0.15, 0.60, 0.075, 0.15),
    },
    Family {
        needle: "gpt-4o",
        context_window: 128_000,
        max_output_tokens: 16_384,
        supports_images: true,
        supports_reasoning: false,
        pricing: p(2.50, 10.0, 1.25, 2.50),
    },
    Family {
        needle: "o3",
        context_window: 200_000,
        max_output_tokens: 100_000,
        supports_images: true,
        supports_reasoning: true,
        pricing: p(2.0, 8.0, 0.50, 2.0),
    },
    Family {
        needle: "o4",
        context_window: 200_000,
        max_output_tokens: 100_000,
        supports_images: true,
        supports_reasoning: true,
        pricing: p(1.10, 4.40, 0.275, 1.10),
    },
    Family {
        needle: "gemini-2.5-flash",
        context_window: 1_000_000,
        max_output_tokens: 65_536,
        supports_images: true,
        supports_reasoning: true,
        pricing: p(0.30, 2.50, 0.075, 0.30),
    },
    Family {
        needle: "gemini-3-flash",
        context_window: 1_000_000,
        max_output_tokens: 65_536,
        supports_images: true,
        supports_reasoning: true,
        pricing: p(0.50, 3.0, 0.10, 0.50),
    },
    Family {
        needle: "gemini",
        context_window: 1_000_000,
        max_output_tokens: 65_536,
        supports_images: true,
        supports_reasoning: true,
        pricing: p(1.25, 10.0, 0.31, 1.25),
    },
    Family {
        needle: "deepseek-reasoner",
        context_window: 128_000,
        max_output_tokens: 64_000,
        supports_images: false,
        supports_reasoning: true,
        pricing: p(0.55, 2.19, 0.14, 0.55),
    },
    Family {
        needle: "deepseek",
        context_window: 128_000,
        max_output_tokens: 16_384,
        supports_images: false,
        supports_reasoning: false,
        pricing: p(0.27, 1.10, 0.07, 0.27),
    },
    Family {
        needle: "kimi-k2",
        context_window: 256_000,
        max_output_tokens: 32_768,
        supports_images: false,
        supports_reasoning: false,
        pricing: p(0.60, 2.50, 0.15, 0.60),
    },
    Family {
        needle: "kimi",
        context_window: 128_000,
        max_output_tokens: 8_192,
        supports_images: false,
        supports_reasoning: false,
        pricing: p(0.60, 2.50, 0.15, 0.60),
    },
    Family {
        needle: "moonshot",
        context_window: 128_000,
        max_output_tokens: 8_192,
        supports_images: false,
        supports_reasoning: false,
        pricing: p(0.60, 2.50, 0.15, 0.60),
    },
    Family {
        needle: "qwen3-coder",
        context_window: 256_000,
        max_output_tokens: 65_536,
        supports_images: false,
        supports_reasoning: false,
        pricing: p(0.40, 1.60, 0.10, 0.40),
    },
    Family {
        needle: "qwen-vl",
        context_window: 128_000,
        max_output_tokens: 8_192,
        supports_images: true,
        supports_reasoning: false,
        pricing: p(0.40, 1.20, 0.10, 0.40),
    },
    Family {
        needle: "qwen",
        context_window: 128_000,
        max_output_tokens: 8_192,
        supports_images: false,
        supports_reasoning: false,
        pricing: p(0.30, 1.20, 0.08, 0.30),
    },
    Family {
        needle: "glm-4.5v",
        context_window: 64_000,
        max_output_tokens: 8_192,
        supports_images: true,
        supports_reasoning: false,
        pricing: p(0.60, 1.80, 0.15, 0.60),
    },
    Family {
        needle: "glm",
        context_window: 128_000,
        max_output_tokens: 16_384,
        supports_images: false,
        supports_reasoning: false,
        pricing: p(0.50, 2.0, 0.12, 0.50),
    },
    Family {
        needle: "minimax",
        context_window: 200_000,
        max_output_tokens: 16_384,
        supports_images: false,
        supports_reasoning: false,
        pricing: p(0.30, 1.20, 0.08, 0.30),
    },
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn looks_up_families_and_estimates_cost() {
        let m = ModelInfo::lookup("Claude-Sonnet-4-5");
        assert_eq!(m.context_window, 200_000);
        assert!(m.supports_images);
        let pricing = m.pricing.expect("sonnet pricing");
        let cost = pricing.estimate_usd(&Usage {
            input_tokens: 100_000,
            output_tokens: 10_000,
            cache_read_tokens: 200_000,
            cache_write_tokens: 0,
        });
        // 0.1 * $3 + 0.01 * $15 + 0.2 * $0.30 = $0.30 + $0.15 + $0.06 = $0.51
        assert!((cost - 0.51).abs() < 1e-9);

        let unknown = ModelInfo::lookup("my-local-model");
        assert_eq!(unknown.context_window, 128_000);
        assert!(unknown.pricing.is_none());
    }
}
