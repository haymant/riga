import type {
  Attachment,
  ActiveRun,
  Catalog,
  CreateSessionRequest,
  GitChange,
  GitCommit,
  GitCommitResult,
  GitPushResult,
  Health,
  McpRegistryRequest,
  McpServerSummary,
  ProviderProfile,
  ProviderProfileInput,
  RigaEventEnvelope,
  RigaTransport,
  RigaTransportListeners,
  Session,
  SkillDocument,
  SkillInput,
  WorkspaceDiff,
  WorkspaceEntry,
  WorkspaceFile,
} from "../protocol";
import { LocalModelClient, reduceDownloadState, formatBytes } from "./local-models";
import { RigaWebSocketClient } from "./websocket";

export const RIGA_HTTP_TRANSPORT_VERSION = "0.1.0" as const;

export class RigaHttpClient {
  constructor(private readonly baseUrl: string) {}
  async health(): Promise<Health> { return this.request("/health"); }
  async remoteModels(providerId?: string): Promise<string[]> {
    const query = providerId ? `?provider_id=${encodeURIComponent(providerId)}` : "";
    return this.request(`/provider/models${query}`);
  }
  async providerProfiles(): Promise<ProviderProfile[]> { return this.request("/providers"); }
  async saveProviderProfile(input: ProviderProfileInput): Promise<ProviderProfile> {
    return this.request("/providers", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
  }
  async deleteProviderProfile(providerId: string): Promise<void> {
    return this.request(`/providers/${encodeURIComponent(providerId)}`, { method: "DELETE" });
  }
  async readSkill(name: string): Promise<SkillDocument> {
    return this.request(`/skills/${encodeURIComponent(name)}`);
  }
  async saveSkill(input: SkillInput): Promise<SkillDocument> {
    return this.request("/skills", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
  }
  async deleteSkill(name: string): Promise<void> {
    return this.request(`/skills/${encodeURIComponent(name)}`, { method: "DELETE" });
  }
  async listSessions(): Promise<Session[]> { return this.request("/sessions"); }
  async createSession(request: CreateSessionRequest): Promise<Session> {
    return this.request("/sessions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request) });
  }
  async sessionHistory(sessionId: string): Promise<import("../protocol").ConversationTurn[]> {
    return this.request(`/sessions/${encodeURIComponent(sessionId)}/history`);
  }
  async renameSession(sessionId: string, title: string): Promise<Session> {
    return this.request(`/sessions/${encodeURIComponent(sessionId)}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ title }) });
  }
  async workspaceEntries(sessionId: string, path: string): Promise<WorkspaceEntry[]> {
    return this.request(`/workspace/entries?session=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(path)}`);
  }
  async workspaceFile(sessionId: string, path: string): Promise<WorkspaceFile> {
    return this.request(`/workspace/file?session=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(path)}`);
  }
  async gitStatus(sessionId: string): Promise<GitChange[]> {
    return this.request(`/git/status?session=${encodeURIComponent(sessionId)}`);
  }
  async gitDiff(sessionId: string, path: string): Promise<WorkspaceDiff> {
    return this.request(`/git/diff?session=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(path)}`);
  }
  async gitLog(sessionId: string, limit = 50): Promise<GitCommit[]> {
    return this.request(`/git/log?session=${encodeURIComponent(sessionId)}&limit=${limit}`);
  }
  async gitCommitDiff(sessionId: string, commit: string): Promise<WorkspaceDiff> {
    return this.request(`/git/commit-diff?session=${encodeURIComponent(sessionId)}&commit=${encodeURIComponent(commit)}`);
  }
  async gitCommit(sessionId: string, message: string): Promise<GitCommitResult> {
    return this.request(`/git/commit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ session: sessionId, message }),
    });
  }
  async gitPush(sessionId: string): Promise<GitPushResult> {
    return this.request(`/git/push`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ session: sessionId }),
    });
  }
  async streamRunEvents(runId: string, onEvent: (event: RigaEventEnvelope) => void): Promise<void> {
    const response = await fetch(`${this.baseUrl}/runs/${encodeURIComponent(runId)}/events`, { headers: { accept: "text/event-stream" } });
    if (!response.ok || !response.body) throw new Error(`SSE request failed with ${response.status}`);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split("\n\n");
      buffer = frames.pop() ?? "";
      for (const frame of frames) {
        const data = frame.split("\n").find((line) => line.startsWith("data:"));
        if (data) onEvent(JSON.parse(data.slice(5).trim()) as RigaEventEnvelope);
      }
    }
  }
  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, init);
    if (!response.ok) {
      // Surface the server's JSON error when there is one; otherwise fall back
      // to the status so a misrouted request does not look like a parse error.
      let detail = "";
      try {
        const body = (await response.json()) as { error?: unknown };
        if (typeof body?.error === "string" && body.error.trim()) detail = `: ${body.error}`;
      } catch {
        // No JSON body (for example, a dev-server HTML fallback).
      }
      throw new Error(`RIGA request failed with ${response.status}${detail}`);
    }
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    if (!text) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new Error(`RIGA returned a non-JSON response for ${path}`);
    }
  }
}

