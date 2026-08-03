// #region agent log
//! Temporary debug-session instrumentation. Remove after session 7f74a6.
use serde_json::{json, Value};
use std::io::Write;

const LOG_PATH: &str = r"E:\foobaka-next\debug-7f74a6.log";

pub fn log(hypothesis: &str, location: &str, message: &str, data: Value) {
    let line = json!({
        "sessionId": "7f74a6",
        "runId": "post-fix",
        "hypothesisId": hypothesis,
        "location": location,
        "message": message,
        "data": data,
        "timestamp": std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.as_millis() as u64)
            .unwrap_or(0),
    });
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(LOG_PATH)
    {
        let _ = writeln!(file, "{line}");
    }
}
// #endregion
