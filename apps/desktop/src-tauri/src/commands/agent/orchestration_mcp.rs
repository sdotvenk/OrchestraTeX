//! Stateless Streamable HTTP transport for the in-app delegation service.
use std::collections::HashMap;
use std::future::Future;
use std::net::Ipv4Addr;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, Manager};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Mutex, OnceCell, Semaphore};

use super::orchestration::{self, Session, SessionScope};
use super::types::ThreadSummary;
use super::AgentManagerState;

const SERVER_NAME: &str = "orchestratex_delegation";
const TOKEN_PREFIX: &str = "otx_mcp_";
const TOKEN_HEX_LEN: usize = 64;
const TOKEN_ENV: &str = "ORCHESTRATEX_DELEGATION_CREDENTIAL";
const MAX_HEADER_BYTES: u64 = 8192;
const MAX_BODY_BYTES: usize = 48 * 1024;
const MAX_CONNECTIONS: usize = 24;
const IO_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Default)]
pub(super) struct McpServer {
    port: OnceCell<u16>,
    sessions: Mutex<HashMap<SessionScope, (String, Arc<Session>)>>,
}

pub(super) struct Registration {
    url: String,
    token: String,
}

impl Registration {
    pub fn claude_config(&self) -> Value {
        json!({"mcpServers":{SERVER_NAME:{
            "type":"http","url":self.url,
            "headers":{"Authorization":format!("Bearer ${{{TOKEN_ENV}}}")}
        }}})
    }

    pub fn claude_env(&self) -> (&'static str, &str) {
        (TOKEN_ENV, &self.token)
    }

    pub fn codex_config(&self) -> Value {
        json!({"mcp_servers":{SERVER_NAME:{
            "url":self.url, "http_headers":{"Authorization":self.authorization()},
            "tool_timeout_sec":90
        }}})
    }

    pub fn acp_servers(&self) -> Value {
        json!([{"type":"http","name":SERVER_NAME,"url":self.url,
            "headers":[{"name":"Authorization","value":self.authorization()}]}])
    }

    fn authorization(&self) -> String {
        format!("Bearer {}", self.token)
    }
}

/// Scrub credentials out of provider events before deserializing or forwarding them.
pub(super) fn redact(text: &str) -> String {
    let mut remaining = text;
    let mut result = String::new();
    while let Some(start) = remaining.find(TOKEN_PREFIX) {
        result.push_str(&remaining[..start]);
        let rest = &remaining[start + TOKEN_PREFIX.len()..];
        let hex = rest.bytes().take_while(u8::is_ascii_hexdigit).count();
        if hex >= TOKEN_HEX_LEN {
            result.push_str("[delegation credential]");
            remaining = &rest[TOKEN_HEX_LEN..];
        } else {
            result.push_str(TOKEN_PREFIX);
            remaining = rest;
        }
    }
    result.push_str(remaining);
    result
}

pub(super) fn redact_values(value: &mut Value) {
    match value {
        Value::String(text) if text.contains(TOKEN_PREFIX) => *text = redact(text),
        Value::Array(values) => values.iter_mut().for_each(redact_values),
        Value::Object(fields) => {
            if fields.keys().any(|key| key.contains(TOKEN_PREFIX)) {
                *fields = std::mem::take(fields)
                    .into_iter()
                    .map(|(key, value)| (redact(&key), value))
                    .collect();
            }
            fields.values_mut().for_each(redact_values);
        }
        _ => {}
    }
}

