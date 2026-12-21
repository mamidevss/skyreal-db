//! Loopback HTTP service for the document database.

use crate::Database;
use crate::db::{Access, access};
use crate::value::{Error, Result, invalid, name};
use axum::extract::{ConnectInfo, DefaultBodyLimit, FromRequest, Path, Request, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::{
    Json, Router,
    routing::{get, post},
};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use subtle::ConstantTimeEq;
use tokio::net::TcpListener;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Permission {
    Read,
    Write,
    Admin,
}

pub struct Token {
    secret: [u8; 32],
    collections: Option<HashSet<String>>,
    permissions: Vec<Permission>,
}

impl Token {
    /// An empty collection list grants the specified permissions on every collection.
    pub fn new(
        secret: &str,
        permissions: Vec<Permission>,
        collections: Vec<String>,
    ) -> Result<Self> {
        if !valid_token(secret) {
            return Err(invalid(
                "API tokens must contain 32 to 256 URL-safe characters",
            ));
        }
        if permissions.is_empty() {
            return Err(invalid("a token requires permissions"));
        }
        for collection in &collections {
            name(collection)?;
        }
        Ok(Self {
            secret: Sha256::digest(secret).into(),
            permissions,
            collections: (!collections.is_empty()).then(|| collections.into_iter().collect()),
        })
    }
}

fn valid_token(secret: &str) -> bool {
    (32..=256).contains(&secret.len())
        && secret
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~'))
}

pub struct ServerConfig {
    pub tokens: Vec<Token>,
    pub allow_anonymous: bool,
    pub requests_per_minute: u32,
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            tokens: Vec::new(),
            allow_anonymous: false,
            requests_per_minute: 120,
        }
    }
}

struct Context {
    database: Database,
    config: ServerConfig,
    counters: Mutex<HashMap<IpAddr, (Instant, u32)>>,
}

impl Context {
    fn check_rate(&self, peer: IpAddr) -> bool {
        let now = Instant::now();
        let Ok(mut counters) = self.counters.lock() else {
            return false;
        };
        if counters.len() >= 4096 && !counters.contains_key(&peer) {
            counters.retain(|_, (start, _)| now.duration_since(*start) < Duration::from_secs(60));
            if counters.len() >= 4096 {
                return false;
            }
        }
        let (start, count) = counters.entry(peer).or_insert((now, 0));
        if now.duration_since(*start) >= Duration::from_secs(60) {
            *start = now;
            *count = 0;
        }
        if *count >= self.config.requests_per_minute {
            return false;
        }
        *count += 1;
        true
    }

    fn token(&self, headers: &HeaderMap) -> Option<&Token> {
        let authorization = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
        let (scheme, token) = authorization.split_once(' ')?;
        if !scheme.eq_ignore_ascii_case("Bearer") || !valid_token(token) {
            return None;
        }
        let digest: [u8; 32] = Sha256::digest(token).into();
        let mut result = None;
        for candidate in &self.config.tokens {
            if bool::from(candidate.secret.ct_eq(&digest)) {
                result = Some(candidate);
            }
        }
        result
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Call {
    args: Vec<Value>,
}

fn failure(status: StatusCode, code: &str, message: &str) -> Response {
    let mut response = (
        status,
        Json(json!({ "error": { "code": code, "message": message } })),
    )
        .into_response();
    if status == StatusCode::UNAUTHORIZED {
        response
            .headers_mut()
            .insert(header::WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
    }
    if status == StatusCode::TOO_MANY_REQUESTS {
        response
            .headers_mut()
            .insert(header::RETRY_AFTER, HeaderValue::from_static("60"));
    }
    response
}

fn database_error(error: Error) -> Response {
    match error {
        error @ (Error::Invalid(_) | Error::Json(_)) => failure(
            StatusCode::BAD_REQUEST,
            "INVALID_ARGUMENT",
            &error.to_string(),
        ),
        error @ Error::Validation(_) => failure(
            StatusCode::UNPROCESSABLE_ENTITY,
            "VALIDATION",
            &error.to_string(),
        ),
        error @ Error::Duplicate(_) => {
            failure(StatusCode::CONFLICT, "DUPLICATE_KEY", &error.to_string())
        }
        _ => failure(
            StatusCode::SERVICE_UNAVAILABLE,
            "UNAVAILABLE",
            "Database unavailable",
        ),
    }
}

async fn health(
    State(context): State<Arc<Context>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
) -> Response {
    if !context.check_rate(peer.ip()) {
        return failure(
            StatusCode::TOO_MANY_REQUESTS,
            "RATE_LIMIT",
            "Too many requests",
        );
    }
    match tokio::task::spawn_blocking(move || context.database.list_collections()).await {
        Ok(Ok(_)) => Json(json!({ "status": "ok" })).into_response(),
        _ => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "status": "unavailable" })),
        )
            .into_response(),
    }
}

