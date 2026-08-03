use crate::{
    error::{ApiError, ApiResult},
    protocol::ServerFrame,
};
use parking_lot::{Mutex, RwLock};
use serde_json::Value;
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;

const DEFAULT_RPC_TIMEOUT: Duration = Duration::from_secs(4);

// #region agent log
static DBG_LAST_SLOW_RPC_LOG_MS: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(0);
// #endregion

#[derive(Clone)]
pub struct BridgeRpc {
    inner: Arc<RpcInner>,
}

struct RpcInner {
    next_generation: AtomicU64,
    active_generation: AtomicU64,
    connection: RwLock<Option<RpcConnection>>,
    pending: Mutex<HashMap<String, PendingCall>>,
    capabilities: RwLock<Vec<String>>,
}

#[derive(Clone)]
struct RpcConnection {
    generation: u64,
    writer: mpsc::Sender<ServerFrame>,
}

struct PendingCall {
    generation: u64,
    response: oneshot::Sender<ApiResult<Value>>,
}

impl BridgeRpc {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(RpcInner {
                next_generation: AtomicU64::new(0),
                active_generation: AtomicU64::new(0),
                connection: RwLock::new(None),
                pending: Mutex::new(HashMap::new()),
                capabilities: RwLock::new(Vec::new()),
            }),
        }
    }

    pub fn is_connected(&self) -> bool {
        self.inner.active_generation.load(Ordering::Acquire) != 0
            && self.inner.connection.read().is_some()
    }

    pub fn attach(&self, writer: mpsc::Sender<ServerFrame>) -> u64 {
        self.attach_with_capabilities(writer, Vec::new())
    }

    pub fn attach_with_capabilities(
        &self,
        writer: mpsc::Sender<ServerFrame>,
        capabilities: Vec<String>,
    ) -> u64 {
        let generation = self.inner.next_generation.fetch_add(1, Ordering::AcqRel) + 1;
        self.fail_all(ApiError::new(
            "NOT_READY",
            "the bridge connection was replaced",
        ));
        *self.inner.connection.write() = Some(RpcConnection { generation, writer });
        *self.inner.capabilities.write() = capabilities;
        self.inner
            .active_generation
            .store(generation, Ordering::Release);
        generation
    }

    pub fn supports(&self, capability: &str) -> bool {
        self.inner
            .capabilities
            .read()
            .iter()
            .any(|candidate| candidate == capability)
    }

    pub fn detach(&self, generation: u64, reason: impl Into<String>) {
        if self
            .inner
            .active_generation
            .compare_exchange(generation, 0, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        let should_clear = self
            .inner
            .connection
            .read()
            .as_ref()
            .is_some_and(|connection| connection.generation == generation);
        if should_clear {
            *self.inner.connection.write() = None;
            self.inner.capabilities.write().clear();
        }
        self.fail_generation(generation, ApiError::new("SHUTTING_DOWN", reason.into()));
    }

    pub async fn call(&self, method: &str, params: Value) -> ApiResult<Value> {
        self.call_with_timeout(method, params, DEFAULT_RPC_TIMEOUT)
            .await
    }

    pub async fn call_with_timeout(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> ApiResult<Value> {
        if method.is_empty() || method.len() > 256 {
            return Err(ApiError::invalid("bridge RPC method length is invalid"));
        }
        let connection = self
            .inner
            .connection
            .read()
            .clone()
            .ok_or_else(|| ApiError::new("NOT_READY", "the bridge is not connected"))?;
        let id = Uuid::new_v4().simple().to_string();
        let (response, receiver) = oneshot::channel();
        self.inner.pending.lock().insert(
            id.clone(),
            PendingCall {
                generation: connection.generation,
                response,
            },
        );

        if self.inner.active_generation.load(Ordering::Acquire) != connection.generation {
            self.inner.pending.lock().remove(&id);
            return Err(ApiError::new(
                "SHUTTING_DOWN",
                "the bridge disconnected before the request was queued",
            ));
        }
        if let Err(error) = connection.writer.try_send(ServerFrame::Request {
            id: id.clone(),
            method: method.into(),
            params,
        }) {
            self.inner.pending.lock().remove(&id);
            let code = match &error {
                mpsc::error::TrySendError::Full(_) => "NOT_READY",
                mpsc::error::TrySendError::Closed(_) => "SHUTTING_DOWN",
            };
            return Err(ApiError::new(
                code,
                format!("could not enqueue bridge request: {error}"),
            ));
        }

        // #region agent log
        let dbg_started = std::time::Instant::now();
        let outcome = tokio::time::timeout(timeout, receiver).await;
        {
            let elapsed_ms = dbg_started.elapsed().as_millis() as u64;
            if elapsed_ms >= 250 && method != "media.inspectPaths" {
                let now_ms = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|duration| duration.as_millis() as u64)
                    .unwrap_or(0);
                let last = DBG_LAST_SLOW_RPC_LOG_MS.load(std::sync::atomic::Ordering::Relaxed);
                if now_ms.saturating_sub(last) >= 500
                    && DBG_LAST_SLOW_RPC_LOG_MS
                        .compare_exchange(
                            last,
                            now_ms,
                            std::sync::atomic::Ordering::Relaxed,
                            std::sync::atomic::Ordering::Relaxed,
                        )
                        .is_ok()
                {
                    crate::debuglog::log(
                        "H-C",
                        "rpc.rs:call_with_timeout",
                        "slow bridge call",
                        serde_json::json!({
                            "method": method,
                            "elapsedMs": elapsed_ms,
                            "timedOut": outcome.is_err(),
                        }),
                    );
                }
            }
        }
        match outcome {
            // #endregion
            Ok(Ok(result)) => result,
            Ok(Err(_)) => {
                self.inner.pending.lock().remove(&id);
                Err(ApiError::new(
                    "SHUTTING_DOWN",
                    "bridge response channel closed",
                ))
            }
            Err(_) => {
                self.inner.pending.lock().remove(&id);
                Err(ApiError::new(
                    "NOT_READY",
                    format!("bridge request timed out: {method}"),
                ))
            }
        }
    }

    pub fn resolve_response(&self, id: &str, result: Value) -> bool {
        self.resolve(id, Ok(result))
    }

    pub fn resolve_error_with_details(
        &self,
        id: &str,
        code: impl Into<String>,
        message: impl Into<String>,
        details: Value,
    ) -> bool {
        self.resolve(id, Err(ApiError::new(code, message).with_details(details)))
    }

    fn resolve(&self, id: &str, result: ApiResult<Value>) -> bool {
        let pending = self.inner.pending.lock().remove(id);
        if let Some(pending) = pending {
            let _ = pending.response.send(result);
            true
        } else {
            false
        }
    }

    fn fail_generation(&self, generation: u64, error: ApiError) {
        let pending = {
            let mut calls = self.inner.pending.lock();
            let ids = calls
                .iter()
                .filter_map(|(id, call)| (call.generation == generation).then_some(id.clone()))
                .collect::<Vec<_>>();
            ids.into_iter()
                .filter_map(|id| calls.remove(&id))
                .collect::<Vec<_>>()
        };
        for call in pending {
            let _ = call.response.send(Err(error.clone()));
        }
    }

    fn fail_all(&self, error: ApiError) {
        let pending = std::mem::take(&mut *self.inner.pending.lock());
        for (_, call) in pending {
            let _ = call.response.send(Err(error.clone()));
        }
    }

    #[cfg(test)]
    fn pending_count(&self) -> usize {
        self.inner.pending.lock().len()
    }
}

