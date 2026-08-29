use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::Value;
use std::io;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

pub const PROTOCOL_VERSION: u32 = 2;
pub const MAX_FRAME_BYTES: usize = 8 * 1024 * 1024;

pub mod kind {
    pub const HELLO: u8 = 0x01;
    pub const WELCOME: u8 = 0x02;
    pub const REQUEST: u8 = 0x10;
    pub const RESPONSE: u8 = 0x11;
    pub const EVENT: u8 = 0x12;
    pub const PING: u8 = 0x20;
    pub const PONG: u8 = 0x21;
    pub const BINARY: u8 = 0x30;
    pub const ERROR: u8 = 0xff;
}

/// Frames sent by the foobar component, which is the named-pipe client.
#[derive(Debug, Clone)]
pub enum ClientFrame {
    Hello {
        protocol_version: u32,
        token: String,
        client: String,
        backend_instance_id: String,
        bridge_version: String,
        foobar_version: String,
        architecture: String,
        capabilities: Vec<String>,
    },
    Response {
        id: String,
        result: Value,
    },
    Event {
        sequence: u64,
        event: String,
        data: Value,
    },
    Pong {
        sequence: u64,
        id: String,
    },
    Binary {
        bytes: Vec<u8>,
    },
    Error {
        id: Option<String>,
        code: String,
        message: String,
        details: Value,
    },
}

/// Frames sent by the Tauri named-pipe server.
#[derive(Debug, Clone)]
pub enum ServerFrame {
    Welcome {
        session: String,
        backend_instance_id: String,
        capabilities: Vec<String>,
    },
    Request {
        id: String,
        method: String,
        params: Value,
    },
    Ping {
        id: String,
    },
    Error {
        id: Option<String>,
        code: String,
        message: String,
        details: Value,
    },
}

/// Wire format: u32 LE payload length (excluding kind), u8 frame kind, payload.
pub async fn read_raw_frame<R>(reader: &mut R) -> io::Result<(u8, Vec<u8>)>
where
    R: AsyncRead + Unpin,
{
    let byte_len = reader.read_u32_le().await? as usize;
    if byte_len > MAX_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("invalid frame length: {byte_len}"),
        ));
    }
    let frame_kind = reader.read_u8().await?;
    let mut payload = vec![0_u8; byte_len];
    reader.read_exact(&mut payload).await?;
    Ok((frame_kind, payload))
}

pub async fn write_raw_frame<T, W>(writer: &mut W, frame_kind: u8, payload: &T) -> io::Result<()>
where
    T: Serialize,
    W: AsyncWrite + Unpin,
{
    let payload = serde_json::to_vec(payload)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    if payload.len() > MAX_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "serialized frame is too large",
        ));
    }
    writer.write_u32_le(payload.len() as u32).await?;
    writer.write_u8(frame_kind).await?;
    writer.write_all(&payload).await?;
    writer.flush().await
}

pub async fn read_client_frame<R>(reader: &mut R) -> io::Result<ClientFrame>
where
    R: AsyncRead + Unpin,
{
    let (frame_kind, payload) = read_raw_frame(reader).await?;
    match frame_kind {
        kind::HELLO => {
            let body: HelloEnvelope = decode(&payload)?;
            validate_type(&body.message_type, "hello")?;
            Ok(ClientFrame::Hello {
                protocol_version: body.v,
                token: body.token,
                client: body.client,
                backend_instance_id: body.backend_instance_id,
                bridge_version: body.bridge_version,
                foobar_version: body.foobar_version,
                architecture: body.architecture,
                capabilities: body.capabilities,
            })
        }
        kind::RESPONSE => {
            let body: ResponseEnvelope = decode(&payload)?;
            validate_envelope(body.v, &body.message_type, "response")?;
            if !body.ok {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "RESPONSE envelope must contain ok=true",
                ));
            }
            Ok(ClientFrame::Response {
                id: body.id,
                result: body.result,
            })
        }
        kind::EVENT => {
            let body: EventEnvelope = decode(&payload)?;
            validate_envelope(body.v, &body.message_type, "event")?;
            Ok(ClientFrame::Event {
                sequence: body.sequence,
                event: body.event,
                data: body.data,
            })
        }
        kind::PONG => {
            let body: PongEnvelope = decode(&payload)?;
            validate_envelope(body.v, &body.message_type, "pong")?;
            Ok(ClientFrame::Pong {
                sequence: body.sequence,
                id: body.id,
            })
        }
        kind::BINARY => Ok(ClientFrame::Binary { bytes: payload }),
        kind::ERROR => {
            let body: ErrorEnvelope = decode(&payload)?;
            validate_envelope(body.v, &body.message_type, "error")?;
            Ok(ClientFrame::Error {
                id: body.id,
                code: body.code,
                message: body.message,
                details: body.details,
            })
        }
        other => Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("unexpected client frame kind: {other:#04x}"),
        )),
    }
}

