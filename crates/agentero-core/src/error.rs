use serde::Serialize;

#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("{0}")]
    Message(String),

    #[error("{message}")]
    Domain {
        code: &'static str,
        message: String,
        details: Option<Box<serde_json::Value>>,
    },

    #[error("io: {0}")]
    Io(#[from] std::io::Error),

    #[error("json: {0}")]
    Json(#[from] serde_json::Error),

    #[error("sqlite: {0}")]
    Sqlite(String),
}

impl From<rusqlite::Error> for AppError {
    fn from(value: rusqlite::Error) -> Self {
        Self::Sqlite(value.to_string())
    }
}

impl AppError {
    pub fn message(msg: impl Into<String>) -> Self {
        Self::Message(msg.into())
    }

    /// Feature-domain error with a stable wire code, keeping core free of business variants.
    pub fn domain(code: &'static str, message: impl Into<String>) -> Self {
        Self::Domain {
            code,
            message: message.into(),
            details: None,
        }
    }

    pub fn with_details(self, value: serde_json::Value) -> Self {
        match self {
            Self::Domain { code, message, .. } => Self::Domain {
                code,
                message,
                details: Some(Box::new(value)),
            },
            other => other,
        }
    }

    pub fn details(&self) -> Option<&serde_json::Value> {
        match self {
            Self::Domain { details, .. } => details.as_deref(),
            _ => None,
        }
    }

    pub fn code(&self) -> &'static str {
        match self {
            Self::Message(_) => "message",
            Self::Domain { code, .. } => code,
            Self::Io(_) => "io",
            Self::Json(_) => "json",
            Self::Sqlite(_) => "sqlite",
        }
    }
}

#[derive(Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ErrorBody {
    pub code: String,
    pub message: String,
    #[specta(type = Option<crate::json::Json>)]
    pub details: Option<serde_json::Value>,
}

/// Unified IPC error returned by `#[tauri::command]` handlers (`Result<T, CommandError>`).
pub type CommandError = ErrorBody;

impl std::fmt::Display for ErrorBody {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl ErrorBody {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            details: None,
        }
    }

    pub fn message(message: impl Into<String>) -> Self {
        Self::new("message", message)
    }

    pub fn with_details(mut self, details: serde_json::Value) -> Self {
        self.details = Some(details);
        self
    }

    pub fn from_err_with_details(err: AppError, details: serde_json::Value) -> Self {
        Self::from(err).with_details(details)
    }
}

impl From<AppError> for ErrorBody {
    fn from(err: AppError) -> Self {
        Self {
            code: err.code().to_string(),
            message: err.to_string(),
            details: err.details().cloned(),
        }
    }
}

impl From<String> for ErrorBody {
    fn from(message: String) -> Self {
        Self::message(message)
    }
}

impl From<&str> for ErrorBody {
    fn from(message: &str) -> Self {
        Self::message(message)
    }
}

impl From<std::io::Error> for ErrorBody {
    fn from(err: std::io::Error) -> Self {
        Self::from(AppError::from(err))
    }
}

impl From<serde_json::Error> for ErrorBody {
    fn from(err: serde_json::Error) -> Self {
        Self::from(AppError::from(err))
    }
}

impl From<rusqlite::Error> for ErrorBody {
    fn from(err: rusqlite::Error) -> Self {
        Self::from(AppError::from(err))
    }
}

#[derive(Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ApiResult<T> {
    pub ok: bool,
    pub data: Option<T>,
    pub error: Option<ErrorBody>,
}

impl<T: Serialize> ApiResult<T> {
    pub fn ok(data: T) -> Self {
        Self {
            ok: true,
            data: Some(data),
            error: None,
        }
    }

    pub fn err(err: AppError) -> ApiResult<T> {
        ApiResult {
            ok: false,
            data: None,
            error: Some(ErrorBody::from(err)),
        }
    }

    pub fn err_with_details(err: AppError, details: serde_json::Value) -> Self {
        Self {
            ok: false,
            data: None,
            error: Some(ErrorBody::from_err_with_details(err, details)),
        }
    }
}

pub fn map_err<T: Serialize>(err: AppError) -> ApiResult<T> {
    ApiResult::err(err)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_structured_recovery_details_in_api_errors() {
        let result: ApiResult<()> = ApiResult::err_with_details(
            AppError::message("external repair failed"),
            serde_json::json!({
                "code": "writeFailed",
                "rollback": "manual-recovery-required",
            }),
        );

        let value = serde_json::to_value(result).expect("error response serializes");
        assert_eq!(value["error"]["details"]["code"], "writeFailed");
        assert_eq!(
            value["error"]["details"]["rollback"],
            "manual-recovery-required"
        );
    }

    #[test]
    fn domain_error_preserves_code_and_display() {
        let err = AppError::domain("x_y", "msg");
        assert_eq!(err.code(), "x_y");
        assert_eq!(err.to_string(), "msg");
    }
}
