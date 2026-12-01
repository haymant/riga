use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use rig_agent::tool::{ToolContext, server::ToolServer, server::ToolServerHandle};
use rig_rmcp::{McpClientHandler, rmcp};
use rmcp::{
    model::ClientInfo,
    transport::{ConfigureCommandExt, TokioChildProcess},
};
use tokio::sync::RwLock;

use crate::catalog::McpServerRecord;

#[derive(Clone)]
pub struct McpRuntime {
    tools: ToolServerHandle,
    connected: Arc<RwLock<Vec<String>>>,
    aliases: Arc<RwLock<HashMap<String, String>>>,
    server_tools: Arc<RwLock<HashMap<String, Vec<String>>>>,
    /// Per-server time of the last connect attempt. A server that exits or fails
    /// is not respawned until [`RECONNECT_COOLDOWN`] has passed, so a host that
    /// calls `connect_records` repeatedly (a reconnect loop, a fresh transport
    /// per window) cannot spawn a child process storm.
    cooldown: Arc<RwLock<HashMap<String, std::time::Instant>>>,
}

/// Minimum delay before a disconnected/failed MCP server is retried.
const RECONNECT_COOLDOWN: Duration = Duration::from_secs(30);

fn resolve_mcp_command(command: &str, workspace_root: &Path) -> PathBuf {
    let path = Path::new(command);
    if path.is_absolute() {
        return path.to_path_buf();
    }
    if path.components().count() > 1 || workspace_root.join(path).exists() {
        workspace_root.join(path)
    } else {
        path.to_path_buf()
    }
}