pub async fn write_server_frame<W>(writer: &mut W, frame: &ServerFrame) -> io::Result<()>
where
    W: AsyncWrite + Unpin,
{
    match frame {
        ServerFrame::Welcome {
            session,
            backend_instance_id,
            capabilities,
        } => {
            write_raw_frame(
                writer,
                kind::WELCOME,
                &WelcomeEnvelope {
                    v: PROTOCOL_VERSION,
                    message_type: "welcome",
                    session,
                    backend_instance_id,
                    capabilities,
                    limits: LimitsEnvelope {
                        max_payload_bytes: MAX_FRAME_BYTES,
                    },
                },
            )
            .await
        }
        ServerFrame::Request { id, method, params } => {
            write_raw_frame(
                writer,
                kind::REQUEST,
                &RequestEnvelope {
                    v: PROTOCOL_VERSION,
                    message_type: "request",
                    id,
                    method,
                    params,
                },
            )
            .await
        }
        ServerFrame::Ping { id } => {
            write_raw_frame(
                writer,
                kind::PING,
                &PingEnvelope {
                    v: PROTOCOL_VERSION,
                    message_type: "ping",
                    id,
                },
            )
            .await
        }
        ServerFrame::Error {
            id,
            code,
            message,
            details,
        } => {
            write_raw_frame(
                writer,
                kind::ERROR,
                &ServerErrorEnvelope {
                    v: PROTOCOL_VERSION,
                    message_type: "error",
                    id,
                    code,
                    message,
                    details,
                },
            )
            .await
        }
    }
}

/// Frames the Bridge client writes. Used by the Linux mock-bridge harness.
pub async fn write_client_frame<W>(writer: &mut W, frame: &ClientFrame) -> io::Result<()>
where
    W: AsyncWrite + Unpin,
{
    match frame {
        ClientFrame::Hello {
            protocol_version,
            token,
            client,
            backend_instance_id,
            bridge_version,
            foobar_version,
            architecture,
            capabilities,
        } => {
            write_raw_frame(
                writer,
                kind::HELLO,
                &HelloWriteEnvelope {
                    v: *protocol_version,
                    message_type: "hello",
                    token,
                    client,
                    backend_instance_id,
                    bridge_version,
                    foobar_version,
                    architecture,
                    capabilities,
                },
            )
            .await
        }
        ClientFrame::Response { id, result } => {
            write_raw_frame(
                writer,
                kind::RESPONSE,
                &ResponseWriteEnvelope {
                    v: PROTOCOL_VERSION,
                    message_type: "response",
                    id,
                    ok: true,
                    result,
                },
            )
            .await
        }
        ClientFrame::Event {
            sequence,
            event,
            data,
        } => {
            write_raw_frame(
                writer,
                kind::EVENT,
                &EventWriteEnvelope {
                    v: PROTOCOL_VERSION,
                    message_type: "event",
                    sequence: *sequence,
                    event,
                    data,
                },
            )
            .await
        }
        ClientFrame::Pong { sequence, id } => {
            write_raw_frame(
                writer,
                kind::PONG,
                &PongWriteEnvelope {
                    v: PROTOCOL_VERSION,
                    message_type: "pong",
                    sequence: *sequence,
                    id,
                },
            )
            .await
        }
        ClientFrame::Binary { bytes } => {
            if bytes.len() > MAX_FRAME_BYTES {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "serialized frame is too large",
                ));
            }
            writer.write_u32_le(bytes.len() as u32).await?;
            writer.write_u8(kind::BINARY).await?;
            writer.write_all(bytes).await?;
            writer.flush().await
        }
        ClientFrame::Error {
            id,
            code,
            message,
            details,
        } => {
            write_raw_frame(
                writer,
                kind::ERROR,
                &ClientErrorWriteEnvelope {
                    v: PROTOCOL_VERSION,
                    message_type: "error",
                    id,
                    code,
                    message,
                    details,
                },
            )
            .await
        }
    }
}