impl McpServer {
    pub fn register<'a>(
        &'a self,
        app: &'a AppHandle,
        thread: &'a ThreadSummary,
    ) -> Pin<Box<dyn Future<Output = Result<Registration, String>> + Send + 'a>> {
        // A tool call may start another session, which can register with this listener.
        Box::pin(async move {
            let port = self
                .port
                .get_or_try_init(|| async {
                    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
                        .await
                        .map_err(|_| "Failed to bind the local agent delegation server")?;
                    let port = listener
                        .local_addr()
                        .map_err(|_| "Failed to identify the local delegation address")?
                        .port();
                    tauri::async_runtime::spawn(serve(app.clone(), listener, port));
                    Ok::<_, String>(port)
                })
                .await?;
            let token = self.issue(SessionScope::from(thread)).await;
            Ok(Registration {
                url: format!("http://127.0.0.1:{port}/mcp"),
                token,
            })
        })
    }

    async fn issue(&self, scope: SessionScope) -> String {
        let mut sessions = self.sessions.lock().await;
        let (token, _) = sessions.entry(scope.clone()).or_insert_with(|| {
            (
                format!(
                    "{TOKEN_PREFIX}{}{}",
                    uuid::Uuid::new_v4().simple(),
                    uuid::Uuid::new_v4().simple()
                ),
                Arc::new(Session::new(scope)),
            )
        });
        token.clone()
    }

    pub async fn revoke(&self, project: &str, thread: &str) {
        self.sessions
            .lock()
            .await
            .retain(|scope, _| scope.project != project || scope.parent != thread);
    }

    pub async fn revoke_all(&self) {
        self.sessions.lock().await.clear();
    }

    async fn authenticate(&self, token: &str) -> Option<Arc<Session>> {
        if token.len() != TOKEN_PREFIX.len() + TOKEN_HEX_LEN || !token.starts_with(TOKEN_PREFIX) {
            return None;
        }
        self.sessions
            .lock()
            .await
            .values()
            .find(|(secret, _)| token_matches(secret, token))
            .map(|(_, session)| session.clone())
    }
}

fn token_matches(secret: &str, token: &str) -> bool {
    if secret.len() != token.len() {
        return false;
    }
    let differences = secret
        .bytes()
        .zip(token.bytes())
        .fold(0u8, |diff, (a, b)| diff | (a ^ b));
    std::hint::black_box(differences) == 0
}

async fn serve(app: AppHandle, listener: TcpListener, port: u16) {
    let connections = Arc::new(Semaphore::new(MAX_CONNECTIONS));
    while let Ok((mut stream, peer)) = listener.accept().await {
        if !peer.ip().is_loopback() {
            continue;
        }
        let Ok(permit) = connections.clone().try_acquire_owned() else {
            continue;
        };
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let _permit = permit;
            let (status, body) = handle(&app, &mut stream, port).await;
            let _ = tokio::time::timeout(IO_TIMEOUT, reply(&mut stream, status, &body)).await;
        });
    }
}

#[derive(Debug, PartialEq, Eq)]
enum HttpStatus {
    Ok,
    Accepted,
    BadRequest,
    Forbidden,
    NotFound,
    MethodNotAllowed,
    TooLarge,
}

impl HttpStatus {
    fn line(&self) -> &'static str {
        match self {
            Self::Ok => "200 OK",
            Self::Accepted => "202 Accepted",
            Self::BadRequest => "400 Bad Request",
            Self::Forbidden => "403 Forbidden",
            Self::NotFound => "404 Not Found",
            Self::MethodNotAllowed => "405 Method Not Allowed",
            Self::TooLarge => "413 Content Too Large",
        }
    }
}

struct Headers<'a> {
    authorization: &'a str,
    content_length: usize,
}

fn parse_headers(headers: &str, port: u16) -> Result<Headers<'_>, HttpStatus> {
    let mut lines = headers.split_terminator("\r\n");
    let mut request = lines.next().ok_or(HttpStatus::BadRequest)?.split(' ');
    let method = request.next().ok_or(HttpStatus::BadRequest)?;
    if request.next() != Some("/mcp") {
        return Err(HttpStatus::NotFound);
    }
    if request.next() != Some("HTTP/1.1") || request.next().is_some() {
        return Err(HttpStatus::BadRequest);
    }

    let mut host = None;
    let mut authorization = None;
    let mut content_length = None;
    let mut content_type = None;
    for line in lines.take_while(|line| !line.is_empty()) {
        let (name, value) = line.split_once(':').ok_or(HttpStatus::BadRequest)?;
        if line.starts_with([' ', '\t']) || name.is_empty() || name.trim() != name {
            return Err(HttpStatus::BadRequest);
        }
        let value = value.trim();
        let field = match name.to_ascii_lowercase().as_str() {
            "host" => &mut host,
            "authorization" => &mut authorization,
            "content-length" => &mut content_length,
            "content-type" => &mut content_type,
            // Only native MCP clients may connect. No cross-origin/browser requests or
            // alternate HTTP framing are used by this endpoint.
            "origin" => return Err(HttpStatus::Forbidden),
            "transfer-encoding" | "expect" => return Err(HttpStatus::BadRequest),
            _ => continue,
        };
        if field.replace(value).is_some() {
            return Err(HttpStatus::BadRequest);
        }
    }
    if host != Some(format!("127.0.0.1:{port}").as_str()) {
        return Err(HttpStatus::Forbidden);
    }
    if method != "POST" {
        return Err(HttpStatus::MethodNotAllowed);
    }
    let authorization = authorization
        .and_then(|value| value.strip_prefix("Bearer "))
        .ok_or(HttpStatus::Forbidden)?;
    if !content_type
        .and_then(|value| value.split(';').next())
        .is_some_and(|value| value.trim().eq_ignore_ascii_case("application/json"))
    {
        return Err(HttpStatus::BadRequest);
    }
    let content_length = content_length
        .and_then(|value| value.parse::<usize>().ok())
        .ok_or(HttpStatus::BadRequest)?;
    if content_length > MAX_BODY_BYTES {
        return Err(HttpStatus::TooLarge);
    }
    Ok(Headers {
        authorization,
        content_length,
    })
}

