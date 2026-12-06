#![doc = "RIGA HTTP/SSE transport adapter."]

use std::path::PathBuf;

use std::sync::{
    Arc,
    atomic::{AtomicU64, Ordering},
};

use async_stream::stream;
use axum::{
    Json, Router,
    extract::{Multipart, Path, Query, State},
    http::StatusCode,
    response::{
        IntoResponse,
        sse::{Event, KeepAlive, Sse},
    },
    routing::{delete, get, patch, post},
};
use riga_kernel::{
    events::{RigaEvent, RigaEventEnvelope},
    state::Session,
};
use serde::{Deserialize, Serialize};
use tokio::sync::RwLock;
use tower_http::cors::{Any, CorsLayer};

pub mod catalog;
pub mod files;
pub mod health_stdio;
pub mod ipc;
pub mod local_model;
pub mod mcp;
pub mod opencode;
pub mod secure_store;
pub mod workspace;
pub mod ws;

pub const ADAPTER_NAME: &str = "riga-server";

#[derive(Clone)]
pub struct ServerState {
    pub(crate) sessions: Arc<RwLock<Vec<Session>>>,
    pub(crate) next_id: Arc<AtomicU64>,
    pub(crate) workspace_root: PathBuf,
    pub(crate) secure_store: Option<Arc<secure_store::SecureStore>>,
    pub(crate) mcp_registry: Arc<RwLock<Vec<catalog::McpServerRecord>>>,
    pub(crate) mcp_runtime: mcp::McpRuntime,
    /// Guards the one-time MCP connect the IPC host performs at startup, so a
    /// reconnect loop or repeated runs cannot re-run it (and spawn child-process
    /// storms).
    pub(crate) mcp_connect_once: Arc<tokio::sync::OnceCell<()>>,
    /// Per-session conversation history, keyed by session id. Fed back to the
    /// model on the next turn so a follow-up has the context it refers to.
    pub(crate) transcripts:
        Arc<RwLock<std::collections::HashMap<String, Vec<ws::ConversationTurn>>>>,
    /// Local GGUF download/inference runtime. Cheap to construct: the llama.cpp
    /// backend is only initialized on the first model load, and the process-wide
    /// singleton is shared, so this stays inert until a model is actually used.
    pub(crate) local_models: Arc<local_model::LocalModelRuntime>,
    /// Pending tool approvals, shared across sockets so a run keeps waiting on an
    /// approval even if the socket that requested it reconnects.
    pub(crate) approvals: ws::ApprovalBroker,
    /// Runs currently executing, so any socket can follow, cancel, or resume one
    /// and a run survives the socket that started it.
    pub(crate) runs: ws::RunRegistry,
}

impl Default for ServerState {
    fn default() -> Self {
        let secure_store = secure_store::SecureStore::from_env().map(Arc::new);
        let mut sessions = secure_store
            .as_ref()
            .and_then(|store| store.load::<Vec<Session>>("sessions").ok().flatten())
            .unwrap_or_default();
        let mut known: std::collections::HashSet<String> =
            sessions.iter().map(|session| session.id.clone()).collect();
        if let Ok(entries) = std::fs::read_dir(secure_store::data_root().join("runs")) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.extension().and_then(|extension| extension.to_str()) != Some("json") {
                    continue;
                }
                let Ok(bytes) = std::fs::read(&path) else {
                    continue;
                };
                let Ok(events) =
                    serde_json::from_slice::<Vec<riga_kernel::events::RigaEventEnvelope>>(&bytes)
                else {
                    continue;
                };
                let Some(first) = events.first() else {
                    continue;
                };
                if !known.contains(&first.session_id) {
                    sessions.push(Session {
                        id: first.session_id.clone(),
                        title: format!("Run {}", first.session_id),
                        workspace: workspace_from_env(),
                        archived: false,
                        created_at: first.timestamp.clone(),
                        updated_at: events
                            .last()
                            .map(|event| event.timestamp.clone())
                            .unwrap_or_else(|| first.timestamp.clone()),
                    });
                    known.insert(first.session_id.clone());
                }
            }
        }
        let workspace_root = catalog::workspace_root();
        let transcripts = secure_store
            .as_ref()
            .and_then(|store| {
                store
                    .load::<std::collections::HashMap<String, Vec<ws::ConversationTurn>>>(
                        "transcripts",
                    )
                    .ok()
                    .flatten()
            })
            .unwrap_or_default();
        let mcp_registry = secure_store
            .as_ref()
            .and_then(|store| {
                store
                    .load::<Vec<catalog::McpServerRecord>>("mcp_registry")
                    .ok()
                    .flatten()
            })
            .or_else(|| {
                std::fs::read_to_string(workspace_root.join(".riga-mcp-registry.json"))
                    .ok()
                    .and_then(|text| serde_json::from_str(&text).ok())
            })
            .filter(|records: &Vec<catalog::McpServerRecord>| !records.is_empty())
            // Fall back to the workspace `.mcp.json` (`mcpServers`) so a host can
            // register MCP servers declaratively — the format `.mcp.json.example`
            // documents — instead of relying on the Connectors UI. Relative
            // commands and arguments resolve from the workspace root; bare
            // executable names are still looked up on `PATH`.
            .unwrap_or_else(|| catalog::load_mcp_servers(&workspace_root));
        let next_id = next_session_number(&sessions);
        Self {
            sessions: Arc::new(RwLock::new(sessions)),
            next_id: Arc::new(AtomicU64::new(next_id)),
            workspace_root,
            secure_store,
            mcp_registry: Arc::new(RwLock::new(mcp_registry)),
            mcp_runtime: mcp::McpRuntime::new(),
            mcp_connect_once: Arc::new(tokio::sync::OnceCell::new()),
            transcripts: Arc::new(RwLock::new(transcripts)),
            local_models: Arc::new(local_model::LocalModelRuntime::default()),
            approvals: ws::ApprovalBroker::default(),
            runs: ws::RunRegistry::default(),
        }
    }
}