impl McpRuntime {
    pub fn new() -> Self {
        Self {
            tools: ToolServer::new().owner("riga-mcp").run(),
            connected: Arc::new(RwLock::new(Vec::new())),
            aliases: Arc::new(RwLock::new(HashMap::new())),
            server_tools: Arc::new(RwLock::new(HashMap::new())),
            cooldown: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    pub async fn connect_records(&self, records: &[McpServerRecord]) {
        for record in records.iter().cloned() {
            self.connect_record(record).await;
        }
    }

    async fn connect_record(&self, record: McpServerRecord) {
        let name = record.summary.name.clone();
        if self
            .connected_names()
            .await
            .iter()
            .any(|existing| existing == &name)
        {
            return;
        }
        // Reserve the attempt before doing any work: a second concurrent call, or
        // one after a failure/exit, is skipped until the cooldown elapses.
        {
            let mut cooldown = self.cooldown.write().await;
            if let Some(last) = cooldown.get(&name)
                && last.elapsed() < RECONNECT_COOLDOWN
            {
                return;
            }
            cooldown.insert(name.clone(), std::time::Instant::now());
        }
        tracing::info!(server = %name, "starting MCP server");
        let existing_tools = self
            .tools
            .tool_defs(None)
            .await
            .unwrap_or_default()
            .into_iter()
            .map(|definition| definition.name)
            .collect::<HashSet<_>>();
        let handler = McpClientHandler::new(ClientInfo::default(), self.tools.clone())
            .with_refresh_timeout(Duration::from_secs(20));
        let connected = self.connected.clone();
        let cooldown = self.cooldown.clone();
        let service = match record.summary.transport.as_deref() {
            Some("stdio") | None => {
                let workspace_root = crate::catalog::workspace_root();
                let command_name = if record.summary.name == "riga-health-stdio" {
                    std::env::current_exe()
                        .map_err(|error| error.to_string())
                        .unwrap_or_else(|_| {
                            resolve_mcp_command(&record.summary.command, &workspace_root)
                        })
                } else {
                    resolve_mcp_command(&record.summary.command, &workspace_root)
                };
                let mut command = tokio::process::Command::new(command_name);
                if record.summary.name == "riga-health-stdio" {
                    command.arg("mcp-health-stdio");
                } else {
                    command.args(&record.summary.args);
                }
                let transport = match TokioChildProcess::new(command.configure(|cmd| {
                    cmd.current_dir(&workspace_root);
                    for (key, value) in &record.env {
                        cmd.env(key, value);
                    }
                    cmd.env("RIGA_MCP_SERVER", &name);
                })) {
                    Ok(transport) => transport,
                    Err(error) => {
                        tracing::warn!(server = %name, %error, "MCP stdio process failed to start");
                        return;
                    }
                };
                handler.connect(transport).await
            }
            Some("http") | Some("streamable-http") => {
                let Some(url) = record.summary.url.clone() else {
                    tracing::warn!(server = %name, "MCP HTTP record has no URL");
                    return;
                };
                let mut config = rmcp::transport::streamable_http_client::StreamableHttpClientTransportConfig::with_uri(url);
                if let Some(key) = record.api_key.filter(|value| !value.trim().is_empty()) {
                    config = config.auth_header(key);
                }
                let transport = rmcp::transport::StreamableHttpClientTransport::from_config(config);
                handler.connect(transport).await
            }
            Some(transport) => {
                tracing::warn!(server = %name, transport, "unsupported MCP transport");
                return;
            }
        };
        let waiting = match service {
            Ok(service) => service.waiting(),
            Err(error) => {
                tracing::warn!(server = %name, %error, "MCP connection failed");
                return;
            }
        };
        let mut discovered_tools = record.summary.tools.clone();
        discovered_tools.extend(
            self.tools
                .tool_defs(None)
                .await
                .unwrap_or_default()
                .into_iter()
                .filter(|definition| !existing_tools.contains(&definition.name))
                .map(|definition| definition.name),
        );
        discovered_tools.sort();
        discovered_tools.dedup();
        self.server_tools
            .write()
            .await
            .insert(name.clone(), discovered_tools);
        {
            let mut aliases = self.aliases.write().await;
            for tool in &record.summary.tools {
                aliases.insert(
                    qualified_tool_name(&record.summary.name, tool),
                    tool.clone(),
                );
                if record.summary.name == "riga-health-stdio" {
                    aliases.insert(qualified_tool_name("rig-health-stdio", tool), tool.clone());
                }
            }
        }
        connected.write().await.push(name.clone());
        tokio::spawn(async move {
            match waiting.await {
                Ok(reason) => {
                    tracing::info!(server = %name, ?reason, "MCP connection ended")
                }
                Err(error) => {
                    tracing::warn!(server = %name, %error, "MCP connection task failed")
                }
            }
            connected.write().await.retain(|item| item != &name);
            // Hold the server in cooldown so the next connect does not immediately
            // respawn it.
            cooldown
                .write()
                .await
                .insert(name.clone(), std::time::Instant::now());
        });
    }

    pub async fn tool_definitions(&self) -> Vec<rig_core::completion::ToolDefinition> {
        let definitions = self.tools.tool_defs(None).await.unwrap_or_default();
        let aliases = self.aliases.read().await;
        let mut result = definitions.clone();
        for (alias, target) in aliases.iter() {
            if let Some(definition) = definitions.iter().find(|item| &item.name == target) {
                let mut alias_definition = definition.clone();
                alias_definition.name = alias.clone();
                alias_definition.description = format!(
                    "MCP server tool alias for {target}; use this when the user explicitly requests the corresponding MCP server"
                );
                result.push(alias_definition);
            }
        }
        result
    }

    pub async fn execute(&self, name: &str, input: &serde_json::Value) -> Result<String, String> {
        let actual_name = self
            .aliases
            .read()
            .await
            .get(name)
            .cloned()
            .unwrap_or_else(|| name.to_owned());
        let mut context = ToolContext::new();
        let result = self
            .tools
            .execute(
                &actual_name,
                &serde_json::to_string(input).map_err(|error| error.to_string())?,
                &mut context,
            )
            .await;
        if let Some(error) = result.error() {
            return Err(error.to_string());
        }
        Ok(result.output().render())
    }

    pub async fn connected_names(&self) -> Vec<String> {
        self.connected.read().await.clone()
    }

    pub async fn server_tool_names(&self, server: &str) -> Vec<String> {
        self.server_tools
            .read()
            .await
            .get(server)
            .cloned()
            .unwrap_or_default()
    }
}

impl Default for McpRuntime {
    fn default() -> Self {
        Self::new()
    }
}

fn qualified_tool_name(server: &str, tool: &str) -> String {
    format!(
        "mcp_{}_{}",
        sanitize_tool_segment(server),
        sanitize_tool_segment(tool)
    )
}

fn sanitize_tool_segment(value: &str) -> String {
    value
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() {
                character.to_ascii_lowercase()
            } else {
                '_'
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::resolve_mcp_command;
    use std::path::{Path, PathBuf};

    #[test]
    fn resolves_relative_mcp_commands_against_workspace_root() {
        let root = Path::new("/workspace/repository");
        assert_eq!(
            resolve_mcp_command("modules/target/release/tac-engine", root),
            root.join("modules/target/release/tac-engine")
        );
        assert_eq!(resolve_mcp_command("node", root), PathBuf::from("node"));
        assert_eq!(
            resolve_mcp_command("/usr/bin/node", root),
            PathBuf::from("/usr/bin/node")
        );
    }
}

pub fn definition_to_openai(
    definition: &rig_core::completion::ToolDefinition,
) -> serde_json::Value {
    serde_json::json!({
        "type": "function",
        "function": {
            "name": definition.name,
            "description": definition.description,
            "parameters": definition.parameters,
        }
    })
}

pub fn definition_to_responses(
    definition: &rig_core::completion::ToolDefinition,
) -> serde_json::Value {
    serde_json::json!({
        "type": "function",
        "name": definition.name,
        "description": definition.description,
        "parameters": definition.parameters,
    })
}

pub fn merge_tool_schemas(
    builtin: Vec<serde_json::Value>,
    mcp: Vec<rig_core::completion::ToolDefinition>,
) -> Vec<serde_json::Value> {
    let mut result = builtin;
    let mut names = result
        .iter()
        .filter_map(|tool| {
            tool.pointer("/function/name")
                .and_then(serde_json::Value::as_str)
        })
        .map(str::to_owned)
        .collect::<std::collections::HashSet<_>>();
    for definition in mcp {
        if names.insert(definition.name.clone()) {
            result.push(definition_to_openai(&definition));
        }
    }
    result
}

pub fn merge_response_tool_schemas(
    builtin: Vec<serde_json::Value>,
    mcp: Vec<rig_core::completion::ToolDefinition>,
) -> Vec<serde_json::Value> {
    let mut result = builtin
        .into_iter()
        .filter_map(|tool| {
            let function = tool.get("function")?;
            Some(serde_json::json!({
                "type": "function",
                "name": function.get("name")?,
                "description": function.get("description")?,
                "parameters": function.get("parameters")?,
            }))
        })
        .collect::<Vec<_>>();
    let mut names = result
        .iter()
        .filter_map(|tool| tool.get("name").and_then(serde_json::Value::as_str))
        .map(str::to_owned)
        .collect::<std::collections::HashSet<_>>();
    for definition in mcp {
        if names.insert(definition.name.clone()) {
            result.push(definition_to_responses(&definition));
        }
    }
    result
}