async fn read_request(
    app: &AppHandle,
    stream: &mut TcpStream,
    port: u16,
) -> Result<(Arc<Session>, Value), HttpStatus> {
    let mut reader = BufReader::new(stream);
    let mut bytes = Vec::new();
    {
        let mut limited = (&mut reader).take(MAX_HEADER_BYTES);
        loop {
            let start = bytes.len();
            if limited
                .read_until(b'\n', &mut bytes)
                .await
                .map_err(|_| HttpStatus::BadRequest)?
                == 0
            {
                return Err(HttpStatus::BadRequest);
            }
            if &bytes[start..] == b"\r\n" {
                break;
            }
        }
    }
    let headers = parse_headers(
        std::str::from_utf8(&bytes).map_err(|_| HttpStatus::BadRequest)?,
        port,
    )?;
    let session = app
        .state::<AgentManagerState>()
        .orchestration
        .mcp
        .authenticate(headers.authorization)
        .await
        .ok_or(HttpStatus::Forbidden)?;
    let mut body = vec![0; headers.content_length];
    reader
        .read_exact(&mut body)
        .await
        .map_err(|_| HttpStatus::BadRequest)?;
    let body = std::str::from_utf8(&body).map_err(|_| HttpStatus::BadRequest)?;
    let mut request = serde_json::from_str(body).map_err(|_| HttpStatus::BadRequest)?;
    redact_values(&mut request);
    Ok((session, request))
}

async fn handle(app: &AppHandle, stream: &mut TcpStream, port: u16) -> (HttpStatus, String) {
    let (session, request) =
        match tokio::time::timeout(IO_TIMEOUT, read_request(app, stream, port)).await {
            Ok(Ok(request)) => request,
            Ok(Err(status)) => return (status, String::new()),
            Err(_) => return (HttpStatus::BadRequest, String::new()),
        };
    let Some(response) = rpc(app, &session, request).await else {
        return (HttpStatus::Accepted, String::new());
    };
    (HttpStatus::Ok, redact(&response.to_string()))
}

async fn rpc(app: &AppHandle, session: &Session, request: Value) -> Option<Value> {
    let id = request.get("id").cloned();
    let method = request["method"].as_str();
    if request["jsonrpc"] != "2.0"
        || method.is_none()
        || id
            .as_ref()
            .is_some_and(|id| !id.is_string() && !id.is_number())
    {
        return Some(
            json!({"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Invalid request"}}),
        );
    }
    let id = id?;
    let result = match method? {
        "initialize" => {
            let version = match request["params"]["protocolVersion"].as_str() {
                Some(version @ ("2025-03-26" | "2025-06-18" | "2025-11-25")) => version,
                _ => "2025-11-25",
            };
            json!({"protocolVersion":version,"serverInfo":{"name":SERVER_NAME,"version":"1.0.0"},
                "capabilities":{"tools":{}},
                "instructions":"Delegate discrete work in this project. Use status and wait to coordinate. A person must answer child approvals and questions in OrchestraTeX."})
        }
        "ping" => json!({}),
        "tools/list" => json!({"tools":orchestration::tool_list()}),
        "tools/call" => {
            let params = &request["params"];
            let name = params["name"].as_str().unwrap_or_default();
            let arguments = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            let result = orchestration::call(app, session, name, arguments).await;
            let (text, is_error) = match result {
                Ok(value) => (value.to_string(), false),
                Err(error) => (error, true),
            };
            json!({"content":[{"type":"text","text":text}],"isError":is_error})
        }
        _ => {
            return Some(
                json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Method not found"}}),
            )
        }
    };
    Some(json!({"jsonrpc":"2.0","id":id,"result":result}))
}