impl ServerState {
    /// Load configured sessions and transcript history before serving requests.
    /// Supports encrypted files, plain per-user JSON files, and RIGA_DATABASE_URL.
    pub async fn load() -> Result<Self, String> {
        let state = Self::default();
        let database_configured = secure_store::configured_database_url().is_some();

        if let Some(sessions) = secure_store::load_json::<Vec<Session>>("sessions").await? {
            *state.sessions.write().await = sessions;
        } else if database_configured {
            state.sessions.write().await.clear();
        }
        let sessions = state.sessions.read().await;
        state
            .next_id
            .store(next_session_number(&sessions), Ordering::Relaxed);
        drop(sessions);

        if let Some(transcripts) = secure_store::load_json::<
            std::collections::HashMap<String, Vec<ws::ConversationTurn>>,
        >("transcripts")
        .await?
        {
            *state.transcripts.write().await = transcripts;
        } else if database_configured {
            state.transcripts.write().await.clear();
        }
        Ok(state)
    }
}

fn next_session_number(sessions: &[Session]) -> u64 {
    sessions
        .iter()
        .filter_map(|session| session.id.strip_prefix("session-")?.parse::<u64>().ok())
        .max()
        .unwrap_or(0)
        .saturating_add(1)
}

fn workspace_from_env() -> String {
    std::env::var_os("RIGA_WORKSPACE_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
        .display()
        .to_string()
}

#[derive(Debug, Deserialize)]
pub struct CreateSessionRequest {
    pub title: String,
    pub workspace: String,
}

#[derive(Debug, Serialize)]
pub struct HealthResponse {
    pub protocol_version: u16,
    pub adapter: &'static str,
    pub persistence_backend: &'static str,
}

pub fn router(state: ServerState) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/provider/models", get(provider_models))
        .route(
            "/providers",
            get(provider_profiles).post(save_provider_profile),
        )
        .route("/providers/{provider_id}", delete(delete_provider_profile))
        .route("/catalog", get(tool_catalog))
        .route(
            "/mcp/registry",
            get(list_mcp_registry).post(save_mcp_registry),
        )
        .route(
            "/mcp/registry/{name}",
            delete(delete_mcp_registry),
        )
        .route("/skills", post(save_skill))
        .route("/skills/{name}", get(read_skill).delete(delete_skill))
        .route("/mcp/health", post(mcp_health_http))
        .route("/attachments", post(upload_attachment))
        .route("/sessions", get(list_sessions).post(create_session))
        .route(
            "/sessions/{session_id}",
            patch(rename_session).delete(delete_session),
        )
        .route(
            "/sessions/{session_id}/archive",
            patch(set_session_archived),
        )
        .route("/sessions/{session_id}/history", get(session_history))
        .route("/workspace/entries", get(workspace_entries))
        .route("/workspace/file", get(workspace_file))
        .route("/git/status", get(git_status))
        .route("/git/diff", get(git_diff))
        .route("/git/log", get(git_log))
        .route("/git/commit-diff", get(git_commit_diff))
        .route("/git/commit", post(git_commit))
        .route("/git/push", post(git_push))
        .route("/runs/{run_id}/events", get(stream_events))
        .route("/ws", get(ws_upgrade))
        .route(
            "/local-models",
            get(list_local_models).post(local_model_action),
        )
        .route("/local-models/catalog", get(local_model_catalog))
        .route("/local-models/downloads", get(local_model_downloads))
        .route(
            "/local-models/downloads/events",
            get(local_model_download_events),
        )
        .layer(cors_layer())
        .with_state(state)
}