/// Frames the named-pipe/unix-socket server writes. Used by the Linux mock-bridge.
pub async fn read_server_frame<R>(reader: &mut R) -> io::Result<ServerFrame>
where
    R: AsyncRead + Unpin,
{
    let (frame_kind, payload) = read_raw_frame(reader).await?;
    match frame_kind {
        kind::WELCOME => {
            let body: WelcomeReadEnvelope = decode(&payload)?;
            validate_envelope(body.v, &body.message_type, "welcome")?;
            Ok(ServerFrame::Welcome {
                session: body.session,
                backend_instance_id: body.backend_instance_id,
                capabilities: body.capabilities,
            })
        }
        kind::REQUEST => {
            let body: RequestReadEnvelope = decode(&payload)?;
            validate_envelope(body.v, &body.message_type, "request")?;
            Ok(ServerFrame::Request {
                id: body.id,
                method: body.method,
                params: body.params,
            })
        }
        kind::PING => {
            let body: PingReadEnvelope = decode(&payload)?;
            validate_envelope(body.v, &body.message_type, "ping")?;
            Ok(ServerFrame::Ping { id: body.id })
        }
        kind::ERROR => {
            let body: ErrorEnvelope = decode(&payload)?;
            validate_envelope(body.v, &body.message_type, "error")?;
            Ok(ServerFrame::Error {
                id: body.id,
                code: body.code,
                message: body.message,
                details: body.details,
            })
        }
        other => Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("unexpected server frame kind: {other:#04x}"),
        )),
    }
}

fn validate_envelope(version: u32, message_type: &str, expected: &str) -> io::Result<()> {
    if version != PROTOCOL_VERSION {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("invalid {expected} envelope version: {version}"),
        ));
    }
    validate_type(message_type, expected)
}

fn validate_type(message_type: &str, expected: &str) -> io::Result<()> {
    if message_type != expected {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("invalid {expected} envelope type: {message_type}"),
        ));
    }
    Ok(())
}

fn decode<T: DeserializeOwned>(payload: &[u8]) -> io::Result<T> {
    serde_json::from_slice(payload)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))
}

#[derive(Deserialize)]
struct HelloEnvelope {
    v: u32,
    #[serde(rename = "type")]
    message_type: String,
    token: String,
    client: String,
    #[serde(default, rename = "backendInstanceId")]
    backend_instance_id: String,
    #[serde(default, rename = "bridgeVersion")]
    bridge_version: String,
    #[serde(default, rename = "foobarVersion")]
    foobar_version: String,
    #[serde(default)]
    architecture: String,
    #[serde(default)]
    capabilities: Vec<String>,
}

#[derive(Deserialize)]
struct ResponseEnvelope {
    v: u32,
    #[serde(rename = "type")]
    message_type: String,
    id: String,
    ok: bool,
    result: Value,
}

#[derive(Deserialize)]
struct EventEnvelope {
    v: u32,
    #[serde(rename = "type")]
    message_type: String,
    #[serde(rename = "seq")]
    sequence: u64,
    event: String,
    data: Value,
}

#[derive(Deserialize)]
struct PongEnvelope {
    v: u32,
    #[serde(rename = "type")]
    message_type: String,
    #[serde(rename = "seq")]
    sequence: u64,
    id: String,
}

#[derive(Deserialize)]
struct ErrorEnvelope {
    v: u32,
    #[serde(rename = "type")]
    message_type: String,
    id: Option<String>,
    code: String,
    message: String,
    #[serde(default)]
    details: Value,
}