/** Thin browser adapter: it only frames calls for riga-server. */
export class RigaHttpTransport implements RigaTransport {
  private readonly resources: RigaHttpClient;
  private readonly localModels: LocalModelClient;
  private readonly socket: RigaWebSocketClient;
  private readonly localModelUnsubscribe: () => void;
  constructor(private readonly baseUrl = "", listeners: RigaTransportListeners = {}) {
    this.resources = new RigaHttpClient(baseUrl);
    this.localModels = new LocalModelClient(baseUrl);
    this.localModelUnsubscribe = listeners.onLocalModelEvent
      ? this.localModels.subscribe(listeners.onLocalModelEvent)
      : () => undefined;
    this.socket = new RigaWebSocketClient({ url: resolveWebSocketUrl(baseUrl), ...listeners, onEvent: listeners.onEvent ?? (() => undefined) });
  }
  connect(): Promise<void> { return this.socket.connect(); }
  wake(): void { this.socket.wake(); }
  close(): void { this.localModelUnsubscribe(); this.socket.close(); }
  health(): Promise<Health> { return this.resources.health(); }
  catalog(): Promise<Catalog> { return this.request("/catalog"); }
  listSessions(): Promise<Session[]> { return this.resources.listSessions(); }
  createSession(request: CreateSessionRequest): Promise<Session> { return this.resources.createSession(request); }
  sessionHistory(sessionId: string): Promise<import("../protocol").ConversationTurn[]> { return this.resources.sessionHistory(sessionId); }
  renameSession(sessionId: string, title: string): Promise<Session> { return this.resources.renameSession(sessionId, title); }
  workspaceEntries(sessionId: string, path: string): Promise<WorkspaceEntry[]> { return this.resources.workspaceEntries(sessionId, path); }
  workspaceFile(sessionId: string, path: string): Promise<WorkspaceFile> { return this.resources.workspaceFile(sessionId, path); }
  gitStatus(sessionId: string): Promise<GitChange[]> { return this.resources.gitStatus(sessionId); }
  gitDiff(sessionId: string, path: string): Promise<WorkspaceDiff> { return this.resources.gitDiff(sessionId, path); }
  gitLog(sessionId: string, limit?: number): Promise<GitCommit[]> { return this.resources.gitLog(sessionId, limit); }
  gitCommitDiff(sessionId: string, commit: string): Promise<WorkspaceDiff> { return this.resources.gitCommitDiff(sessionId, commit); }
  gitCommit(sessionId: string, message: string): Promise<GitCommitResult> { return this.resources.gitCommit(sessionId, message); }
  gitPush(sessionId: string): Promise<GitPushResult> { return this.resources.gitPush(sessionId); }
  configureProvider(...args: Parameters<RigaWebSocketClient["configureProvider"]>): Promise<void> { return this.socket.configureProvider(...args); }
  providerProfiles(): Promise<ProviderProfile[]> { return this.resources.providerProfiles(); }
  saveProviderProfile(input: ProviderProfileInput): Promise<ProviderProfile> { return this.resources.saveProviderProfile(input); }
  deleteProviderProfile(providerId: string): Promise<void> { return this.resources.deleteProviderProfile(providerId); }
  remoteModels(providerId?: string): Promise<string[]> { return this.resources.remoteModels(providerId); }
  startRun(...args: Parameters<RigaWebSocketClient["startRun"]>): Promise<void> { return this.socket.startRun(...args); }
  resumeRun(...args: Parameters<RigaWebSocketClient["resumeRun"]>): Promise<void> { return this.socket.resumeRun(...args); }
  cancelRun(...args: Parameters<RigaWebSocketClient["cancelRun"]>): Promise<void> { return this.socket.cancelRun(...args); }
  listActiveRuns(): Promise<ActiveRun[]> { return this.socket.listActiveRuns(); }
  respondToApproval(...args: Parameters<RigaWebSocketClient["respondToApproval"]>): Promise<void> { return this.socket.respondToApproval(...args); }
  listMcpRegistry(): Promise<McpServerSummary[]> { return this.request("/mcp/registry"); }
  saveMcpRegistry(request: McpRegistryRequest): Promise<McpServerSummary[]> {
    return this.request("/mcp/registry", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request) });
  }
  deleteMcpRegistry(name: string): Promise<McpServerSummary[]> {
    return this.request(`/mcp/registry/${encodeURIComponent(name)}`, { method: "DELETE" });
  }
  readSkill(name: string): Promise<SkillDocument> { return this.resources.readSkill(name); }
  saveSkill(input: SkillInput): Promise<SkillDocument> { return this.resources.saveSkill(input); }
  deleteSkill(name: string): Promise<void> { return this.resources.deleteSkill(name); }
  async uploadAttachment(file: File, sessionId: string): Promise<Attachment> {
    const form = new FormData();
    form.append("file", file, file.name);
    // The server stores the file in the session's worktree, so it must know the
    // session; the agent's tools then read it at the returned relative path.
    return this.request(`/attachments?session=${encodeURIComponent(sessionId)}`, { method: "POST", body: form });
  }
  listLocalModels() { return this.localModels.overview(); }
  subscribeLocalModels(): () => void { return this.localModelUnsubscribe; }
  downloadModel(modelId: string): Promise<void> { return this.localModels.download(modelId); }
  cancelDownload(modelId: string): Promise<void> { return this.localModels.cancelDownload(modelId); }
  loadModel(path: string): Promise<void> { return this.localModels.load(path); }
  unloadModel(): Promise<void> { return this.localModels.unload(); }
  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, init);
    if (!response.ok) {
      const detail = await response.json().catch(() => undefined) as { error?: string } | undefined;
      throw new Error(detail?.error ?? `RIGA request failed with ${response.status}`);
    }
    return (await response.json()) as T;
  }
}

export { RigaWebSocketClient } from "./websocket";
export { LocalModelClient, formatBytes, reduceDownloadState } from "./local-models";
export type { DownloadState, LocalModelOverview, LocalModelEvent, RigaEventEnvelope } from "../protocol";

export function createHttpTransport(baseUrl = "", listeners: RigaTransportListeners = {}): RigaHttpTransport {
  return new RigaHttpTransport(baseUrl, listeners);
}

function resolveWebSocketUrl(baseUrl: string): string {
  const url = new URL(baseUrl || `${window.location.protocol}//${window.location.host}`);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = "/ws";
  return url.toString();
}