/// The packaged desktop webview loads from `tauri://localhost`, so every call it
/// makes to the loopback server is cross-origin. Loopback binds hold no cookies
/// and are reachable only from this machine, so a permissive policy is safe and
/// lets the same surface run unchanged in a browser (same-origin, no CORS) and
/// in the desktop shell (cross-origin). Without it the browser build hides the
/// problem behind the Vite proxy, and the packaged build fails on `fetch` and
/// `EventSource` with an opaque network error.
fn cors_layer() -> CorsLayer {
    CorsLayer::new()
        .allow_origin(Any)
        .allow_methods(Any)
        .allow_headers(Any)
}

async fn ws_upgrade(
    State(state): State<ServerState>,
    upgrade: axum::extract::ws::WebSocketUpgrade,
) -> impl IntoResponse {
    upgrade.on_upgrade(move |socket| {
        let runtime = state.mcp_runtime.clone();
        let registry = state.mcp_registry.clone();
        async move {
            let mut records = registry.read().await.clone();
            records.push(catalog::McpServerRecord {
                summary: catalog::builtin_health_stdio(),
                api_key: None,
                env: Default::default(),
            });
            records.push(catalog::McpServerRecord {
                summary: catalog::builtin_health_http(),
                api_key: None,
                env: Default::default(),
            });
            runtime.connect_records(&records).await;
            ws::upgrade(
                socket,
                state.workspace_root.clone(),
                runtime,
                state.local_models.clone(),
                state.transcripts.clone(),
                state.secure_store.clone(),
                state.approvals.clone(),
                state.runs.clone(),
            )
            .await;
        }
    })
}

async fn health() -> Json<HealthResponse> {
    Json(HealthResponse {
        protocol_version: riga_kernel::PROTOCOL_VERSION,
        adapter: ADAPTER_NAME,
        persistence_backend: secure_store::database_backend(),
    })
}

#[derive(Debug, Deserialize)]
struct ProviderModelsQuery {
    provider_id: Option<String>,
}

async fn provider_models(
    State(state): State<ServerState>,
    Query(query): Query<ProviderModelsQuery>,
) -> Result<Json<Vec<String>>, (StatusCode, String)> {
    ipc::IpcService::new(state)
        .remote_models_for(query.provider_id.as_deref())
        .await
        .map(Json)
        .map_err(|error| (StatusCode::BAD_REQUEST, error))
}

async fn provider_profiles(
    State(state): State<ServerState>,
) -> Result<Json<Vec<ipc::ProviderProfileSummary>>, (StatusCode, String)> {
    ipc::IpcService::new(state)
        .provider_profiles()
        .await
        .map(Json)
        .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error))
}

async fn save_provider_profile(
    State(state): State<ServerState>,
    Json(request): Json<ipc::ProviderProfileInput>,
) -> Result<Json<ipc::ProviderProfileSummary>, (StatusCode, String)> {
    ipc::IpcService::new(state)
        .save_provider_profile(request)
        .await
        .map(Json)
        .map_err(|error| (StatusCode::BAD_REQUEST, error))
}

async fn delete_provider_profile(
    State(state): State<ServerState>,
    Path(provider_id): Path<String>,
) -> Result<StatusCode, (StatusCode, String)> {
    ipc::IpcService::new(state)
        .delete_provider_profile(&provider_id)
        .await
        .map(|()| StatusCode::NO_CONTENT)
        .map_err(|error| {
            let status = if error.contains("was not found") {
                StatusCode::NOT_FOUND
            } else {
                StatusCode::INTERNAL_SERVER_ERROR
            };
            (status, error)
        })
}

// ---------------------------------------------------------------------------
// Local GGUF model manager
// ---------------------------------------------------------------------------

/// Everything the model-picker UI needs to render in one round trip: the closed
/// curated list, what is on disk, what is loaded, and which accelerator this
/// build can actually use. Reporting the accelerator matters because a binary
/// built without `cuda` silently falls back to the CPU, and a user waiting on a
/// slow first token deserves to know that before they blame the model.
async fn list_local_models(State(state): State<ServerState>) -> Json<LocalModelOverview> {
    Json(LocalModelOverview {
        accelerator: local_model::accelerator_label(),
        catalog: state.local_models.curated_catalog(),
        installed: state.local_models.list_installed().unwrap_or_default(),
        loaded: state.local_models.loaded_file_name(),
    })
}

