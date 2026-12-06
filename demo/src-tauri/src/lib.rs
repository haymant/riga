use riga_kernel::{Agent, Health};
use riga_server::{
    ipc::{Attachment, IpcAttachment, IpcService, ProviderConfigured},
    ws::ProviderConfig,
    CreateSessionRequest, HealthResponse, ServerState,
};
use serde::Deserialize;
use tauri::{AppHandle, Emitter, Manager, State};

#[derive(Debug, Deserialize)]
struct LocalModelActionRequest {
    action: String,
    model_id: Option<String>,
    path: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ApprovalRequest {
    run_id: String,
    approval_id: String,
    approved: bool,
    option: Option<String>,
}

#[tauri::command]
fn kernel_health(agent: State<'_, Agent>) -> Health {
    agent.health()
}

#[tauri::command]
async fn riga_transport_connect(
    app: AppHandle,
    service: State<'_, IpcService>,
) -> Result<(), String> {
    // Restore the saved provider so the settings form survives a restart, the
    // same way the WebSocket adapter receives it on `Hello`.
    if let Some(configured) = service.provider().await? {
        let _ = app.emit("riga://provider-configured", configured);
    }
    Ok(())
}

#[tauri::command]
fn riga_transport_disconnect() -> Result<(), String> {
    Ok(())
}

#[tauri::command]
async fn riga_health(service: State<'_, IpcService>) -> Result<HealthResponse, String> {
    Ok(service.health())
}

#[tauri::command]
async fn riga_catalog(service: State<'_, IpcService>) -> Result<serde_json::Value, String> {
    Ok(serde_json::to_value(service.catalog().await).unwrap_or_default())
}

#[tauri::command]
async fn riga_list_sessions(
    service: State<'_, IpcService>,
) -> Result<Vec<riga_kernel::state::Session>, String> {
    service.list_sessions().await
}

#[tauri::command]
async fn riga_list_active_runs(
    service: State<'_, IpcService>,
) -> Result<Vec<riga_server::ws::ActiveRun>, String> {
    Ok(service.list_active_runs().await)
}

#[tauri::command]
async fn riga_create_session(
    service: State<'_, IpcService>,
    request: CreateSessionRequest,
) -> Result<riga_kernel::state::Session, String> {
    service.create_session(request).await
}

#[tauri::command]
async fn riga_session_history(
    service: State<'_, IpcService>,
    session_id: String,
) -> Result<Vec<riga_server::ws::ConversationTurn>, String> {
    Ok(service.session_history(&session_id).await)
}

#[tauri::command]
async fn riga_workspace_entries(
    service: State<'_, IpcService>,
    session_id: String,
    path: String,
) -> Result<Vec<riga_server::files::WorkspaceEntry>, String> {
    service.workspace_dir(&session_id, &path).await
}

#[tauri::command]
async fn riga_workspace_file(
    service: State<'_, IpcService>,
    session_id: String,
    path: String,
) -> Result<riga_server::files::WorkspaceFile, String> {
    service.workspace_file(&session_id, &path).await
}

#[tauri::command]
async fn riga_git_status(
    service: State<'_, IpcService>,
    session_id: String,
) -> Result<Vec<riga_server::files::GitChange>, String> {
    service.git_status(&session_id).await
}

#[tauri::command]
async fn riga_git_diff(
    service: State<'_, IpcService>,
    session_id: String,
    path: String,
) -> Result<riga_server::files::WorkspaceDiff, String> {
    service.git_diff(&session_id, &path).await
}

#[tauri::command]
async fn riga_git_commit(
    service: State<'_, IpcService>,
    session_id: String,
    message: String,
) -> Result<riga_server::files::GitCommitResult, String> {
    service.git_commit(&session_id, &message).await
}

#[tauri::command]
async fn riga_git_push(
    service: State<'_, IpcService>,
    session_id: String,
) -> Result<riga_server::files::GitPushResult, String> {
    service.git_push(&session_id).await
}

#[tauri::command]
async fn riga_git_log(
    service: State<'_, IpcService>,
    session_id: String,
    limit: Option<usize>,
) -> Result<Vec<riga_server::files::GitCommit>, String> {
    service.git_log(&session_id, limit.unwrap_or(50)).await
}

#[tauri::command]
async fn riga_git_commit_diff(
    service: State<'_, IpcService>,
    session_id: String,
    commit: String,
) -> Result<riga_server::files::WorkspaceDiff, String> {
    service.git_commit_diff(&session_id, &commit).await
}

#[tauri::command]
async fn riga_rename_session(
    service: State<'_, IpcService>,
    session_id: String,
    title: String,
) -> Result<riga_kernel::state::Session, String> {
    service.rename_session(&session_id, title).await
}

#[tauri::command]
async fn riga_list_mcp_registry(
    service: State<'_, IpcService>,
) -> Result<Vec<riga_server::catalog::McpServerSummary>, String> {
    Ok(service.list_mcp_registry().await)
}

#[tauri::command]
async fn riga_save_mcp_registry(
    service: State<'_, IpcService>,
    request: riga_server::McpRegistryRequest,
) -> Result<Vec<riga_server::catalog::McpServerSummary>, String> {
    service.save_mcp_registry(request).await
}

#[tauri::command]
async fn riga_delete_mcp_registry(
    service: State<'_, IpcService>,
    name: String,
) -> Result<Vec<riga_server::catalog::McpServerSummary>, String> {
    service.delete_mcp_registry(&name).await
}

#[tauri::command]
fn riga_read_skill(
    service: State<'_, IpcService>,
    name: String,
) -> Result<riga_server::catalog::SkillDocument, String> {
    service.read_skill(&name)
}

#[tauri::command]
fn riga_save_skill(
    service: State<'_, IpcService>,
    request: riga_server::catalog::SkillInput,
) -> Result<riga_server::catalog::SkillDocument, String> {
    service.save_skill(request)
}

#[tauri::command]
fn riga_delete_skill(service: State<'_, IpcService>, name: String) -> Result<(), String> {
    service.delete_skill(&name)
}

#[tauri::command]
async fn riga_configure_provider(
    app: AppHandle,
    service: State<'_, IpcService>,
    endpoint: String,
    api_key: String,
    model: String,
    reasoning_effort: String,
    kind: Option<riga_server::ws::ProviderKind>,
    api: Option<riga_server::ws::ProviderApi>,
    subagent_model: Option<String>,
    provider_id: Option<String>,
    provider_type: Option<riga_server::ws::ProviderType>,
) -> Result<ProviderConfigured, String> {
    let configured = service
        .configure_provider(ProviderConfig {
            endpoint,
            api_key,
            model,
            reasoning_effort,
            kind: kind.unwrap_or_default(),
            api: api.unwrap_or_default(),
            subagent_model,
            provider_id,
            provider_type: provider_type.unwrap_or_default(),
        })
        .await?;
    let _ = app.emit("riga://provider-configured", configured.clone());
    Ok(configured)
}

#[tauri::command]
async fn riga_remote_models(
    service: State<'_, IpcService>,
    provider_id: Option<String>,
) -> Result<Vec<String>, String> {
    service.remote_models_for(provider_id.as_deref()).await
}

#[tauri::command]
async fn riga_provider_profiles(
    service: State<'_, IpcService>,
) -> Result<Vec<riga_server::ipc::ProviderProfileSummary>, String> {
    service.provider_profiles().await
}

#[tauri::command]
async fn riga_save_provider_profile(
    service: State<'_, IpcService>,
    request: riga_server::ipc::ProviderProfileInput,
) -> Result<riga_server::ipc::ProviderProfileSummary, String> {
    service.save_provider_profile(request).await
}

#[tauri::command]
async fn riga_delete_provider_profile(
    service: State<'_, IpcService>,
    provider_id: String,
) -> Result<(), String> {
    service.delete_provider_profile(&provider_id).await
}

async fn forward_events(
    app: AppHandle,
    mut events: tokio::sync::broadcast::Receiver<riga_kernel::events::RigaEventEnvelope>,
) {
    while let Ok(event) = events.recv().await {
        let terminal = matches!(
            event.event,
            riga_kernel::events::RigaEvent::RunCompleted { .. }
                | riga_kernel::events::RigaEvent::RunFailed { .. }
        );
        let _ = app.emit("riga://run-event", event);
        if terminal {
            break;
        }
    }
}

async fn forward_local_model_events(
    app: AppHandle,
    mut events: tokio::sync::broadcast::Receiver<riga_server::local_model::LocalModelEvent>,
) {
    while let Ok(event) = events.recv().await {
        if let Ok(payload) = serde_json::to_value(event) {
            let _ = app.emit("riga://local-model-event", payload);
        }
    }
}

#[tauri::command]
async fn riga_start_run(
    app: AppHandle,
    service: State<'_, IpcService>,
    run_id: String,
    session_id: String,
    prompt: String,
) -> Result<(), String> {
    let events = service.start_run(run_id, session_id, prompt).await?;
    tauri::async_runtime::spawn(forward_events(app, events));
    Ok(())
}

#[tauri::command]
async fn riga_resume_run(
    app: AppHandle,
    service: State<'_, IpcService>,
    run_id: String,
    after_sequence: u64,
) -> Result<(), String> {
    let events = service.subscribe_run(&run_id, after_sequence).await?;
    tauri::async_runtime::spawn(forward_events(app, events));
    Ok(())
}

#[tauri::command]
async fn riga_cancel_run(service: State<'_, IpcService>, run_id: String) -> Result<(), String> {
    if service.cancel_run(&run_id).await {
        Ok(())
    } else {
        Err("run not found".into())
    }
}

#[tauri::command]
async fn riga_respond_to_approval(
    service: State<'_, IpcService>,
    request: ApprovalRequest,
) -> Result<(), String> {
    if service
        .respond_to_approval(
            &request.approval_id,
            request.approved,
            request.option.as_deref() == Some("always"),
        )
        .await
    {
        Ok(())
    } else {
        Err(format!("approval not found for run {}", request.run_id))
    }
}

#[tauri::command]
async fn riga_local_models(
    service: State<'_, IpcService>,
) -> Result<riga_server::LocalModelOverview, String> {
    Ok(service.local_models().await)
}

#[tauri::command]
async fn riga_local_model_action(
    service: State<'_, IpcService>,
    request: LocalModelActionRequest,
) -> Result<(), String> {
    service
        .local_model_action(
            &request.action,
            request.model_id.as_deref(),
            request.path.as_deref(),
        )
        .await
}

#[tauri::command]
async fn riga_upload_attachment(
    service: State<'_, IpcService>,
    attachment: IpcAttachment,
) -> Result<Attachment, String> {
    service.upload_attachment(attachment).await
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(not(mobile))]
    {
        // Prefer the repository the app was launched from, so the desktop browses
        // the same per-session worktrees the agent runs in and matches browser mode.
        // A packaged app launched outside a repository falls back to an isolated,
        // git-initialized workspace (see `ensure_workspace`) so worktrees and
        // uploads stay out of the source tree.
        if let Some(root) = std::env::current_dir()
            .ok()
            .and_then(|dir| riga_server::catalog::git_toplevel(&dir))
        {
            std::env::set_var("RIGA_WORKSPACE_ROOT", root);
        }
        if let Err(error) =
            riga_shell::ensure_workspace(&riga_shell::default_data_dir().join("workspace"))
        {
            eprintln!("RIGA: could not prepare the desktop workspace: {error}");
        }
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .manage(Agent::new())
        .invoke_handler(tauri::generate_handler![
            kernel_health,
            riga_transport_connect,
            riga_transport_disconnect,
            riga_health,
            riga_catalog,
            riga_list_sessions,
            riga_create_session,
            riga_session_history,
            riga_rename_session,
            riga_workspace_entries,
            riga_workspace_file,
            riga_git_status,
            riga_git_diff,
            riga_git_commit,
            riga_git_push,
            riga_git_log,
            riga_git_commit_diff,
            riga_list_active_runs,
            riga_list_mcp_registry,
            riga_save_mcp_registry,
            riga_delete_mcp_registry,
            riga_read_skill,
            riga_save_skill,
            riga_delete_skill,
            riga_configure_provider,
            riga_remote_models,
            riga_provider_profiles,
            riga_save_provider_profile,
            riga_delete_provider_profile,
            riga_start_run,
            riga_resume_run,
            riga_cancel_run,
            riga_respond_to_approval,
            riga_local_models,
            riga_local_model_action,
            riga_upload_attachment,
        ])
        .setup(move |app| {
            #[cfg(mobile)]
            {
                let data_dir = app.path().app_data_dir()?;
                std::fs::create_dir_all(&data_dir)?;
                std::env::set_var("RIGA_DATA_DIR", &data_dir);

                // Mobile apps do not ship the desktop `git` executable. Keep
                // the workspace inside the OS-managed app sandbox and do not
                // try to initialize a Git repository here.
                let workspace = data_dir.join("workspace");
                std::fs::create_dir_all(&workspace)?;
                std::env::set_var("RIGA_WORKSPACE_ROOT", workspace);
            }

            let service = IpcService::new(ServerState::default());
            let local_model_events = service.subscribe_local_models();
            app.manage(service);
            tauri::async_runtime::spawn(forward_local_model_events(
                app.handle().clone(),
                local_model_events,
            ));
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