async fn call(
    State(context): State<Arc<Context>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path((collection, method)): Path<(String, String)>,
    request: Request,
) -> Response {
    if !context.check_rate(peer.ip()) {
        return failure(
            StatusCode::TOO_MANY_REQUESTS,
            "RATE_LIMIT",
            "Too many requests",
        );
    }
    let token = context.token(request.headers());
    if !context.config.allow_anonymous && token.is_none() {
        return failure(
            StatusCode::UNAUTHORIZED,
            "UNAUTHORIZED",
            "Valid API token required",
        );
    }
    let Json(Call { args }) = match Json::<Call>::from_request(request, &()).await {
        Ok(body) => body,
        Err(error) => {
            return failure(
                error.status(),
                "INVALID_BODY",
                "Expected a JSON object with an args array",
            );
        }
    };
    let permission = match access(&method, &args) {
        Ok(Access::Read) => Permission::Read,
        Ok(Access::Write) => Permission::Write,
        Ok(Access::Admin) => Permission::Admin,
        Err(error) => return database_error(error),
    };
    if let Some(token) = token {
        let scoped = token
            .collections
            .as_ref()
            .is_none_or(|names| names.contains(&collection));
        if !scoped
            || !(token.permissions.contains(&Permission::Admin)
                || token.permissions.contains(&permission))
        {
            return failure(StatusCode::FORBIDDEN, "FORBIDDEN", "Permission denied");
        }
    }
    let result = tokio::task::spawn_blocking(move || {
        context
            .database
            .collection(collection)?
            .call(&method, &args)
    })
    .await;
    match result {
        Ok(Ok(value)) => match serde_json::to_vec(&json!({ "data": value })) {
            Ok(bytes) if bytes.len() <= 8 * 1024 * 1024 => {
                ([(header::CONTENT_TYPE, "application/json")], bytes).into_response()
            }
            _ => failure(
                StatusCode::UNPROCESSABLE_ENTITY,
                "RESPONSE_TOO_LARGE",
                "Response is too large",
            ),
        },
        Ok(Err(error)) => database_error(error),
        Err(_) => failure(
            StatusCode::SERVICE_UNAVAILABLE,
            "UNAVAILABLE",
            "Database unavailable",
        ),
    }
}

/// Serve the HTTP API on loopback. A TLS reverse proxy can front this listener.
pub async fn serve(
    listener: TcpListener,
    database: Database,
    config: ServerConfig,
    shutdown: impl std::future::Future<Output = ()> + Send + 'static,
) -> Result<()> {
    if !listener.local_addr()?.ip().is_loopback() {
        return Err(invalid(
            "HTTP must bind on loopback; use a TLS reverse proxy for remote access",
        ));
    }
    if config.requests_per_minute == 0 || config.allow_anonymous != config.tokens.is_empty() {
        return Err(invalid(
            "set API tokens or explicitly enable anonymous loopback access",
        ));
    }
    let context = Arc::new(Context {
        database,
        config,
        counters: Mutex::new(HashMap::new()),
    });
    let app = Router::new()
        .route("/health", get(health))
        .route("/v1/collections/{collection}/{method}", post(call))
        .with_state(context)
        .layer(DefaultBodyLimit::max(1024 * 1024));
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown)
    .await?;
    Ok(())
}