async fn local_model_catalog(State(state): State<ServerState>) -> Json<serde_json::Value> {
    Json(serde_json::json!(state.local_models.curated_catalog()))
}

/// Polled by the picker to render download progress. A poll rather than a push
/// stream keeps the browser build free of an EventSource dependency, and
/// download progress is coarse-grained enough that polling costs nothing.
async fn local_model_downloads(State(state): State<ServerState>) -> Json<serde_json::Value> {
    Json(serde_json::json!({
        "models_dir": state.local_models.models_dir_public(),
        "accelerator": local_model::accelerator_label(),
    }))
}

/// Server-sent events for download progress and terminal download state.
/// Subscribing before POSTing `/local-models` avoids missing the first event.
async fn local_model_download_events(
    State(state): State<ServerState>,
) -> Sse<impl futures_util::Stream<Item = Result<Event, std::convert::Infallible>>> {
    let mut receiver = state.local_models.subscribe();
    let stream = async_stream::stream! {
        // Comment frames defeat proxy/browser idle buffering, which otherwise
        // holds the first progress event until enough bytes accumulate.
        yield Ok(Event::default().comment("stream-open"));
        loop {
            match receiver.recv().await {
                Ok(event) => {
                    let payload = serde_json::to_string(&event).unwrap_or_else(|_| "{}".into());
                    yield Ok(Event::default().event("local-model").data(payload));
                }
                // A lagging reader dropped events; the UI re-syncs from the
                // installed list, so this is not fatal.
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                    yield Ok(Event::default().comment("lagged"));
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
    };
    Sse::new(stream).keep_alive(KeepAlive::default())
}

#[derive(Debug, Clone, Serialize)]
pub struct LocalModelOverview {
    pub accelerator: &'static str,
    pub catalog: Vec<local_model::CuratedModelEntry>,
    pub installed: Vec<local_model::InstalledModel>,
    pub loaded: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct LocalModelRequest {
    /// One of `download`, `cancel`, `load`, `unload`.
    pub action: String,
    #[serde(default)]
    pub model_id: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
}

async fn local_model_action(
    State(state): State<ServerState>,
    Json(request): Json<LocalModelRequest>,
) -> impl IntoResponse {
    let bad = |message: &str| {
        (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": message })),
        )
            .into_response()
    };
    match request.action.as_str() {
        "download" => {
            let Some(model_id) = request
                .model_id
                .as_deref()
                .map(str::trim)
                .filter(|id| !id.is_empty())
            else {
                return bad("model_id is required to download a model");
            };
            let model_id = model_id.to_owned();
            let runtime = state.local_models.clone();
            // Reject unknown ids and duplicates here rather than in the spawned
            // task: the task's error is only logged, so a bad id would answer
            // 202 "started" and the picker would wait on a bar that never moves.
            if let Some(blocker) = runtime.download_blocker(&model_id) {
                return bad(&blocker);
            }
            let for_task = model_id.clone();
            // The transfer outlives the request, so it runs detached and reports
            // through the event stream rather than holding the connection open
            // for the length of a multi-gigabyte download.
            tokio::spawn(async move {
                if let Err(error) = runtime.start_download(&for_task).await {
                    tracing::error!(model_id = %for_task, %error, "local model download failed");
                }
            });
            (
                StatusCode::ACCEPTED,
                Json(serde_json::json!({ "started": model_id })),
            )
                .into_response()
        }
        "cancel" => {
            let Some(model_id) = request
                .model_id
                .as_deref()
                .map(str::trim)
                .filter(|id| !id.is_empty())
            else {
                return bad("model_id is required to cancel a download");
            };
            match state.local_models.cancel_download(model_id) {
                Ok(()) => StatusCode::ACCEPTED.into_response(),
                Err(error) => bad(&error),
            }
        }
        "load" => {
            let Some(path) = request
                .path
                .as_deref()
                .map(str::trim)
                .filter(|path| !path.is_empty())
            else {
                return bad("path is required to load a model");
            };
            match state.local_models.load_model(path).await {
                Ok(()) => {
                    Json(serde_json::json!({ "loaded": state.local_models.loaded_file_name() }))
                        .into_response()
                }
                Err(error) => (
                    StatusCode::UNPROCESSABLE_ENTITY,
                    Json(serde_json::json!({ "error": error })),
                )
                    .into_response(),
            }
        }
        "unload" => match state.local_models.unload_model() {
            Ok(()) => Json(serde_json::json!({ "loaded": Option::<String>::None })).into_response(),
            Err(error) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": error })),
            )
                .into_response(),
        },
        other => bad(&format!("unknown local model action: {other}")),
    }
}

async fn tool_catalog(
    State(state): State<ServerState>,
) -> Json<std::collections::BTreeMap<String, serde_json::Value>> {
    let mut result = catalog::catalog(&state.workspace_root);
    let mut mcp_servers = vec![
        catalog::builtin_health_stdio(),
        catalog::builtin_health_http(),
    ];
    mcp_servers.extend(
        state
            .mcp_registry
            .read()
            .await
            .iter()
            .map(|record| record.summary.clone()),
    );
    result.insert(
        "mcp_servers".into(),
        serde_json::to_value(mcp_servers).unwrap(),
    );
    Json(result)
}

#[derive(Debug, Deserialize)]
pub struct McpRegistryRequest {
    pub name: String,
    pub transport: String,
    pub command: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    pub url: Option<String>,
    pub api_key: Option<String>,
}

async fn list_mcp_registry(
    State(state): State<ServerState>,
) -> Json<Vec<catalog::McpServerSummary>> {
    Json(
        state
            .mcp_registry
            .read()
            .await
            .iter()
            .map(|record| record.summary.clone())
            .collect(),
    )
}

async fn save_mcp_registry(
    State(state): State<ServerState>,
    Json(request): Json<McpRegistryRequest>,
) -> impl IntoResponse {
    let name = request.name.trim();
    if name.is_empty() || !matches!(request.transport.as_str(), "stdio" | "http") {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "name and transport (stdio or http) are required" })),
        )
            .into_response();
    }
    if request.transport == "http" && request.url.as_deref().unwrap_or("").trim().is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "HTTP stream URL is required" })),
        )
            .into_response();
    }
    let summary = catalog::McpServerSummary {
        name: name.into(),
        command: request
            .command
            .clone()
            .unwrap_or_else(|| "http-stream".into()),
        args: request.args.clone(),
        tools: if name.starts_with("riga-health-") {
            vec!["health".into()]
        } else {
            Vec::new()
        },
        transport: Some(request.transport.clone()),
        url: request.url.clone(),
        api_key_configured: request
            .api_key
            .as_deref()
            .is_some_and(|key| !key.is_empty()),
    };
    let mut record = catalog::McpServerRecord {
        summary,
        api_key: request.api_key.filter(|key| !key.is_empty()),
        env: Default::default(),
    };
    let mut registry = state.mcp_registry.write().await;
    if let Some(existing) = registry
        .iter()
        .find(|existing| existing.summary.name == record.summary.name)
    {
        // Editing a server without retyping its key must not erase the stored
        // secret, and declarative env entries survive a UI edit.
        if record.api_key.is_none() {
            record.api_key = existing.api_key.clone();
        }
        record.summary.api_key_configured =
            record.summary.api_key_configured || existing.summary.api_key_configured;
        record.env = existing.env.clone();
    }
    registry.retain(|existing| existing.summary.name != record.summary.name);
    registry.push(record);
    let records = registry.clone();
    drop(registry);
    if let Err(error) = persist_mcp_registry(&state, &records) {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": error })),
        )
            .into_response();
    }
    let summaries = records
        .into_iter()
        .map(|record| record.summary)
        .collect::<Vec<_>>();
    (StatusCode::CREATED, Json(summaries)).into_response()
}

