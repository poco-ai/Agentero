//! 知乎相关 Tauri 命令：凭证探测 + 标题检索 + 提问草稿。

use agentero_core::features::zhihu::QuestionDraftInput;
use agentero_core::features::zhihu::{
    question_draft, ZhihuClient, ZhihuQuestionDraft, ZhihuSearchItem, SEARCH_SCORE_FLOOR,
};
use tauri::{AppHandle, Manager};

use crate::core::error::{AppError, CommandError};
use crate::features::system::settings::AppSettingsStore;

/// 探测已配置的知乎 Access Secret：发起一次最小检索，成功即视为可用。
/// 未配置或请求失败返回 false。
#[tauri::command]
pub async fn zhihu_probe(app: AppHandle) -> Result<bool, CommandError> {
    let store = app.state::<AppSettingsStore>();
    let Some(secret) = store.zhihu_access_secret() else {
        return Ok(false);
    };
    let client = ZhihuClient::new(secret);
    Ok(client.search("知乎", 1).await.is_ok())
}

/// 按标题 / 关键词检索知乎内容，供知乎 Agent 空态的推荐卡片使用。
/// 只返回相关度达标的条目（`RankingScore ≥ SEARCH_SCORE_FLOOR`）；未配置凭证返回
/// `zhihuNoSecret` 域错误，其余失败原样透传。
#[tauri::command]
pub async fn zhihu_search(
    app: AppHandle,
    query: String,
    count: Option<usize>,
) -> Result<Vec<ZhihuSearchItem>, CommandError> {
    let Some(secret) = app.state::<AppSettingsStore>().zhihu_access_secret() else {
        return Err(CommandError::from(AppError::domain(
            "zhihuNoSecret",
            "尚未配置知乎 Access Secret。请在 设置 → Agent → 知乎 中填入。",
        )));
    };
    let client = ZhihuClient::new(secret);
    match client.search(&query, count.unwrap_or(10)).await {
        Ok(mut items) => {
            items.retain(|item| item.score >= SEARCH_SCORE_FLOOR);
            Ok(items)
        }
        Err(error) => Err(CommandError::from(error)),
    }
}

/// 生成知乎提问草稿：标题优先用直答译成中文（未配凭证/失败时回退原标题），
/// 正文为论文信息 + 摘要。桌面端无法像扩展那样直接填知乎提问弹窗，前端拿到草稿后
/// 复制到剪贴板并打开知乎。
#[tauri::command]
pub async fn zhihu_question_draft(
    app: AppHandle,
    input: QuestionDraftInput,
) -> Result<ZhihuQuestionDraft, CommandError> {
    let zh_title = match app.state::<AppSettingsStore>().zhihu_access_secret() {
        Some(secret) if !input.title.trim().is_empty() => {
            ZhihuClient::new(secret).translate_title(&input.title).await
        }
        _ => None,
    };
    Ok(question_draft(&input, zh_title.as_deref()))
}