async fn reply(stream: &mut TcpStream, status: HttpStatus, body: &str) -> std::io::Result<()> {
    let headers = format!(
        "HTTP/1.1 {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\nCache-Control: no-store\r\nAllow: POST\r\n\r\n",
        status.line(), body.len()
    );
    stream.write_all(headers.as_bytes()).await?;
    stream.write_all(body.as_bytes()).await?;
    stream.shutdown().await
}

pub(super) fn bypass_proxy(command: &mut tokio::process::Command) {
    // Ensure loopback requests carrying a capability never go to an HTTP proxy.
    for key in ["NO_PROXY", "no_proxy"] {
        let mut exclusions = std::env::var(key).unwrap_or_default();
        if !exclusions.is_empty() {
            exclusions.push(',');
        }
        exclusions.push_str("127.0.0.1");
        command.env(key, exclusions);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::agent::types::AgentProviderId;

    fn request(host: &str, extra: &str) -> String {
        format!("POST /mcp HTTP/1.1\r\nHost: {host}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nAuthorization: Bearer opaque\r\n{extra}\r\n")
    }

    #[test]
    fn rejects_browser_origins_rebound_hosts_and_ambiguous_framing() {
        let host = "127.0.0.1:2345";
        let valid = request(host, "");
        let headers = parse_headers(&valid, 2345).unwrap();
        assert_eq!(headers.authorization, "opaque");
        for (input, error) in [
            (request("rebound.invalid:2345", ""), HttpStatus::Forbidden),
            (
                request(host, "Origin: http://localhost\r\n"),
                HttpStatus::Forbidden,
            ),
            (
                request(host, "Transfer-Encoding: chunked\r\n"),
                HttpStatus::BadRequest,
            ),
            (
                request(host, "Content-Length: 50\r\n"),
                HttpStatus::BadRequest,
            ),
            (
                request(host, "Authorization: Bearer other\r\n"),
                HttpStatus::BadRequest,
            ),
            (
                valid.replace("Length: 2", "Length: 999999"),
                HttpStatus::TooLarge,
            ),
        ] {
            assert_eq!(parse_headers(&input, 2345).err(), Some(error));
        }
    }

    #[tokio::test]
    async fn random_credentials_map_to_one_scope_and_can_be_revoked() {
        let server = McpServer::default();
        let scope = SessionScope {
            project: "/demo".into(),
            parent: "parent".into(),
            provider: AgentProviderId::Codex,
        };
        let sibling = SessionScope {
            parent: "sibling".into(),
            ..scope.clone()
        };
        let token = server.issue(scope.clone()).await;
        let other = server.issue(sibling.clone()).await;
        assert_ne!(token, other);
        assert!(server
            .authenticate(&token)
            .await
            .is_some_and(|auth| auth.scope == scope));
        assert!(server
            .authenticate(&other)
            .await
            .is_some_and(|auth| auth.scope == sibling));
        let malformed = format!("{TOKEN_PREFIX}{}", "a".repeat(TOKEN_HEX_LEN));
        assert!(server.authenticate(&malformed).await.is_none());
        server.revoke(&scope.project, &scope.parent).await;
        assert!(server.authenticate(&token).await.is_none());
        assert!(server.authenticate(&other).await.is_some());
        server.revoke_all().await;
        assert!(server.authenticate(&other).await.is_none());
    }

    #[test]
    fn strips_credentials_from_provider_payloads_and_claude_command_arguments() {
        let token = format!("{TOKEN_PREFIX}{}", "cafebabe".repeat(8));
        let registration = Registration {
            url: "http://127.0.0.1:2345/mcp".into(),
            token: token.clone(),
        };
        assert!(!registration.claude_config().to_string().contains(&token));
        assert!(registration
            .claude_config()
            .to_string()
            .contains(&format!("${{{TOKEN_ENV}}}")));
        assert_eq!(registration.claude_env().1, token);
        let mut response =
            json!({"headers":[format!("Authorization: Bearer {token}")],"other":token});
        redact_values(&mut response);
        assert!(!response.to_string().contains(&token));
        assert_eq!(
            redact(&format!("unrelated {TOKEN_PREFIX}word")),
            format!("unrelated {TOKEN_PREFIX}word")
        );
    }
}