async fn delete_mcp_registry(
    State(state): State<ServerState>,
    Path(name): Path<String>,
) -> impl IntoResponse {
    let name = name.trim();
    let mut registry = state.mcp_registry.write().await;
    let before = registry.len();
    registry.retain(|existing| existing.summary.name != name);
    if registry.len() == before {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": format!("MCP server '{name}' does not exist") })),
        )
            .into_response();
    }
    let records = registry.clone();
    drop(registry);
    if let Err(error) = persist_mcp_registry(&state, &records) {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": error })),
        )
            .into_response();
    }
    let summaries = records
        .into_iter()
        .map(|record| record.summary)
        .collect::<Vec<_>>();
    Json(summaries).into_response()
}

pub(crate) fn persist_mcp_registry(
    state: &ServerState,
    records: &[catalog::McpServerRecord],
) -> Result<(), String> {
    if let Some(store) = &state.secure_store {
        store.save("mcp_registry", &records)
    } else {
        std::fs::write(
            state.workspace_root.join(".riga-mcp-registry.json"),
            serde_json::to_vec_pretty(records).unwrap_or_default(),
        )
        .map_err(|error| error.to_string())
    }
}

async fn read_skill(
    State(state): State<ServerState>,
    Path(name): Path<String>,
) -> impl IntoResponse {
    match catalog::read_skill(&state.workspace_root, &name) {
        Ok(document) => Json(document).into_response(),
        Err(error) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": error })),
        )
            .into_response(),
    }
}