#[derive(Serialize)]
struct WelcomeEnvelope<'a> {
    v: u32,
    #[serde(rename = "type")]
    message_type: &'static str,
    session: &'a str,
    #[serde(rename = "backendInstanceId")]
    backend_instance_id: &'a str,
    capabilities: &'a [String],
    limits: LimitsEnvelope,
}

#[derive(Serialize)]
struct LimitsEnvelope {
    max_payload_bytes: usize,
}

#[derive(Serialize)]
struct RequestEnvelope<'a> {
    v: u32,
    #[serde(rename = "type")]
    message_type: &'static str,
    id: &'a str,
    method: &'a str,
    params: &'a Value,
}

#[derive(Serialize)]
struct PingEnvelope<'a> {
    v: u32,
    #[serde(rename = "type")]
    message_type: &'static str,
    id: &'a str,
}

#[derive(Serialize)]
struct ServerErrorEnvelope<'a> {
    v: u32,
    #[serde(rename = "type")]
    message_type: &'static str,
    id: &'a Option<String>,
    code: &'a str,
    message: &'a str,
    details: &'a Value,
}

#[derive(Serialize)]
struct HelloWriteEnvelope<'a> {
    v: u32,
    #[serde(rename = "type")]
    message_type: &'static str,
    token: &'a str,
    client: &'a str,
    #[serde(rename = "backendInstanceId")]
    backend_instance_id: &'a str,
    #[serde(rename = "bridgeVersion")]
    bridge_version: &'a str,
    #[serde(rename = "foobarVersion")]
    foobar_version: &'a str,
    architecture: &'a str,
    capabilities: &'a [String],
}

#[derive(Serialize)]
struct ResponseWriteEnvelope<'a> {
    v: u32,
    #[serde(rename = "type")]
    message_type: &'static str,
    id: &'a str,
    ok: bool,
    result: &'a Value,
}

#[derive(Serialize)]
struct EventWriteEnvelope<'a> {
    v: u32,
    #[serde(rename = "type")]
    message_type: &'static str,
    #[serde(rename = "seq")]
    sequence: u64,
    event: &'a str,
    data: &'a Value,
}

#[derive(Serialize)]
struct PongWriteEnvelope<'a> {
    v: u32,
    #[serde(rename = "type")]
    message_type: &'static str,
    #[serde(rename = "seq")]
    sequence: u64,
    id: &'a str,
}

#[derive(Serialize)]
struct ClientErrorWriteEnvelope<'a> {
    v: u32,
    #[serde(rename = "type")]
    message_type: &'static str,
    id: &'a Option<String>,
    code: &'a str,
    message: &'a str,
    details: &'a Value,
}

#[derive(Deserialize)]
struct WelcomeReadEnvelope {
    v: u32,
    #[serde(rename = "type")]
    message_type: String,
    session: String,
    #[serde(default, rename = "backendInstanceId")]
    backend_instance_id: String,
    #[serde(default)]
    capabilities: Vec<String>,
}

#[derive(Deserialize)]
struct RequestReadEnvelope {
    v: u32,
    #[serde(rename = "type")]
    message_type: String,
    id: String,
    method: String,
    #[serde(default)]
    params: Value,
}

#[derive(Deserialize)]
struct PingReadEnvelope {
    v: u32,
    #[serde(rename = "type")]
    message_type: String,
    id: String,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn request_serialization_matches_bridge_envelope() {
        let mut bytes = Vec::new();
        write_server_frame(
            &mut bytes,
            &ServerFrame::Request {
                id: "req-7".into(),
                method: "player.seek".into(),
                params: json!({ "positionMs": 42_000 }),
            },
        )
        .await
        .unwrap();

        let mut slice = bytes.as_slice();
        let (frame_kind, payload) = read_raw_frame(&mut slice).await.unwrap();
        let decoded: Value = serde_json::from_slice(&payload).unwrap();

        assert_eq!(frame_kind, kind::REQUEST);
        assert_eq!(
            decoded,
            json!({
                "v": 2,
                "type": "request",
                "id": "req-7",
                "method": "player.seek",
                "params": { "positionMs": 42_000 }
            })
        );
        assert_eq!(bytes.len(), 4 + 1 + payload.len());
    }
}