impl Default for BridgeRpc {
    fn default() -> Self {
        Self::new()
    }
}

pub fn normalize_bridge_error_code(code: &str) -> &'static str {
    match code.trim().to_ascii_uppercase().as_str() {
        "NOT_READY" | "BUSY" => "NOT_READY",
        "STATE_CONFLICT" | "CONFLICT" => "STATE_CONFLICT",
        "NOT_FOUND" => "NOT_FOUND",
        "INVALID_ARGUMENT" | "INVALID_PARAMS" | "INVALID_ENVELOPE" | "INVALID_JSON" => {
            "INVALID_ARGUMENT"
        }
        "UNSUPPORTED" | "UNKNOWN_METHOD" | "UNSUPPORTED_KIND" => "UNSUPPORTED",
        "VERSION_MISMATCH" | "PROTOCOL_VERSION" | "PROTOCOL_MISMATCH" => "VERSION_MISMATCH",
        "AUTH_FAILED" | "UNAUTHORIZED" => "AUTH_FAILED",
        "FRAME_TOO_LARGE" => "FRAME_TOO_LARGE",
        "PROTOCOL_ERROR" | "HANDSHAKE_REQUIRED" => "PROTOCOL_ERROR",
        "SHUTTING_DOWN" => "SHUTTING_DOWN",
        "INTERNAL" => "INTERNAL",
        _ => "INTERNAL",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn request_timeout_removes_pending_call() {
        let rpc = BridgeRpc::new();
        let (writer, mut reader) = mpsc::channel(2);
        rpc.attach(writer);
        let request = rpc.call_with_timeout("player.pause", json!({}), Duration::from_millis(15));
        let (_, result) = tokio::join!(reader.recv(), request);

        assert_eq!(result.unwrap_err().code, "NOT_READY");
        assert_eq!(rpc.pending_count(), 0);
    }

    #[tokio::test]
    async fn disconnect_fails_requests_from_that_generation() {
        let rpc = BridgeRpc::new();
        let (writer, mut reader) = mpsc::channel(2);
        let generation = rpc.attach(writer);
        let rpc_for_call = rpc.clone();
        let request = tokio::spawn(async move {
            rpc_for_call
                .call_with_timeout("player.play", json!({}), Duration::from_secs(1))
                .await
        });
        let queued = reader.recv().await;
        assert!(matches!(queued, Some(ServerFrame::Request { .. })));

        rpc.detach(generation, "test disconnect");
        let error = request.await.unwrap().unwrap_err();
        assert_eq!(error.code, "SHUTTING_DOWN");
        assert_eq!(rpc.pending_count(), 0);
    }
}