async fn save_skill(
    State(state): State<ServerState>,
    Json(input): Json<catalog::SkillInput>,
) -> impl IntoResponse {
    match catalog::save_skill(&state.workspace_root, input) {
        Ok(document) => (StatusCode::CREATED, Json(document)).into_response(),
        Err(error) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": error })),
        )
            .into_response(),
    }
}

async fn delete_skill(
    State(state): State<ServerState>,
    Path(name): Path<String>,
) -> impl IntoResponse {
    match catalog::delete_skill(&state.workspace_root, &name) {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(error) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": error })),
        )
            .into_response(),
    }
}

#[derive(Debug, Deserialize)]
struct McpJsonRpcRequest {
    method: String,
    #[serde(default)]
    id: serde_json::Value,
}

async fn mcp_health_http(
    State(_state): State<ServerState>,
    headers: axum::http::HeaderMap,
    Json(request): Json<McpJsonRpcRequest>,
) -> impl IntoResponse {
    if let Some(expected) = std::env::var("RIGA_MCP_HEALTH_API_KEY")
        .ok()
        .filter(|value| !value.is_empty())
        && headers
            .get(axum::http::header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            != Some(&format!("Bearer {expected}"))
    {
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({ "error": "invalid MCP API key" })),
        )
            .into_response();
    }
    let result = match request.method.as_str() {
        "tools/list" => {
            serde_json::json!({ "tools": [{ "name": "health", "description": "Return RIGA agent kernel health", "inputSchema": { "type": "object", "properties": {} } }] })
        }
        "tools/call" => {
            serde_json::json!({ "content": [{ "type": "text", "text": format!("RIGA kernel healthy · protocol {} · persistence {}", riga_kernel::PROTOCOL_VERSION, secure_store::database_backend()) }] })
        }
        "initialize" => {
            serde_json::json!({ "protocolVersion": "2025-03-26", "capabilities": { "tools": {} }, "serverInfo": { "name": ADAPTER_NAME, "version": env!("CARGO_PKG_VERSION") } })
        }
        _ => serde_json::json!({ "error": { "code": -32601, "message": "method not found" } }),
    };
    Json(serde_json::json!({ "jsonrpc": "2.0", "id": request.id, "result": result }))
        .into_response()
}

#[derive(Debug, Deserialize)]
struct AttachmentQuery {
    /// Session whose worktree receives the file. Empty falls back to the base
    /// workspace for a client that predates session-scoped uploads.
    session: Option<String>,
}

async fn upload_attachment(
    State(state): State<ServerState>,
    Query(query): Query<AttachmentQuery>,
    mut multipart: Multipart,
) -> impl IntoResponse {
    let Some(field) = (multipart.next_field().await).ok().flatten() else {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "a file field is required" })),
        )
            .into_response();
    };
    let original_name = field.file_name().unwrap_or("attachment").to_owned();
    let bytes = match field.bytes().await {
        Ok(bytes) => bytes,
        Err(error) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": format!("unable to read attachment: {error}") })),
            )
                .into_response();
        }
    };
    // Store inside the session's worktree so the agent's tools find the file at
    // the relative path the prompt advertises.
    let session = query.session.unwrap_or_default();
    let dir = match crate::workspace::ensure_attachment_dir(&state.workspace_root, &session).await {
        Ok(dir) => dir,
        Err(error) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": error })),
            )
                .into_response();
        }
    };
    let (relative_path, size) =
        match crate::workspace::store_attachment(&dir, &original_name, &bytes).await {
            Ok(stored) => stored,
            Err(error) => {
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(serde_json::json!({ "error": error })),
                )
                    .into_response();
            }
        };
    (
        StatusCode::CREATED,
        Json(serde_json::json!({
            "name": original_name,
            "path": relative_path,
            "size": size,
        })),
    )
        .into_response()
}

async fn list_sessions(State(state): State<ServerState>) -> impl IntoResponse {
    match ipc::IpcService::new(state).list_sessions().await {
        Ok(sessions) => Json(sessions).into_response(),
        Err(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": error })),
        )
            .into_response(),
    }
}

async fn create_session(
    State(state): State<ServerState>,
    Json(request): Json<CreateSessionRequest>,
) -> impl IntoResponse {
    match ipc::IpcService::new(state).create_session(request).await {
        Ok(session) => (StatusCode::CREATED, Json(session)).into_response(),
        Err(error) => {
            let status = if error == "title and workspace are required" {
                StatusCode::BAD_REQUEST
            } else {
                StatusCode::INTERNAL_SERVER_ERROR
            };
            (status, Json(serde_json::json!({ "error": error }))).into_response()
        }
    }
}

