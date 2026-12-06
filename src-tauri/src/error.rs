use serde::Serialize;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum AppError {
    #[error("I/O error: {0}")]
    Io(String),

    #[error("Safety violation for '{path}': {reason}")]
    SafetyViolation { path: String, reason: String },

    #[error("Path not found: {0}")]
    NotFound(String),

    #[error("Invalid input: {0}")]
    InvalidInput(String),

    #[error("Scan was cancelled")]
    ScanCancelled,

    #[error("A disk scan is already in progress")]
    ScanInProgress,

    #[error("Recycle Bin operation failed: {0}")]
    TrashError(String),

    #[error("Serialization error: {0}")]
    Serialization(String),

    #[error("Internal error: {0}")]
    Internal(String),
}

impl AppError {
    pub fn code(&self) -> &'static str {
        match self {
            AppError::Io(_) => "IO_ERROR",
            AppError::SafetyViolation { .. } => "SAFETY_VIOLATION",
            AppError::NotFound(_) => "NOT_FOUND",
            AppError::InvalidInput(_) => "INVALID_INPUT",
            AppError::ScanCancelled => "SCAN_CANCELLED",
            AppError::ScanInProgress => "SCAN_IN_PROGRESS",
            AppError::TrashError(_) => "TRASH_ERROR",
            AppError::Serialization(_) => "SERIALIZATION_ERROR",
            AppError::Internal(_) => "INTERNAL_ERROR",
        }
    }
}

impl From<std::io::Error> for AppError {
    fn from(err: std::io::Error) -> Self {
        AppError::Io(err.to_string())
    }
}

impl From<serde_json::Error> for AppError {
    fn from(err: serde_json::Error) -> Self {
        AppError::Serialization(err.to_string())
    }
}

#[derive(Serialize)]
struct SerializedError<'a> {
    code: &'static str,
    message: &'a str,
}

impl Serialize for AppError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        let msg = self.to_string();
        let payload = SerializedError {
            code: self.code(),
            message: &msg,
        };
        payload.serialize(serializer)
    }
}