#[derive(Debug, Deserialize)]
struct RenameSessionRequest {
    title: String,
}

#[derive(Debug, Deserialize)]
struct SetSessionArchivedRequest {
    archived: bool,
}

#[derive(Debug, Deserialize)]
struct DeleteSessionRequest {
    confirm_name: String,
}

async fn rename_session(
    State(state): State<ServerState>,
    Path(session_id): Path<String>,
    Json(request): Json<RenameSessionRequest>,
) -> impl IntoResponse {
    match ipc::IpcService::new(state)
        .rename_session(&session_id, request.title)
        .await
    {
        Ok(session) => Json(session).into_response(),
        Err(error) => {
            let status = if error.contains("title") || error == "session not found" {
                StatusCode::BAD_REQUEST
            } else {
                StatusCode::INTERNAL_SERVER_ERROR
            };
            (status, Json(serde_json::json!({ "error": error }))).into_response()
        }
    }
}

async fn set_session_archived(
    State(state): State<ServerState>,
    Path(session_id): Path<String>,
    Json(request): Json<SetSessionArchivedRequest>,
) -> impl IntoResponse {
    match ipc::IpcService::new(state)
        .set_session_archived(&session_id, request.archived)
        .await
    {
        Ok(session) => Json(session).into_response(),
        Err(error) => {
            let status = if error == "session not found" {
                StatusCode::NOT_FOUND
            } else {
                StatusCode::INTERNAL_SERVER_ERROR
            };
            (status, Json(serde_json::json!({ "error": error }))).into_response()
        }
    }
}

async fn delete_session(
    State(state): State<ServerState>,
    Path(session_id): Path<String>,
    Json(request): Json<DeleteSessionRequest>,
) -> impl IntoResponse {
    match ipc::IpcService::new(state)
        .delete_session(&session_id, &request.confirm_name)
        .await
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(error) => {
            let status = if error == "session not found" {
                StatusCode::NOT_FOUND
            } else if error.starts_with("cannot delete a session with an active run") {
                StatusCode::CONFLICT
            } else if error.starts_with("session name did not match") {
                StatusCode::BAD_REQUEST
            } else {
                StatusCode::INTERNAL_SERVER_ERROR
            };
            (status, Json(serde_json::json!({ "error": error }))).into_response()
        }
    }
}

async fn session_history(
    State(state): State<ServerState>,
    Path(session_id): Path<String>,
) -> Json<Vec<ws::ConversationTurn>> {
    Json(
        ipc::IpcService::new(state)
            .session_history(&session_id)
            .await,
    )
}

#[derive(Debug, Deserialize)]
struct WorkspaceQuery {
    session: String,
    #[serde(default)]
    path: String,
}

#[derive(Debug, Deserialize)]
struct GitQuery {
    session: String,
    #[serde(default)]
    path: String,
}

#[derive(Debug, Deserialize)]
struct GitCommitRequest {
    session: String,
    message: String,
}

#[derive(Debug, Deserialize)]
struct GitPushRequest {
    session: String,
}

async fn workspace_entries(
    State(state): State<ServerState>,
    Query(query): Query<WorkspaceQuery>,
) -> Result<Json<Vec<files::WorkspaceEntry>>, (StatusCode, String)> {
    ipc::IpcService::new(state)
        .workspace_dir(&query.session, &query.path)
        .await
        .map(Json)
        .map_err(|error| (StatusCode::BAD_REQUEST, error))
}

async fn workspace_file(
    State(state): State<ServerState>,
    Query(query): Query<WorkspaceQuery>,
) -> Result<Json<files::WorkspaceFile>, (StatusCode, String)> {
    ipc::IpcService::new(state)
        .workspace_file(&query.session, &query.path)
        .await
        .map(Json)
        .map_err(|error| (StatusCode::BAD_REQUEST, error))
}

async fn git_status(
    State(state): State<ServerState>,
    Query(query): Query<GitQuery>,
) -> Result<Json<Vec<files::GitChange>>, (StatusCode, String)> {
    ipc::IpcService::new(state)
        .git_status(&query.session)
        .await
        .map(Json)
        .map_err(|error| (StatusCode::BAD_REQUEST, error))
}

async fn git_diff(
    State(state): State<ServerState>,
    Query(query): Query<GitQuery>,
) -> Result<Json<files::WorkspaceDiff>, (StatusCode, String)> {
    ipc::IpcService::new(state)
        .git_diff(&query.session, &query.path)
        .await
        .map(Json)
        .map_err(|error| (StatusCode::BAD_REQUEST, error))
}

#[derive(Debug, Deserialize)]
struct GitLogQuery {
    session: String,
    #[serde(default)]
    limit: Option<usize>,
}

#[derive(Debug, Deserialize)]
struct GitCommitQuery {
    session: String,
    commit: String,
}

async fn git_log(
    State(state): State<ServerState>,
    Query(query): Query<GitLogQuery>,
) -> Result<Json<Vec<files::GitCommit>>, (StatusCode, String)> {
    ipc::IpcService::new(state)
        .git_log(&query.session, query.limit.unwrap_or(50))
        .await
        .map(Json)
        .map_err(|error| (StatusCode::BAD_REQUEST, error))
}

async fn git_commit_diff(
    State(state): State<ServerState>,
    Query(query): Query<GitCommitQuery>,
) -> Result<Json<files::WorkspaceDiff>, (StatusCode, String)> {
    ipc::IpcService::new(state)
        .git_commit_diff(&query.session, &query.commit)
        .await
        .map(Json)
        .map_err(|error| (StatusCode::BAD_REQUEST, error))
}

async fn git_commit(
    State(state): State<ServerState>,
    Json(request): Json<GitCommitRequest>,
) -> Result<Json<files::GitCommitResult>, (StatusCode, String)> {
    ipc::IpcService::new(state)
        .git_commit(&request.session, &request.message)
        .await
        .map(Json)
        .map_err(|error| (StatusCode::BAD_REQUEST, error))
}

async fn git_push(
    State(state): State<ServerState>,
    Json(request): Json<GitPushRequest>,
) -> Result<Json<files::GitPushResult>, (StatusCode, String)> {
    ipc::IpcService::new(state)
        .git_push(&request.session)
        .await
        .map(Json)
        .map_err(|error| (StatusCode::BAD_REQUEST, error))
}

async fn stream_events(
    Path(run_id): Path<String>,
) -> Sse<impl futures_util::Stream<Item = Result<Event, std::convert::Infallible>>> {
    let events = vec![
        RigaEventEnvelope {
            protocol_version: riga_kernel::PROTOCOL_VERSION,
            event_id: format!("{run_id}-1"),
            session_id: "session-1".into(),
            run_id: run_id.clone(),
            sequence: 1,
            timestamp: "now".into(),
            event: RigaEvent::RunStarted,
        },
        RigaEventEnvelope {
            protocol_version: riga_kernel::PROTOCOL_VERSION,
            event_id: format!("{run_id}-2"),
            session_id: "session-1".into(),
            run_id,
            sequence: 2,
            timestamp: "now".into(),
            event: RigaEvent::RunCompleted {
                output: "transport-ready".into(),
            },
        },
    ];
    let event_stream = stream! {
        for envelope in events {
            let payload = serde_json::to_string(&envelope).expect("event envelope is serializable");
            yield Ok(Event::default().event("riga.event").id(envelope.event_id).data(payload));
        }
    };
    Sse::new(event_stream).keep_alive(KeepAlive::default())
}

#[cfg(test)]
mod tests {
    use super::{ServerState, router};
    use axum::body::Body;
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    #[tokio::test]
    async fn health_and_session_routes_are_typed() {
        let app = router(ServerState::default());
        let health = app
            .clone()
            .oneshot(
                axum::http::Request::builder()
                    .uri("/health")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(health.status(), 200);
        let response = app
            .oneshot(
                axum::http::Request::builder()
                    .method("POST")
                    .uri("/sessions")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"title":"Test","workspace":"/tmp"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), 201);
        let body = response.into_body().collect().await.unwrap().to_bytes();
        let created: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert!(created["id"].as_str().unwrap().starts_with("session-"));
        assert_eq!(created["title"], "Test");
    }

    #[tokio::test]
    async fn skill_routes_read_a_saved_skill() {
        let root = tempfile::tempdir().unwrap();
        crate::catalog::save_skill(
            root.path(),
            crate::catalog::SkillInput {
                name: "deploy".into(),
                description: "Ship: fast".into(),
                body: "# Deploy".into(),
            },
        )
        .unwrap();
        let mut state = ServerState::default();
        state.workspace_root = root.path().to_path_buf();
        let app = router(state);

        let response = app
            .clone()
            .oneshot(
                axum::http::Request::builder()
                    .uri("/skills/deploy")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        let body = response.into_body().collect().await.unwrap().to_bytes();
        let document: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(document["name"], "deploy");
        assert_eq!(document["description"], "Ship: fast");
        assert_eq!(document["body"], "# Deploy");

        let catalog = app
            .oneshot(
                axum::http::Request::builder()
                    .uri("/catalog")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let body = catalog.into_body().collect().await.unwrap().to_bytes();
        let catalog: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(catalog["skills"][0]["name"], "deploy");
    }
}
