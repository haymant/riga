import { Component, useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type SetStateAction } from "react";
import { createHttpTransport, formatBytes, reduceDownloadState } from "./http";
import type { ActiveRun, ConversationTurn, DownloadState, LocalModelOverview, ProviderProfile, ProviderProfileInput, ProviderType, RigaEventEnvelope, RigaTransport, RigaTransportListeners, Session as ProtocolSession, SkillDocument, SkillInput } from "./protocol";
import {
  BookOpen,
  Bot,
  CircleAlert,
  Check,
  ChevronDown,
  ChevronLeft,
  Square,
  Clock3,
  Code2,
  FolderOpen,
  FolderTree,
  Search,
  Server,
  Trash2,
  Wrench,
  GitBranch,
  Maximize2,
  Menu,
  MessageSquare,
  Minimize2,
  Paperclip,
  Pencil,
  Moon,
  Sun,
  Plus,
  Send,
  Settings2,
  ShieldCheck,
  TerminalSquare,
  X,
} from "lucide-react";
import "./styles.css";
import { Markdown } from "./Markdown";
import { WorkspacePanel } from "./WorkspacePanel";
import { useResizablePopover } from "./useResizablePopover";
import { DEFAULT_ASSISTANT_UI_OPTIONS, type AssistantUiOptions } from "./options";
import { RunGraphPanel } from "./RunGraphPanel";
import { conversationExportFilename, conversationJsonl, NATIVE_SLASH_COMMANDS, parseNativeSlashCommand } from "./native-commands";

// Sentinel for the composer's local-model entry. Distinct from any remote model
// id so selecting it is unambiguous.
const LOCAL_MODEL_VALUE = "__local_model__";

type ToastSeverity = "success" | "error";
type ToastNotification = { message: string; severity: ToastSeverity };

let idCounter = 0;
const TRANSCRIPT_BOTTOM_THRESHOLD = 32;

function isTranscriptAtBottom(element: HTMLElement): boolean {
  return element.scrollHeight - element.scrollTop - element.clientHeight <= TRANSCRIPT_BOTTOM_THRESHOLD;
}

/**
 * Match a free-form filter against a catalog entry.
 *
 * Every word in the query must appear somewhere in the combined text, rather
 * than requiring the entry to start with the query. Matching is also tolerant
 * of separators: `find symbol`, `find-symbol`, and `findsymbol` all find
 * `find_symbol`. This lets users find a tool without remembering its exact
 * name or the words around it in the description.
 */
function matchesCatalogQuery(query: string, ...parts: Array<string | undefined>): boolean {
  const words = query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
  if (words.length === 0) return true;
  const text = parts.filter(Boolean).join(" ").toLowerCase();
  const compactText = text.replace(/[^a-z0-9]+/gu, "");
  return words.every((word) => {
    if (text.includes(word)) return true;
    const compactWord = word.replace(/[^a-z0-9]+/gu, "");
    return compactWord.length > 0 && compactText.includes(compactWord);
  });
}

/**
 * Tauri rejects IPC calls with plain strings while HTTP rejects with `Error`
 * objects. Normalise both so a failed settings action tells the user what
 * actually went wrong instead of a generic fallback.
 */
function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error.trim()) return error;
  if (error && typeof error === "object" && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) return message;
  }
  return fallback;
}

/**
 * A unique id that works outside a secure context.
 *
 * `crypto.randomUUID` is only defined over HTTPS or localhost. A phone opening
 * the dev server at `http://<lan-ip>:1420` gets `undefined`, and calling it
 * throws — which blanked the whole app the moment a message was sent.
 * `getRandomValues` is available in insecure contexts; the counter is the last
 * resort for a browser that has no WebCrypto at all.
 */
function newId(): string {
  const webCrypto = globalThis.crypto;
  // Both calls are feature-detected *and* guarded: a WebKit webview served from
  // the `tauri://` custom scheme can expose `randomUUID` yet throw "The
  // operation is insecure" because the origin is not a secure context. A throw
  // here previously blanked the app the moment a message was sent.
  try {
    if (typeof webCrypto?.randomUUID === "function") return webCrypto.randomUUID();
  } catch {
    // fall through to the counter
  }
  try {
    if (typeof webCrypto?.getRandomValues === "function") {
      const bytes = webCrypto.getRandomValues(new Uint8Array(16));
      bytes[6] = (bytes[6] & 0x0f) | 0x40;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
  } catch {
    // fall through to the counter
  }
  idCounter += 1;
  return `id-${Date.now().toString(36)}-${idCounter.toString(36)}`;
}


type Role = "user" | "assistant" | "system";
type Session = ProtocolSession & { meta: string; active?: boolean };
type TranscriptItem =
  | { id: string; role: Role; text: string; time: string }
  | { id: string; role: "reasoning"; text: string; time: string }
  | { id: string; role: "tool"; callId?: string; taskId?: string; name: string; command: string; status: "running" | "done" | "error"; output: string; time: string };
type TranscriptBlock = TranscriptItem | { id: string; role: "timeline"; items: Extract<TranscriptItem, { role: "tool" }>[] };
type CatalogItem = { id: string; kind: string; description: string; insert_text: string; requires_approval: boolean };
type SkillSummary = { name: string; description: string; path: string; body?: string };
type AgentSummary = { name: string; aliases: string[]; purpose: string; read_only: boolean };
type FileCandidate = { name: string; path: string };
type McpServerSummary = { name: string; command: string; args?: string[]; tools: string[]; transport?: "stdio" | "http"; url?: string; api_key_configured?: boolean };
type ConnectorDraft = { name: string; transport: "stdio" | "http"; command: string; args: string; url: string; apiKey: string };
type CatalogLayer = "root" | "connectors";
type CatalogScope = "tools" | "skills" | "mcp" | null;
type SettingsSection = "models" | "skills" | "mcp";
type ReasoningEffort = "low" | "medium" | "high";
type Attachment = { name: string; path: string; size: number };
type PlanStep = { id?: string; label: string; description?: string };
type AgentPlanState = { title: string; steps: PlanStep[]; active_index: number };
type TodoStatus = "pending" | "active" | "done" | "failed" | "cancelled";
type TodoItemState = { id: string; text: string; description?: string; status: TodoStatus; reason?: string };
type TodoListState = { title?: string; revision?: number; items: TodoItemState[] };
type AgentTaskView = { id: string; agent: string; description: string; state: "pending" | "running" | "waiting" | "blocked" | "done" | "failed"; result?: string; progress?: number; blockedBy?: string[]; elapsedMs?: number };
type GraphLens = "execution" | "evidence" | "knowledge";
type EvidenceView = { id: string; claim: string; source_ref: string; confidence: number; task_id?: string };
type KnowledgeView = { id: string; fact: string; source_run_id: string; confidence: number };
type GraphNodeView = { id: string; profile: string; description: string; prompt: string; depends_on: string[]; state: AgentTaskView["state"]; progress?: number; blockedBy?: string[] };
type PendingApproval = { approvalId: string; tool: string; summary: string };

const NEW_SESSION_TITLE = "New session";

function transcriptFromHistory(turns: ConversationTurn[]): TranscriptItem[] {
  return turns.map((turn, index): TranscriptItem => {
    const role: Role | "reasoning" = turn.role === "assistant" ? "assistant" : turn.role === "reasoning" ? "reasoning" : "user";
    return { id: `history-${index}`, role, text: turn.content, time: "" };
  });
}

function sessionTitleFromResponse(response: string): string {
  const firstLine = response.split(/\r?\n/u).map((line) => line.trim()).find(Boolean) ?? "";
  const cleaned = firstLine.replace(/^\s*[#>*-]+\s*/u, "").replace(/[`*_]/gu, "").trim();
  const firstSentence = cleaned.match(/^.{1,160}?[.!?](?:\s|$)/u)?.[0]?.trim() ?? cleaned;
  const characters = Array.from(firstSentence);
  return characters.length > 80 ? `${characters.slice(0, 79).join("")}…` : firstSentence.slice(0, 80);
}

function loadLocal<T>(key: string, fallback: T): T {
  try {
    const stored = window.localStorage.getItem(key);
    return stored ? (JSON.parse(stored) as T) : fallback;
  } catch {
    return fallback;
  }
}

function isNarrowViewport(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(max-width: 760px)").matches
    : false;
}

export type AssistantUIProps = AssistantUiOptions & {
  /** Supply a transport explicitly for desktop, tests, or another host runtime. */
  transport?: RigaTransport;
  /** Create a transport after the UI installs its event listeners. */
  transportFactory?: (listeners: RigaTransportListeners) => RigaTransport;
};

function AssistantUIInner({
  showSessionHistoryButton = DEFAULT_ASSISTANT_UI_OPTIONS.showSessionHistoryButton,
  showHeader = DEFAULT_ASSISTANT_UI_OPTIONS.showHeader,
  theme: controlledTheme,
  fullWidth: initialFullWidth = DEFAULT_ASSISTANT_UI_OPTIONS.fullWidth,
  serverUrl,
  transport: suppliedTransport,
  transportFactory,
}: AssistantUIProps = {}) {
  const [sessions, setSessions] = useState<Session[]>([]);
  const [sessionTranscripts, setSessionTranscripts] = useState<Record<string, TranscriptItem[]>>({});
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [draft, setDraft] = useState("");
  const [composerHistory, setComposerHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [isRunning, setIsRunning] = useState(false);
  const [pendingApproval, setPendingApproval] = useState<PendingApproval | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [toast, setToastState] = useState<ToastNotification | null>(null);
  const setToast = useCallback((message: string | null, severity: ToastSeverity = "success") => {
    setToastState(message === null ? null : { message, severity });
  }, []);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("models");
  // The workspace popover: null when closed, otherwise which pane it shows.
  const [workspaceView, setWorkspaceView] = useState<null | "files" | "git">(null);
  // Resizable popovers: the size is remembered per panel.
  const historyPopover = useResizablePopover("history", { width: 420, height: 460 }, { width: 300, height: 240 });
  const settingsPopover = useResizablePopover("settings", { width: 820, height: 700 }, { width: 360, height: 360 });
  const [providerEndpoint, setProviderEndpoint] = useState("");
  const [providerApiKey, setProviderApiKey] = useState("");
  const [providerModel, setProviderModel] = useState("");
  const [remoteModels, setRemoteModels] = useState<string[]>([]);
  const [providerProfiles, setProviderProfiles] = useState<ProviderProfile[]>([]);
  const [providerModelsById, setProviderModelsById] = useState<Record<string, string[]>>({});
  const [activeProviderId, setActiveProviderId] = useState<string | undefined>();
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>("low");
  // The settings tab the user is editing. Distinct from `providerKind`, which is
  // the backend runs actually use: they diverge as soon as the user opens
  // Settings while a local model is active.
  const [providerMode, setProviderMode] = useState<"remote" | "local">("remote");
  const [providerKind, setProviderKind] = useState<"remote" | "local">("remote");
  // Which remote API the form will call. Defaults to the OpenAI-compatible chat
  // contract; the Responses API is opt-in.
  const [providerApi, setProviderApi] = useState<"chat" | "responses">("chat");
  const [providerType, setProviderType] = useState<ProviderType>("open_ai_compatible");
  // Optional cheaper model for read-only subagents (explore/plan/review).
  const [subagentModel, setSubagentModel] = useState("");
  const [localModels, setLocalModels] = useState<LocalModelOverview | null>(null);
  const [downloads, setDownloads] = useState<Record<string, DownloadState>>({});
  const [modelBusy, setModelBusy] = useState<string | null>(null);
  const [modelError, setModelError] = useState<string | null>(null);
  // The agent's live plan and working list, driven by PlanUpdated/TodoUpdated
  // frames. Pinned above the composer so they stay visible as the transcript
  // scrolls, and durable across turns until the agent rewrites them.
  const [agentPlan, setAgentPlan] = useState<AgentPlanState | null>(null);
  const [agentTodos, setAgentTodos] = useState<TodoListState | null>(null);
  const [agentTasks, setAgentTasks] = useState<AgentTaskView[]>([]);
  const [graphNodes, setGraphNodes] = useState<GraphNodeView[]>([]);
  const [runIds, setRunIds] = useState<string[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [activeRuns, setActiveRuns] = useState<ActiveRun[]>([]);
  const [graphLens, setGraphLens] = useState<GraphLens>("execution");
  const [focusNode, setFocusNode] = useState<string | null>(null);
  const [evidence, setEvidence] = useState<EvidenceView[]>([]);
  const [knowledge, setKnowledge] = useState<KnowledgeView[]>([]);
  const [runDeckCollapsed, setRunDeckCollapsed] = useState(() => loadLocal("riga.run-deck.default.collapsed", true));
  const [internalTheme, setInternalTheme] = useState<"dark" | "light">(() => loadLocal("riga.theme.v1", "dark"));
  // The host may own the theme (e.g. fina-builder's light/dark switch); otherwise
  // RIGA manages it itself.
  const theme = controlledTheme ?? internalTheme;
  const [fullWidthEnabled, setFullWidthEnabled] = useState(initialFullWidth);
  const [transportStatus, setTransportStatus] = useState<"connecting" | "connected" | "closed" | "error">("connecting");
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [manualCatalog, setManualCatalog] = useState(false);
  const [catalogLayer, setCatalogLayer] = useState<CatalogLayer>("root");
  const [catalogQuery, setCatalogQuery] = useState("");
  const [catalogScope, setCatalogScope] = useState<CatalogScope>(null);
  const [editingConnector, setEditingConnector] = useState<string | "new" | null>(null);
  const [connectorDraft, setConnectorDraft] = useState<ConnectorDraft>({ name: "", transport: "stdio", command: "", args: "", url: "", apiKey: "" });
  const [catalogItems, setCatalogItems] = useState<CatalogItem[]>([]);
  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const [agents, setAgents] = useState<AgentSummary[]>([]);
  const [workspaceFiles, setWorkspaceFiles] = useState<FileCandidate[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServerSummary[]>([]);
  const transportRef = useRef<RigaTransport | null>(null);
  const activeRunIdRef = useRef<string | null>(null);
  const firstReplyRunIdsRef = useRef(new Map<string, string>());
  const catalogRef = useRef<HTMLDivElement | null>(null);
  const transcriptRef = useRef<HTMLDivElement | null>(null);
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null);
  const transcriptAutoScrollRef = useRef(true);
  // Streamed text waiting to be painted. A model emits a token at a time and each
  // one would otherwise force a full markdown re-parse, so the deltas are
  // coalesced into a single animation frame.
  const pendingTextRef = useRef<{ runId: string; sessionId: string; text: string } | null>(null);
  const textFrameRef = useRef<number | null>(null);

  const activeSession = useMemo<Session>(() => sessions.find((session) => session.active) ?? sessions[0] ?? {
    id: "",
    title: transportStatus === "connected" ? "Loading sessions…" : "Connecting…",
    workspace: ".",
    created_at: "",
    updated_at: "",
    meta: "",
  }, [sessions, transportStatus]);
  const activeSessionIdRef = useRef(activeSession.id);
  activeSessionIdRef.current = activeSession.id;
  const transcript = sessionTranscripts[activeSession.id] ?? [];
  const taskTools = useMemo(() => {
    const map: Record<string, Extract<TranscriptItem, { role: "tool" }>[]> = {};
    for (const item of transcript) {
      if (item.role === "tool" && item.taskId) (map[item.taskId] ??= []).push(item);
    }
    return map;
  }, [transcript]);
  const setTranscript = (updater: SetStateAction<TranscriptItem[]>, sessionId = activeSessionIdRef.current) => {
    if (!sessionId) return;
    setSessionTranscripts((current) => {
      const previous = current[sessionId] ?? [];
      const next = typeof updater === "function" ? updater(previous) : updater;
      return { ...current, [sessionId]: next };
    });
  };

  /**
   * Commit whatever streamed text is buffered into the transcript.
   *
   * Called from an animation frame so a run that emits deltas faster than the
   * display refresh costs one render per frame rather than one per token. The
   * markdown of a long reply is re-parsed on every render, so the difference is
   * visible once a reply grows past a few hundred tokens.
   */
  const flushStreamedText = () => {
    if (textFrameRef.current !== null) {
      window.cancelAnimationFrame(textFrameRef.current);
      textFrameRef.current = null;
    }
    const pending = pendingTextRef.current;
    if (!pending) return;
    pendingTextRef.current = null;
    setTranscript((current) => {
      const id = `stream-${pending.runId}`;
      // Matched anywhere, not just at the end: a run can emit text, call a tool,
      // then keep talking, and that continuation belongs to the same message.
      // Keying on the run id also stops a second run from appending to the
      // previous run's reply, which the old `startsWith("stream-")` test allowed.
      const at = current.findIndex((item) => item.id === id);
      if (at >= 0) {
        const item = current[at] as Extract<TranscriptItem, { role: "assistant" | "user" | "system" }>;
        const next = [...current];
        next[at] = { ...item, text: `${item.text}${pending.text}` };
        return next;
      }
      return [...current, { id, role: "assistant", text: pending.text, time: "now" }];
    }, pending.sessionId);
  };

  useEffect(() => {
    // When the host controls the theme, it also owns `data-theme` (fina-builder's
    // ThemeProvider sets it), so RIGA must not fight it.
    if (!controlledTheme) {
      document.documentElement.dataset.theme = theme;
      window.localStorage.setItem("riga.theme.v1", theme);
    }
  }, [theme, controlledTheme]);

  useEffect(() => {
    const key = `riga.run-deck.${activeSession.id}`;
    transcriptAutoScrollRef.current = true;
    setRunDeckCollapsed(loadLocal(`${key}.collapsed`, true));
    setSelectedRunId(null);
    setFocusNode(null);
  }, [activeSession.id]);

  useEffect(() => {
    window.localStorage.setItem(`riga.run-deck.${activeSession.id}.collapsed`, JSON.stringify(runDeckCollapsed));
  }, [activeSession.id, runDeckCollapsed]);

  useEffect(() => {
    const transcriptElement = transcriptRef.current;
    if (!transcriptElement) return;
    const handleScroll = () => {
      transcriptAutoScrollRef.current = isTranscriptAtBottom(transcriptElement);
    };
    transcriptElement.addEventListener("scroll", handleScroll, { passive: true });
    return () => transcriptElement.removeEventListener("scroll", handleScroll);
  }, [activeSession.id]);

  useEffect(() => {
    const transcriptElement = transcriptRef.current;
    if (!transcriptElement || !transcriptAutoScrollRef.current) return;
    const frame = window.requestAnimationFrame(() => {
      transcriptElement.scrollTo({ top: transcriptElement.scrollHeight, behavior: "smooth" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [transcript, isRunning]);

  async function refreshProviderRegistry() {
    const transport = transportRef.current;
    if (!transport) return;
    try {
      const profiles = await transport.providerProfiles();
      const catalogs = await Promise.all(profiles.map(async (profile) => {
        const models = await transport.remoteModels(profile.id).catch(() => []);
        return [profile.id, Array.from(new Set([...models, profile.model].filter(Boolean)))] as const;
      }));
      setProviderProfiles(profiles);
      setProviderModelsById(Object.fromEntries(catalogs));
      setRemoteModels(catalogs.flatMap(([, models]) => models));
      if (!activeProviderId && profiles.length === 1) setActiveProviderId(profiles[0]?.id);
    } catch {
      setProviderProfiles([]);
      setProviderModelsById({});
      setRemoteModels([]);
    }
  }

  const refreshCatalog = useCallback(async () => {
    const value = await transportRef.current?.catalog();
    if (!value) return;
    setCatalogItems((value.tools as CatalogItem[] | undefined) ?? []);
    setAgents((value.agents as AgentSummary[] | undefined) ?? []);
    setWorkspaceFiles((value.files as FileCandidate[] | undefined) ?? []);
    setSkills((value.skills as SkillSummary[] | undefined) ?? []);
    setMcpServers((value.mcp_servers as McpServerSummary[] | undefined) ?? []);
  }, []);

  const allConnectors = mcpServers;
  const remoteModelGroups = useMemo(() => providerProfiles.map((profile) => [
    profile.id,
    profile.name,
    providerModelsById[profile.id] ?? [profile.model].filter(Boolean),
  ] as const), [providerModelsById, providerProfiles]);

  const triggerMatch = useMemo(() => {
    const match = draft.match(/(?:^|\s)([@/])([^\s]*)$/);
    return match ? { char: match[1], query: match[2] } : null;
  }, [draft]);
  const activeTrigger = manualCatalog ? null : triggerMatch;

  useEffect(() => {
    if (triggerMatch) {
      setCatalogOpen(true);
      setCatalogLayer("root");
      setCatalogQuery(triggerMatch.query);
    }
  }, [triggerMatch]);

  useEffect(() => {
    if (!catalogOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!catalogRef.current?.contains(event.target as Node)) setCatalogOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") { setCatalogOpen(false); setCatalogQuery(""); setCatalogLayer("root"); }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => { document.removeEventListener("pointerdown", onPointerDown); document.removeEventListener("keydown", onKeyDown); };
  }, [catalogOpen]);

  useEffect(() => {
    const listeners: RigaTransportListeners = {
      onStatus: (status) => {
        setTransportStatus(status);
        if (status !== "connected") return;
        void refreshProviderRegistry();
        void transportRef.current?.listActiveRuns().then((runs) => {
          setActiveRuns(runs);
          setRunIds((current) => Array.from(new Set([...current, ...runs.map((run) => run.run_id)])));
          const currentRun = runs.find((run) => run.session_id === activeSessionIdRef.current);
          if (currentRun && activeRunIdRef.current !== currentRun.run_id) {
            activeRunIdRef.current = currentRun.run_id;
            setSelectedRunId(currentRun.run_id);
            setIsRunning(true);
            void transportRef.current?.resumeRun(currentRun.run_id, 0);
          }
        }).catch(() => undefined);
      },
      onLocalModelEvent: (event) => {
        setDownloads((current) => reduceDownloadState(current, event));
        if (event.type === "download_finished" || event.type === "download_failed") {
          void transportRef.current?.listLocalModels().then(setLocalModels).catch(() => undefined);
        }
      },
      onProviderConfigured: (endpoint, model, effort, kind, api, subagent, providerId, registeredType) => {
        // Endpoint and model are echoed even for a local provider so the remote
        // form survives a switch to local. `kind` decides what runs use.
        setProviderEndpoint(endpoint);
        setProviderModel(model);
        setReasoningEffort(effort);
        setProviderKind(kind);
        setProviderApi(api);
        setSubagentModel(subagent);
        setActiveProviderId(providerId);
        if (registeredType) setProviderType(registeredType);
        if (kind === "remote") {
          void refreshProviderRegistry();
        }
      },
      onError: (code, message) => {
        activeRunIdRef.current = null;
        setIsRunning(false);
        if (code === "provider_persist_failed") setToast(message);
        if (code === "local_run_in_progress") setToast("A run is already active. Open Run Deck to inspect or stop it.");
        setTranscript((current) => [...current, { id: newId(), role: "system", text: `${code}: ${message}`, time: "now" }]);
      },
      onEvent: (envelope: RigaEventEnvelope) => {
        const event = envelope.event;
        if (typeof event === "object" && event !== null && "ToolCallStarted" in event) {
          const call = (event as { ToolCallStarted: { call: { call_id?: string; task_id?: string; name?: string; arguments?: unknown } } }).ToolCallStarted.call;
          // A tool call tagged with a task id belongs to a subagent, so the UI
          // nests it inside that task's card rather than the main timeline.
          setTranscript((current) => [...current, { id: envelope.event_id, role: "tool", callId: call.call_id, taskId: typeof call.task_id === "string" ? call.task_id : undefined, name: call.name ?? "tool", command: typeof call.arguments === "string" ? call.arguments : JSON.stringify(call.arguments ?? {}), status: "running", output: "Waiting for result…", time: "now" }], envelope.session_id);
        } else if (typeof event === "object" && event !== null && "ToolOutputDelta" in event) {
          const output = (event as { ToolOutputDelta: { call_id?: string; delta?: string } }).ToolOutputDelta;
          setTranscript((current) => current.map((item) => item.role === "tool" && item.callId === output.call_id
            ? { ...item, output: `${item.output === "Waiting for result…" ? "" : item.output}${output.delta ?? ""}` }
            : item), envelope.session_id);
        } else if (typeof event === "object" && event !== null && "ToolResult" in event) {
          const result = (event as { ToolResult: { result: { call_id?: string; name?: string; output?: string; ok?: boolean } } }).ToolResult.result;
          setTranscript((current) => current.map((item) => item.role === "tool" && item.callId === result.call_id ? { ...item, status: result.ok ? "done" : "error", output: result.output ?? "" } : item), envelope.session_id);
        } else if (typeof event === "object" && event !== null && "TextDelta" in event) {
          const delta = (event as { TextDelta: { delta: string } }).TextDelta.delta;
          const runId = envelope.run_id;
          const pending = pendingTextRef.current;
          if (pending && pending.runId === runId) pending.text += delta;
          else pendingTextRef.current = { runId, sessionId: envelope.session_id, text: delta };
          if (textFrameRef.current === null) {
            textFrameRef.current = window.requestAnimationFrame(flushStreamedText);
          }
        } else if (typeof event === "object" && event !== null && "ReasoningDelta" in event) {
          const delta = (event as { ReasoningDelta: { delta: string } }).ReasoningDelta.delta;
          // Reasoning streams as one collapsible block per run. Keying on the run
          // (not the event id) keeps it a single block even if a text or tool
          // frame lands between two reasoning deltas.
          setTranscript((current) => {
            const id = `reasoning-${envelope.run_id}`;
            const at = current.findIndex((item) => item.id === id);
            if (at >= 0) {
              const item = current[at] as Extract<TranscriptItem, { role: "reasoning" }>;
              const next = [...current];
              next[at] = { ...item, text: item.text + delta };
              return next;
            }
            return [...current, { id, role: "reasoning", text: delta, time: "now" }];
          }, envelope.session_id);
        } else if (typeof event === "object" && event !== null && "RunCompleted" in event) {
          // Flush before marking the run done, otherwise the tail of the reply
          // would sit in the buffer until the next frame after the spinner stops.
          flushStreamedText();
          // The final output is authoritative: a streamed reply is replaced with
          // it so any post-hoc note (a verification or truncation marker) shows.
          const finalOutput = (event as { RunCompleted: { output: string } }).RunCompleted.output;
          const finalId = `stream-${envelope.run_id}`;
          const autoSessionId = firstReplyRunIdsRef.current.get(envelope.run_id);
          firstReplyRunIdsRef.current.delete(envelope.run_id);
          if (autoSessionId && finalOutput.trim()) {
            const title = sessionTitleFromResponse(finalOutput);
            if (title) {
              void transportRef.current?.renameSession(autoSessionId, title).then((updated) => {
                setSessions((current) => current.map((session) => session.id === autoSessionId
                  ? { ...updated, meta: session.meta, active: session.active }
                  : session));
              }).catch((error: unknown) => {
                setToast(error instanceof Error ? error.message : "Could not name this session");
              });
            }
          }
          setTranscript((current) => {
            const at = current.findIndex((item) => item.id === finalId);
            // No streamed message means the token frames never reached this
            // client — a run followed only after a reconnect, because the deltas
            // are not journaled. Create the message from the completed output
            // rather than dropping the whole reply.
            if (at < 0) {
              if (!finalOutput) return current;
              return [...current, { id: finalId, role: "assistant", text: finalOutput, time: "now" }];
            }
            const item = current[at] as Extract<TranscriptItem, { role: "assistant" | "user" | "system" }>;
            if (item.text === finalOutput) return current;
            const next = [...current];
            next[at] = { ...item, text: finalOutput };
            return next;
          }, envelope.session_id);
          activeRunIdRef.current = null;
          setIsRunning(false);
          setActiveRuns((current) => current.filter((run) => run.run_id !== envelope.run_id));
        } else if (typeof event === "object" && event !== null && "RunFailed" in event) {
          flushStreamedText();
          firstReplyRunIdsRef.current.delete(envelope.run_id);
          activeRunIdRef.current = null;
          setIsRunning(false);
          setActiveRuns((current) => current.filter((run) => run.run_id !== envelope.run_id));
          setTranscript((current) => [...current, { id: envelope.event_id, role: "system", text: `Agent run failed: ${(event as { RunFailed: { message: string } }).RunFailed.message}`, time: "now" }], envelope.session_id);
        } else if (typeof event === "object" && event !== null && "RunStarted" in event) {
          if (!runIds.includes(envelope.run_id)) setRunIds((current) => current.includes(envelope.run_id) ? current : [...current, envelope.run_id]);
          setSelectedRunId(envelope.run_id);
          setGraphNodes([]);
          setAgentPlan(null);
          setAgentTodos(null);
          setAgentTasks([]);
          setEvidence([]);
          setKnowledge([]);
          setIsRunning(true);
        } else if (typeof event === "object" && event !== null && "GraphUpdated" in event) {
          const graph = (event as { GraphUpdated: { graph: { nodes: Array<{ id: string; profile: string; description: string; prompt: string; depends_on: string[] }> } } }).GraphUpdated.graph;
          setGraphNodes(graph.nodes.map((node) => ({ ...node, state: "pending" })));
        } else if (typeof event === "object" && event !== null && "TaskDependencyAdded" in event) {
          const dependency = (event as { TaskDependencyAdded: { task_id: string; depends_on: string } }).TaskDependencyAdded;
          setGraphNodes((current) => current.map((node) => node.id === dependency.task_id && !node.depends_on.includes(dependency.depends_on)
            ? { ...node, depends_on: [...node.depends_on, dependency.depends_on] }
            : node));
        } else if (typeof event === "object" && event !== null && "TaskRunnable" in event) {
          const runnable = (event as { TaskRunnable: { task_id: string } }).TaskRunnable;
          setGraphNodes((current) => current.map((node) => node.id === runnable.task_id ? { ...node, state: "pending", blockedBy: [] } : node));
          setAgentTasks((current) => current.map((task) => task.id === runnable.task_id ? { ...task, state: "pending", blockedBy: [] } : task));
        } else if (typeof event === "object" && event !== null && "TaskBlocked" in event) {
          const blocked = (event as { TaskBlocked: { task_id: string; blocked_by: string[] } }).TaskBlocked;
          setGraphNodes((current) => current.map((node) => node.id === blocked.task_id ? { ...node, state: "blocked", blockedBy: blocked.blocked_by } : node));
          setAgentTasks((current) => current.map((task) => task.id === blocked.task_id ? { ...task, state: "blocked", blockedBy: blocked.blocked_by } : task));
        } else if (typeof event === "object" && event !== null && "EvidenceAdded" in event) {
          const item = (event as { EvidenceAdded: { evidence: EvidenceView } }).EvidenceAdded.evidence;
          setEvidence((current) => [...current.filter((value) => value.id !== item.id), item]);
        } else if (typeof event === "object" && event !== null && "KnowledgeCreated" in event) {
          const item = (event as { KnowledgeCreated: { knowledge: KnowledgeView } }).KnowledgeCreated.knowledge;
          setKnowledge((current) => [...current.filter((value) => value.id !== item.id), item]);
        } else if (typeof event === "object" && event !== null && "PlanUpdated" in event) {
          setAgentPlan((event as { PlanUpdated: { plan: AgentPlanState } }).PlanUpdated.plan);
        } else if (typeof event === "object" && event !== null && "TodoUpdated" in event) {
          setAgentTodos((event as { TodoUpdated: { list: TodoListState } }).TodoUpdated.list);
        } else if (typeof event === "object" && event !== null && "TaskStarted" in event) {
          const task = (event as { TaskStarted: { task: { id: string; agent: string; description: string } } }).TaskStarted.task;
          setAgentTasks((current) => [...current.filter((item) => item.id !== task.id), { id: task.id, agent: task.agent, description: task.description, state: "running" }]);
          setGraphNodes((current) => current.map((node) => node.id === task.id ? { ...node, state: "running" } : node));
        } else if (typeof event === "object" && event !== null && "TaskStatus" in event) {
          const status = (event as { TaskStatus: { task_id: string; state: string; elapsed_ms: number } }).TaskStatus;
          const state = taskStateToView(status.state);
          setAgentTasks((current) => current.map((task) => task.id === status.task_id ? { ...task, state, elapsedMs: status.elapsed_ms } : task));
          setGraphNodes((current) => current.map((node) => node.id === status.task_id ? { ...node, state } : node));
        } else if (typeof event === "object" && event !== null && "TaskCompleted" in event) {
          const done = (event as { TaskCompleted: { task_id: string; ok: boolean; result: string } }).TaskCompleted;
          setAgentTasks((current) => current.map((item) => item.id === done.task_id ? { ...item, state: done.ok ? "done" : "failed", result: done.result } : item));
          setGraphNodes((current) => current.map((node) => node.id === done.task_id ? { ...node, state: done.ok ? "done" : "failed" } : node));
        } else if (typeof event === "object" && event !== null && "ApprovalRequested" in event) {
          const request = (event as { ApprovalRequested: { approval_id: string; tool: string; summary: string } }).ApprovalRequested;
          setPendingApproval({ approvalId: request.approval_id, tool: request.tool, summary: request.summary });
        } else if (typeof event === "object" && event !== null && "ApprovalResolved" in event) {
          const resolved = (event as { ApprovalResolved: { approval_id: string } }).ApprovalResolved;
          setPendingApproval((current) => current && current.approvalId === resolved.approval_id ? null : current);
        }
      },
    };
    const client = suppliedTransport ?? transportFactory?.(listeners) ?? createHttpTransport(serverUrl ?? "", listeners);
    transportRef.current = client;
    void refreshCatalog().catch(() => undefined);
    client.connect().catch(() => setTransportStatus("error"));
    return () => client.close();
  }, [serverUrl, suppliedTransport, transportFactory, refreshCatalog]);

  useEffect(() => {
    if (transportStatus !== "connected") return;
    const client = transportRef.current;
    if (!client) return;
    let cancelled = false;
    void (async () => {
      try {
        let backendSessions = await client.listSessions();
        if (backendSessions.length === 0) {
          backendSessions = [await client.createSession({ title: NEW_SESSION_TITLE, workspace: "." })];
        }
        const preferred = backendSessions.find((session) => session.id === activeSessionIdRef.current) ?? backendSessions[0];
        if (!preferred) return;
        const turns = await client.sessionHistory(preferred.id);
        if (cancelled) return;
        setSessions(backendSessions.map((session) => ({
          ...session,
          meta: session.workspace,
          active: session.id === preferred.id,
        })));
        setSessionTranscripts((current) => ({ ...current, [preferred.id]: transcriptFromHistory(turns) }));

        const runs = await client.listActiveRuns();
        if (cancelled) return;
        setActiveRuns(runs);
        setRunIds((current) => Array.from(new Set([...current, ...runs.map((run) => run.run_id)])));
        const currentRun = runs.find((run) => run.session_id === preferred.id);
        if (currentRun && activeRunIdRef.current !== currentRun.run_id) {
          activeRunIdRef.current = currentRun.run_id;
          setSelectedRunId(currentRun.run_id);
          setIsRunning(true);
          void client.resumeRun(currentRun.run_id, 0);
        }
      } catch (error) {
        if (!cancelled) setToast(error instanceof Error ? error.message : "Could not load session history");
      }
    })();
    return () => { cancelled = true; };
  }, [transportStatus]);

  // A phone that was locked, a tab that was backgrounded, or a network that just
  // came back should reconnect at once rather than wait out a backoff timer that
  // may have been frozen while the page was suspended.
  useEffect(() => {
    const wake = () => transportRef.current?.wake();
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("online", wake);
    window.addEventListener("focus", wake);
    return () => {
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("online", wake);
      window.removeEventListener("focus", wake);
    };
  }, []);

  const refreshLocalModels = useMemo(() => async () => {
    try {
      setLocalModels(await transportRef.current?.listLocalModels() ?? null);
      setModelError(null);
    } catch (error) {
      setModelError(error instanceof Error ? error.message : "Local model manager is unavailable");
    }
  }, []);

  // The model manager is opened from Settings, so the catalog is fetched when
  // that panel first appears rather than on every render. The event subscription
  // is opened first and lives for the session: the server only broadcasts to
  // current subscribers, so a subscription opened at download time would miss
  // the opening progress frames.
  useEffect(() => {
    if (!settingsOpen || providerMode !== "local") return;
    void refreshLocalModels();
  }, [settingsOpen, providerMode, refreshLocalModels]);

  // Also read the local model list once the transport is up, so the composer can
  // offer the loaded model without the user having to open Settings first.
  useEffect(() => {
    if (transportStatus !== "connected") return;
    void refreshLocalModels();
  }, [transportStatus, refreshLocalModels]);

  async function runModelAction(label: string, action: () => Promise<void>) {
    setModelBusy(label);
    setModelError(null);
    try {
      await action();
      await refreshLocalModels();
    } catch (error) {
      setModelError(error instanceof Error ? error.message : `${label} failed`);
    } finally {
      setModelBusy(null);
    }
  }

  async function selectSession(id: string) {
    setSessions((current) => current.map((session) => ({ ...session, active: session.id === id })));
    setHistoryOpen(false);
    try {
      const history = await transportRef.current?.sessionHistory(id);
      if (history) setSessionTranscripts((current) => ({ ...current, [id]: transcriptFromHistory(history) }));
    } catch (error) {
      setToast(error instanceof Error ? error.message : "Could not load this session");
    }
  }

  async function createSession(title = NEW_SESSION_TITLE) {
    const client = transportRef.current;
    if (!client || transportStatus !== "connected") {
      setToast("RIGA is not connected yet.");
      return;
    }
    try {
      const next = await client.createSession({ title, workspace: activeSession.workspace || "." });
      setSessions((current) => [{ ...next, meta: next.workspace, active: true }, ...current.map((session) => ({ ...session, active: false }))]);
      setSessionTranscripts((current) => ({ ...current, [next.id]: [] }));
      setPendingApproval(null);
      setHistoryOpen(false);
      setWorkspaceView(null);
      setToast("New session created");
    } catch (error) {
      setToast(error instanceof Error ? error.message : "Could not create a session");
    }
  }

  function beginSessionRename(session: Session) {
    setEditingSessionId(session.id);
    setRenameDraft(session.title);
    setHistoryOpen(true);
  }

  async function saveSessionRename(sessionId: string) {
    const title = renameDraft.trim();
    if (!title) {
      setToast("Session name cannot be empty.");
      return;
    }
    try {
      const updated = await transportRef.current?.renameSession(sessionId, title);
      if (!updated) throw new Error("RIGA is not connected.");
      setSessions((current) => current.map((session) => session.id === sessionId
        ? { ...updated, meta: session.meta, active: session.active }
        : session));
      setEditingSessionId(null);
      setToast("Session name updated");
    } catch (error) {
      setToast(error instanceof Error ? error.message : "Could not rename this session");
    }
  }

  async function handleNativeSlashCommand(input: string): Promise<boolean> {
    const parsed = parseNativeSlashCommand(input);
    if (!parsed) return false;
    const { name, arguments: args } = parsed;
    const clearCommand = (keepCatalog = false) => {
      setDraft("");
      if (composerInputRef.current) composerInputRef.current.style.height = "auto";
      if (!keepCatalog) setCatalogOpen(false);
      setManualCatalog(keepCatalog);
      setCatalogQuery(keepCatalog ? args : "");
      if (!keepCatalog) setCatalogScope(null);
    };
    const openProviderSettings = (mode: "remote" | "local" = "remote") => {
      setSettingsOpen(true);
      setHistoryOpen(false);
      setProviderMode(mode);
      setCatalogOpen(false);
    };
    switch (name) {
      case "/model":
      case "/models": {
        const requested = args.replace(/^set\s+/iu, "").trim();
        if (!requested || requested.toLowerCase() === "list") {
          openProviderSettings("remote");
          setToast("Choose a model under its provider in Settings or the composer selector.");
        } else {
          const match = providerProfiles
            .flatMap((profile) => (providerModelsById[profile.id] ?? [profile.model]).map((model) => ({ profile, model })))
            .find(({ model }) => model === requested);
          const providerId = match?.profile.id ?? activeProviderId;
          selectComposerModel(providerId ? JSON.stringify([providerId, match?.model ?? requested]) : requested);
          setToast(`Switching to remote model ${requested}…`);
        }
        clearCommand();
        return true;
      }
      case "/export": {
        const jsonl = conversationJsonl(activeSession.id || null, activeSession.title || null, transcript);
        const fileName = conversationExportFilename(
          args,
          `riga-conversation-${new Date().toISOString().replace(/[:.]/gu, "-")}.jsonl`,
        );
        try {
          const url = URL.createObjectURL(new Blob([jsonl], { type: "application/x-ndjson" }));
          const link = document.createElement("a");
          link.href = url;
          link.download = fileName;
          link.click();
          window.setTimeout(() => URL.revokeObjectURL(url), 0);
          setToast(`Exported ${transcript.length} record${transcript.length === 1 ? "" : "s"} to ${fileName}`);
        } catch (error) {
          setToast(error instanceof Error ? `Export failed: ${error.message}` : "Export failed in this browser");
        }
        clearCommand();
        return true;
      }
      case "/tools":
        openCatalogScope("tools", args);
        clearCommand(true);
        return true;
      case "/mcp":
        openCatalogScope("mcp", args);
        clearCommand(true);
        return true;
      case "/skills":
        openCatalogScope("skills", args);
        clearCommand(true);
        return true;
      case "/settings":
        openProviderSettings("remote");
        clearCommand();
        return true;
      case "/local-models":
        openProviderSettings("local");
        clearCommand();
        return true;
      case "/new":
      case "/clear":
        clearCommand();
        if (isRunning) setToast("Wait for the active operation to finish before starting a new session.");
        else await createSession(args || NEW_SESSION_TITLE);
        return true;
      case "/resume":
      case "/sessions":
        setHistoryOpen(true);
        setSettingsOpen(false);
        clearCommand();
        return true;
      case "/rename":
        if (!activeSession.id) setToast("There is no session to rename yet.");
        else if (!args.trim()) beginSessionRename(activeSession);
        else {
          try {
            const updated = await transportRef.current?.renameSession(activeSession.id, args.trim());
            if (!updated) throw new Error("RIGA is not connected.");
            setSessions((current) => current.map((session) => session.id === activeSession.id
              ? { ...updated, meta: session.meta, active: session.active }
              : session));
            setToast("Session name updated");
          } catch (error) {
            setToast(error instanceof Error ? error.message : "Could not rename this session");
          }
        }
        clearCommand();
        return true;
      case "/status":
        setToast(`Connection ${transportStatus} · provider ${providerKind} · model ${providerModel || "not configured"} · session ${activeSession.title || "none"}`);
        clearCommand();
        return true;
      case "/help":
        setToast("Commands: /model, /export, /tools, /mcp, /skills, /settings, /local-models, /new, /resume, /rename, /status, /quit. Use @ for files and subagents.");
        clearCommand();
        return true;
      case "/exit":
      case "/quit":
        setToast("This browser UI cannot close its own tab. Close the tab to exit RIGA.");
        clearCommand();
        return true;
      default:
        return false;
    }
  }

  async function sendMessage() {
    const text = draft.trim();
    if (!text) return;
    const parsed = parseNativeSlashCommand(text);
    if (parsed && NATIVE_SLASH_COMMANDS.some((command) => command.name === parsed.name)) {
      if (await handleNativeSlashCommand(text)) return;
    }
    if (isRunning) return;
    if (!activeSession.id) {
      setToast("Wait for the session list to finish loading.");
      return;
    }
    const firstReply = activeSession.title === NEW_SESSION_TITLE
      && (sessionTranscripts[activeSession.id] ?? []).length === 0;
    const attachmentContext = attachments.length > 0
      ? `\n\nAttached files are available to read from the workspace: ${attachments.map((attachment) => attachment.path).join(", ")}`
      : "";
    const prompt = `${text}${attachmentContext}`;
    setTranscript((current) => [...current, { id: newId(), role: "user", text: prompt, time: "now" }]);
    setComposerHistory((current) => [...current.filter((entry) => entry !== text), text]);
    setHistoryIndex(-1);
    setDraft("");
    if (composerInputRef.current) composerInputRef.current.style.height = "auto";
    setAttachments([]);
    setIsRunning(true);
    setPendingApproval(null);
    if (transportRef.current && transportStatus === "connected") {
      const runId = newId();
      if (firstReply) firstReplyRunIdsRef.current.set(runId, activeSession.id);
      activeRunIdRef.current = runId;
      void transportRef.current.startRun(runId, activeSession.id, prompt).catch(() => {
        firstReplyRunIdsRef.current.delete(runId);
        activeRunIdRef.current = null;
        setTransportStatus("error");
        setIsRunning(false);
      });
      return;
    }
    setIsRunning(false);
    setTranscript((current) => [...current, { id: newId(), role: "system", text: "WebSocket is not connected. Configure a provider and wait for the connection before sending.", time: "now" }]);
  }

  function stopRun(runId = activeRunIdRef.current) {
    if (!runId) {
      setToast("No active run is available to stop.");
      return;
    }
    if (runId === activeRunIdRef.current) {
      activeRunIdRef.current = null;
      setIsRunning(false);
    }
    setActiveRuns((current) => current.filter((run) => run.run_id !== runId));
    if (runId) void transportRef.current?.cancelRun(runId);
    setToast(`Stop requested for ${runId}`);
  }


  function navigateComposerHistory(direction: "up" | "down") {
    if (composerHistory.length === 0) return;
    if (direction === "up") {
      const nextIndex = historyIndex < 0 ? composerHistory.length - 1 : Math.max(0, historyIndex - 1);
      setHistoryIndex(nextIndex);
      setDraft(composerHistory[nextIndex]);
      return;
    }
    if (historyIndex < 0) return;
    if (historyIndex >= composerHistory.length - 1) {
      setHistoryIndex(-1);
      setDraft("");
      return;
    }
    const nextIndex = historyIndex + 1;
    setHistoryIndex(nextIndex);
    setDraft(composerHistory[nextIndex]);
  }

  async function uploadAttachments(files: FileList | null) {
    if (!files?.length) return;
    for (const file of Array.from(files)) {
      try {
        const uploaded = await transportRef.current?.uploadAttachment(file, activeSession.id);
        if (!uploaded) throw new Error("transport is not connected");
        setAttachments((current) => [...current, uploaded]);
        setToast(`${file.name} uploaded to this session's workspace`);
      } catch (error) {
        setToast(error instanceof Error ? error.message : "attachment upload failed");
      }
    }
  }

  function answerApproval(approved: boolean, option: "once" | "always") {
    const pending = pendingApproval;
    if (!pending) return;
    setPendingApproval(null);
    void transportRef.current?.respondToApproval(activeRunIdRef.current ?? "", pending.approvalId, approved, option);
  }

  function selectComposerModel(selection: string) {
    if (selection === LOCAL_MODEL_VALUE) {
      // Keep the stored endpoint and model so switching back to remote does not
      // lose them; the server ignores both while `kind` is local.
      setProviderKind("local");
      if (transportStatus === "connected") {
        void transportRef.current?.configureProvider(providerEndpoint.trim(), "", providerModel.trim(), reasoningEffort, "local", providerApi, subagentModel.trim());
      }
      return;
    }
    let model = selection;
    let providerId: string | undefined;
    try {
      const parsed: unknown = JSON.parse(selection);
      if (Array.isArray(parsed) && typeof parsed[0] === "string" && typeof parsed[1] === "string") {
        [providerId, model] = parsed as [string, string];
      }
    } catch {
      // Older clients and direct model IDs still use the current provider.
    }
    setProviderKind("remote");
    setProviderModel(model);
    if (providerId) {
      const profile = providerProfiles.find((item) => item.id === providerId);
      if (!profile) return;
      setActiveProviderId(providerId);
      setProviderEndpoint(profile.endpoint);
      setProviderApi(profile.api);
      setProviderType(profile.provider_type);
      setReasoningEffort(profile.reasoning_effort);
      setSubagentModel(profile.subagent_model ?? "");
      if (transportStatus === "connected") {
        void transportRef.current?.configureProvider(profile.endpoint, "", model, profile.reasoning_effort, "remote", profile.api, profile.subagent_model ?? "", profile.id, profile.provider_type);
      }
    } else if (model && providerEndpoint.trim() && transportStatus === "connected") {
      void transportRef.current?.configureProvider(providerEndpoint.trim(), "", model, reasoningEffort, "remote", providerApi, subagentModel.trim());
    }
  }

  function insertCatalog(text: string) {
    setDraft((current) => {
      if (activeTrigger) return current.replace(/(?:^|\s)([@/])([^\s]*)$/, (match) => `${match.startsWith(" ") ? " " : ""}${text}`);
      return `${current}${current ? "\n" : ""}${text}`;
    });
    setCatalogOpen(false);
    setManualCatalog(false);
    setCatalogQuery("");
    setCatalogLayer("root");
    setCatalogScope(null);
  }

  function closeCatalogMenu() {
    setCatalogOpen(false);
    setManualCatalog(false);
    setCatalogQuery("");
    setCatalogScope(null);
  }

  function openCatalogScope(scope: Exclude<CatalogScope, null>, query = "") {
    setCatalogOpen(true);
    setManualCatalog(true);
    setCatalogScope(scope);
    setCatalogQuery(query);
    setCatalogLayer(scope === "mcp" ? "connectors" : "root");
    setHistoryOpen(false);
    setSettingsOpen(false);
  }

  function openConnectorEditor(server?: McpServerSummary) {
    setEditingConnector(server?.name ?? "new");
    setConnectorDraft({ name: server?.name ?? "", transport: server?.transport ?? (server?.url ? "http" : "stdio"), command: server?.command === "unknown" ? "" : server?.command ?? "", args: server?.args?.join(" ") ?? "", url: server?.url ?? "", apiKey: "" });
  }

  async function saveConnector() {
    const name = connectorDraft.name.trim();
    if (!name || (connectorDraft.transport === "stdio" ? !connectorDraft.command.trim() : !connectorDraft.url.trim())) {
      setToast("Connector name and transport details are required");
      return;
    }
    try {
      const payload = await transportRef.current?.saveMcpRegistry({ name, transport: connectorDraft.transport, command: connectorDraft.transport === "stdio" ? connectorDraft.command.trim() : undefined, args: connectorDraft.args.trim() ? connectorDraft.args.trim().split(/\s+/) : [], url: connectorDraft.transport === "http" ? connectorDraft.url.trim() : undefined, api_key: connectorDraft.transport === "http" ? connectorDraft.apiKey.trim() || undefined : undefined });
      if (!payload) { setToast("Connector could not be persisted: transport is unavailable"); return; }
      const updated = payload;
      setMcpServers(updated);
      setEditingConnector(null);
      setToast(`Connector ${name} saved`);
    } catch {
      setToast("Connector could not be persisted: RIGA server is unavailable");
    }
  }

  const searchableItems = useMemo(() => {
    const query = catalogQuery.trim();
    const tools = catalogItems.filter((item) => matchesCatalogQuery(query, item.id, item.description));
    const skillItems = skills.filter((skill) => matchesCatalogQuery(query, skill.name, skill.description));
    const connectorItems = allConnectors.filter((server) => matchesCatalogQuery(query, server.name, server.command, server.url ?? ""));
    const files = [...workspaceFiles, ...attachments.map((file) => ({ name: file.name, path: file.path }))]
      .filter((file, index, list) => list.findIndex((candidate) => candidate.path === file.path) === index)
      .filter((file) => matchesCatalogQuery(query, file.name, file.path));
    const agentItems = agents.filter((agent) => matchesCatalogQuery(query, agent.name, agent.aliases.join(" "), agent.purpose));
    return { tools, skills: skillItems, connectors: connectorItems, files, agents: agentItems };
  }, [agents, allConnectors, attachments, catalogItems, catalogQuery, skills, workspaceFiles]);

  // Slash suggestions filter on whatever the user has typed, whether that is
  // still in the composer or has moved into the menu's filter field.
  const slashQuery = (catalogQuery || activeTrigger?.query || "").trim();
  const nativeCommandItems: CatalogItem[] = activeTrigger?.char === "/"
    ? NATIVE_SLASH_COMMANDS.filter((command) => matchesCatalogQuery(slashQuery, command.name, command.description)).map((command) => ({
      id: command.name.slice(1),
      kind: "native_command",
      description: command.description,
      insert_text: `${command.name} `,
      requires_approval: false,
    }))
    : [];
  const slashToolItems: CatalogItem[] = activeTrigger?.char === "/"
    ? catalogItems.filter((item) => matchesCatalogQuery(slashQuery, `tools/${item.id}`, item.description)).map((item) => ({
      ...item,
      id: `tools/${item.id}`,
      insert_text: item.insert_text || `Use the ${item.id} tool: `,
    }))
    : [];
  const slashSkillItems = activeTrigger?.char === "/"
    ? skills.filter((skill) => matchesCatalogQuery(slashQuery, `skills/${skill.name}`, skill.description))
    : [];
  const slashMcpItems: CatalogItem[] = activeTrigger?.char === "/"
    ? allConnectors.flatMap((server) => [
      {
        id: `mcp/${server.name}`,
        kind: "mcp_command",
        description: "Configured MCP server",
        insert_text: `Use MCP server ${server.name}: `,
        requires_approval: false,
      },
      ...server.tools.map((tool) => ({
        id: `mcp/${server.name}/${tool}`,
        kind: "mcp_command",
        description: `Tool exposed by ${server.name}`,
        insert_text: `Use the MCP tool ${server.name}/${tool}: `,
        requires_approval: false,
      })),
    ])
      .filter((item) => matchesCatalogQuery(slashQuery, item.id, item.description))
    : [];
  const menuTools = activeTrigger?.char === "@" || (catalogScope !== null && catalogScope !== "tools")
    ? []
    : activeTrigger?.char === "/"
      ? [...nativeCommandItems, ...slashToolItems, ...slashMcpItems]
      : searchableItems.tools;
  const menuSkills = activeTrigger?.char === "@" || (catalogScope !== null && catalogScope !== "skills")
    ? []
    : activeTrigger?.char === "/" ? slashSkillItems : searchableItems.skills;
  const menuConnectors = activeTrigger?.char === "/" || activeTrigger?.char === "@" || (catalogScope !== null && catalogScope !== "mcp")
    ? []
    : searchableItems.connectors;

  async function saveProvider() {
    if (providerMode === "local") {
      // An in-process GGUF reads neither the endpoint nor the key, but they are
      // sent through rather than blanked: the store keeps one config, and
      // wiping the remote settings here would lose them on the way back.
      if (!localModels?.loaded) {
        setToast("Load a local model first");
        return;
      }
      await transportRef.current?.configureProvider(providerEndpoint.trim(), "", providerModel.trim(), reasoningEffort, "local", providerApi, subagentModel.trim());
      setSettingsOpen(false);
      setToast(`Local model ready: ${localModels.loaded}`);
      return;
    }
    if (!providerEndpoint.trim() || !providerModel.trim()) {
      setToast("Endpoint and model are required");
      return;
    }
    await transportRef.current?.configureProvider(providerEndpoint.trim(), providerApiKey, providerModel.trim(), reasoningEffort, "remote", providerApi, subagentModel.trim());
    setSettingsOpen(false);
    setToast(`Provider saved securely: ${providerModel.trim()}`);
  }

  return (
    <div className={`app-shell theme-${theme}`}>
      <main className="main-panel">
        {showHeader ? (
          <header className="app-header">
            <div className="app-brand"><div className="brand-mark"><Code2 size={15} strokeWidth={2.6} /></div><strong>RIGA</strong><span>@rigai/assistant-ui</span></div>
            <div className="app-header-actions"><span className={transportStatus === "connected" ? "connection-pill connected" : "connection-pill"}><span /> {transportStatus}</span>{!controlledTheme && <button className="icon-button" aria-label="Toggle theme" title="Toggle theme" onClick={() => setInternalTheme((value) => value === "dark" ? "light" : "dark")}>{theme === "dark" ? <Sun size={15} /> : <Moon size={15} />}</button>}<button className={`icon-button ${fullWidthEnabled ? "selected" : ""}`} aria-label="Toggle full-width chat" title={fullWidthEnabled ? "Use centered chat width" : "Use full-width chat"} onClick={() => setFullWidthEnabled((value) => !value)}>{fullWidthEnabled ? <Minimize2 size={15} /> : <Maximize2 size={15} />}</button></div>
          </header>
        ) : null}
        <section className={`content-column${fullWidthEnabled ? " full-width" : ""}`}>
          <header className="chat-header">
            <div className="chat-session-label"><div className="chat-session-icon"><MessageSquare size={14} /></div><div><span>Session</span><strong>{activeSession.title}</strong></div><button className="icon-button session-rename-trigger" aria-label={`Rename session ${activeSession.title}`} title="Rename session" disabled={!activeSession.id} onClick={() => beginSessionRename(activeSession)}><Pencil size={13} /></button></div>
            <div className="chat-header-actions">
              {showSessionHistoryButton && <button className={`icon-button chat-header-button ${historyOpen ? "selected" : ""}`} aria-label="Open chat history" title="Open chat history" onClick={() => { setHistoryOpen((value) => !value); setSettingsOpen(false); setWorkspaceView(null); }}><Menu size={16} /></button>}
              <button className={`icon-button chat-header-button ${settingsOpen ? "selected" : ""}`} aria-label="Open settings" title="Open settings" onClick={() => { setSettingsOpen((value) => !value); setHistoryOpen(false); setWorkspaceView(null); }}><Settings2 size={16} /></button>
              <button className="icon-button chat-header-button" aria-label="New chat" title="New chat" onClick={() => void createSession()}><Plus size={16} /></button>
              <button className={`icon-button chat-header-button ${workspaceView === "files" ? "selected" : ""}`} aria-label="Open file explorer" title="Files" onClick={() => { setWorkspaceView((value) => (value === "files" ? null : "files")); setHistoryOpen(false); setSettingsOpen(false); }}><FolderTree size={16} /></button>
              <button className={`icon-button chat-header-button ${workspaceView === "git" ? "selected" : ""}`} aria-label="Open source control" title="Source control" onClick={() => { setWorkspaceView((value) => (value === "git" ? null : "git")); setHistoryOpen(false); setSettingsOpen(false); }}><GitBranch size={16} /></button>
            </div>
            {historyOpen && <div className="chat-popover history-popover" style={historyPopover.style}><div className="chat-popover-header"><strong>Chat history</strong><button className="outline-button" onClick={() => void createSession()}><Plus size={13} /> New chat</button></div><nav className="compact-session-list" aria-label="Chat history">{sessions.map((session) => editingSessionId === session.id ? <div className="compact-session-edit" key={session.id}><input aria-label="Session name" value={renameDraft} autoFocus onChange={(event) => setRenameDraft(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); void saveSessionRename(session.id); } else if (event.key === "Escape") setEditingSessionId(null); }} /><button className="approve-button" onClick={() => void saveSessionRename(session.id)}>Save</button><button className="outline-button" onClick={() => setEditingSessionId(null)}>Cancel</button></div> : <div className={`compact-session-row ${session.active ? "active" : ""}`} key={session.id}><button className={`compact-session-item ${session.active ? "active" : ""}`} onClick={() => void selectSession(session.id)}><MessageSquare size={14} /><span><strong>{session.title}</strong><small>{session.meta}</small></span></button><button className="icon-button compact-session-rename" aria-label={`Rename ${session.title}`} title="Rename session" onClick={() => beginSessionRename(session)}><Pencil size={12} /></button></div>)}</nav>{historyPopover.handle}</div>}
            {settingsOpen && <section className="chat-popover settings-popover" style={settingsPopover.style}><div className="settings-panel-header"><div><p className="eyebrow">SETTINGS</p><h2>Workspace settings</h2><p>Manage models, skills, and MCP servers. Changes apply to the next run; API keys stay encrypted server-side and are never returned to the browser.</p></div><button className="icon-button" aria-label="Close settings" onClick={() => setSettingsOpen(false)}><X size={17} /></button></div><nav className="settings-tabs" aria-label="Settings sections"><button className={settingsSection === "models" ? "selected" : ""} onClick={() => setSettingsSection("models")}>Models</button><button className={settingsSection === "skills" ? "selected" : ""} onClick={() => setSettingsSection("skills")}>Skills</button><button className={settingsSection === "mcp" ? "selected" : ""} onClick={() => setSettingsSection("mcp")}>MCP servers</button></nav>{settingsSection === "models" ? <div className="settings-section"><div className="settings-section-heading"><strong>Connect your model.</strong><span>Choose a saved provider profile or a local GGUF model.</span></div><div className="provider-tabs"><button className={providerMode === "remote" ? "selected" : ""} onClick={() => setProviderMode("remote")}>OpenAI-compatible / OpenCode Go</button><button className={providerMode === "local" ? "selected" : ""} onClick={() => setProviderMode("local")}>Local GGUF model</button></div>{providerMode === "remote" ? <ProviderProfilesManager transport={transportRef.current} connected={transportStatus === "connected"} activeProviderId={activeProviderId} onActivated={(profile, model) => { setActiveProviderId(profile.id); setProviderEndpoint(profile.endpoint); setProviderModel(model); setProviderApi(profile.api); setProviderType(profile.provider_type); setProviderKind("remote"); setReasoningEffort(profile.reasoning_effort); setSubagentModel(profile.subagent_model ?? ""); }} onRegistryChanged={() => { void refreshProviderRegistry(); }} onToast={setToast} /> : <div className="local-model-panel"><div className="local-model-head"><div className="tool-symbol"><Bot size={17} /></div><div><strong>Local GGUF models</strong><p>Download a curated GGUF and run it in this process through llama.cpp. Runs on {localModels?.accelerator ?? "the local CPU"}{localModels?.accelerator?.includes("CPU") ? " — build with `--features cuda` for GPU offload." : "."}</p></div></div>{modelError && <p className="model-error">{modelError}</p>}<div className="model-section"><div className="model-section-title"><span>Downloaded</span><button className="outline-button" onClick={() => void refreshLocalModels()} disabled={modelBusy !== null}>Refresh</button></div>{!localModels && <p className="model-empty">Loading the model manager…</p>}{localModels?.installed.length === 0 && <p className="model-empty">No models yet. Download one below; it is verified against a pinned SHA-256 before use.</p>}{localModels?.installed.map((model) => { const state = downloads[model.id]; return <div className="model-row" key={model.path}><div className="model-row-main"><strong>{model.name}</strong><span>{formatBytes(model.size_bytes)} · {model.curated ? model.recommended_context ? `${model.recommended_context >= 1024 ? `${Math.round(model.recommended_context / 1024)}k` : model.recommended_context} ctx` : "curated GGUF" : "local GGUF"}</span></div><div className="model-row-actions">{state?.phase === "downloading" && <button className="outline-button" onClick={() => void runModelAction("cancel", async () => { await transportRef.current?.cancelDownload(model.id); })} disabled={modelBusy !== null}>{state.percent.toFixed(0)}% · Cancel</button>}{localModels.loaded === model.file_name ? <span className="model-loaded">Loaded</span> : <button className="approve-button" onClick={() => void runModelAction("load", async () => { await transportRef.current?.loadModel(model.path); })} disabled={modelBusy !== null}>{modelBusy === "load" ? "Loading…" : "Load"}</button>}</div>{state?.phase === "downloading" && <div className="model-progress"><span style={{ width: `${Math.max(2, state.percent)}%` }} /></div>}{state?.phase === "failed" && <p className="model-error">{state.message}</p>}</div>; })}{localModels && <div className="model-section-title"><span>Curated catalog</span></div>}{localModels?.catalog.map((model) => { const state = downloads[model.id]; const already = localModels.installed.some((installed) => installed.id === model.id); return <div className="model-row" key={model.id}><div className="model-row-main"><strong>{model.name}</strong><span>{formatBytes(model.size_bytes)} · {model.quant} · {Math.round(model.recommended_context / 1024)}k ctx · <a href={model.license_url} target="_blank" rel="noreferrer">license</a></span></div><div className="model-row-actions">{already ? <span className="model-installed-tag">Installed</span> : state?.phase === "downloading" ? <button className="outline-button" onClick={() => void runModelAction("cancel", async () => { await transportRef.current?.cancelDownload(model.id); })} disabled={modelBusy !== null}>{state.percent.toFixed(0)}% · Cancel</button> : state?.phase === "finished" ? <span className="model-installed-tag">Ready</span> : <button className="approve-button" onClick={() => void runModelAction("download", async () => { await transportRef.current?.downloadModel(model.id); })} disabled={modelBusy !== null}>{modelBusy === "download" ? "Starting…" : "Download"}</button>}</div>{state?.phase === "downloading" && <div className="model-progress"><span style={{ width: `${Math.max(2, state.percent)}%` }} /></div>}{state?.phase === "failed" && <p className="model-error">{state.message}</p>}</div>; })}</div><p className="model-hint">Select the loaded Local model from the composer to use it for the next run.</p></div>}</div> : settingsSection === "skills" ? <SkillsSettings transport={transportRef.current} connected={transportStatus === "connected"} skills={skills} onChanged={refreshCatalog} onToast={setToast} /> : <McpSettings transport={transportRef.current} connected={transportStatus === "connected"} servers={mcpServers} onChanged={refreshCatalog} onToast={setToast} />}{settingsPopover.handle}</section>}
            {workspaceView && <WorkspacePanel key={`${workspaceView}:${activeSession.id}`} view={workspaceView} sessionId={activeSession.id} transport={transportRef.current} onClose={() => setWorkspaceView(null)} onToast={setToast} />}
          </header>
          <div ref={transcriptRef} className="transcript" aria-live="polite">
            {transcript.length === 0 && <div className="empty-state"><div className="empty-icon"><Bot size={26} /></div><h2>Start a coding run</h2><p>Describe the change, then review every tool action before it touches your workspace.</p></div>}
            {groupTranscript(transcript.filter((item) => !(item.role === "tool" && item.taskId))).map((block) => block.role === "timeline" ? <ToolTimeline key={block.id} items={block.items} /> : <TranscriptItemView key={block.id} item={block} />)}
            {isRunning && <ThinkingIndicator transcript={transcript} />}
          </div>

          {pendingApproval && <div className="approval-card"><div className="approval-icon"><ShieldCheck size={19} /></div><div className="approval-copy"><div className="approval-title"><strong>Approval required</strong><span>{pendingApproval.tool}</span></div><p>The agent wants to run <code>{pendingApproval.summary}</code>.</p></div><div className="approval-actions"><button className="deny-button" onClick={() => answerApproval(false, "once")}>Decline</button><button className="outline-button" onClick={() => answerApproval(true, "always")}>Always allow</button><button className="approve-button" onClick={() => answerApproval(true, "once")}><Check size={15} /> Allow once</button></div></div>}

          <div className="composer-wrap">{attachments.length > 0 && <div className="composer-attachments">{attachments.map((attachment) => <span className="attachment-chip" key={attachment.path}><Paperclip size={12} /> {attachment.name}<button type="button" aria-label={`Remove ${attachment.name}`} onClick={() => setAttachments((current) => current.filter((item) => item.path !== attachment.path))}><X size={12} /></button></span>)}</div>}{!runDeckCollapsed && <RunDeck collapsed={runDeckCollapsed} onToggle={() => setRunDeckCollapsed((value) => !value)} isRunning={isRunning} onStopRun={stopRun} activeRuns={activeRuns} lens={graphLens} onLensChange={setGraphLens} runIds={runIds} selectedRunId={selectedRunId} onRunChange={setSelectedRunId} focusNode={focusNode} onFocusNode={setFocusNode} graphNodes={graphNodes} plan={agentPlan} todos={agentTodos} tasks={agentTasks} toolRuns={taskTools} evidence={evidence} knowledge={knowledge} />}<div className="composer"><input ref={fileInputRef} className="file-input-hidden" type="file" multiple onChange={(event) => { void uploadAttachments(event.target.files); event.currentTarget.value = ""; }} /><button className="icon-button composer-icon" aria-label="Attach file" onClick={() => fileInputRef.current?.click()}><Paperclip size={17} /></button><div className="composer-model"><select aria-label="Configured model" className="composer-model-name" value={providerKind === "local" ? LOCAL_MODEL_VALUE : activeProviderId ? JSON.stringify([activeProviderId, providerModel]) : providerModel} onChange={(event) => selectComposerModel(event.target.value)}><option value="">Model</option>{localModels?.loaded && <option value={LOCAL_MODEL_VALUE}>Local · {localModels.loaded}</option>}{remoteModelGroups.map(([providerId, providerName, models]) => <optgroup key={providerId} label={providerName}>{models.map((model) => <option key={`${providerId}:${model}`} value={JSON.stringify([providerId, model])}>{model}</option>)}</optgroup>)}</select><select aria-label="Reasoning effort" value={reasoningEffort} onChange={(event) => setReasoningEffort(event.target.value as ReasoningEffort)}><option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option></select></div><button className="icon-button composer-plus" aria-label="Insert tool, skill, or MCP" onPointerDown={(event) => event.stopPropagation()} onClick={() => { setCatalogOpen((value) => !value); setManualCatalog(true); setCatalogLayer("root"); setCatalogQuery(""); }}><Plus size={17} /></button><textarea ref={composerInputRef} value={draft} onChange={(event) => { setDraft(event.target.value); event.currentTarget.style.height = "auto"; event.currentTarget.style.height = `${Math.min(event.currentTarget.scrollHeight, 168)}px`; }} onKeyDown={(event) => { if (event.key === "ArrowUp" && !event.shiftKey && !event.altKey && !event.metaKey) { event.preventDefault(); navigateComposerHistory("up"); return; } if (event.key === "ArrowDown" && !event.shiftKey && !event.altKey && !event.metaKey) { event.preventDefault(); navigateComposerHistory("down"); return; } if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); sendMessage(); } }} placeholder="Ask RIGA to make a change…" rows={1} /><button className={`send-button ${isRunning ? "stop-ready" : draft.trim() ? "send-ready" : ""}`} aria-label={isRunning ? "Stop run" : "Send message"} onClick={isRunning ? () => stopRun() : sendMessage}>{isRunning ? <Square size={14} fill="currentColor" /> : <Send size={16} />}</button></div>{catalogOpen && <div className="catalog-menu" ref={catalogRef} role="listbox">
              <div className="catalog-menu-header">{catalogLayer === "connectors" && <button className="catalog-back" aria-label="Back to insert menu" onClick={() => setCatalogLayer("root")}><ChevronLeft size={14} /></button>}<strong>{activeTrigger ? `${activeTrigger.char === "@" ? "Mention" : "Command"} suggestions` : catalogLayer === "root" ? "Insert into composer" : "Connectors"}</strong><button className="catalog-close" aria-label="Close insert menu" onClick={closeCatalogMenu}><X size={14} /></button></div>
              <input className="catalog-search" autoFocus={catalogOpen && !activeTrigger} value={catalogQuery} onChange={(event) => setCatalogQuery(event.target.value)} placeholder={activeTrigger ? `Filter ${activeTrigger.char === "@" ? "files or agents" : "commands, tools, and skills"}…` : "Search tools, skills, connectors…"} aria-label="Search composer insert menu" />
              {editingConnector ? <div className="connector-form"><label>Name<input value={connectorDraft.name} onChange={(event) => setConnectorDraft({ ...connectorDraft, name: event.target.value })} placeholder="my-server" /></label><label>Transport<select value={connectorDraft.transport} onChange={(event) => setConnectorDraft({ ...connectorDraft, transport: event.target.value as "stdio" | "http" })}><option value="stdio">stdio process</option><option value="http">HTTP stream</option></select></label>{connectorDraft.transport === "stdio" ? <><label>Command<input value={connectorDraft.command} onChange={(event) => setConnectorDraft({ ...connectorDraft, command: event.target.value })} placeholder="riga-server" /></label><label>Arguments<input value={connectorDraft.args} onChange={(event) => setConnectorDraft({ ...connectorDraft, args: event.target.value })} placeholder="mcp-health-stdio" /></label></> : <><label>HTTP stream URL<input value={connectorDraft.url} onChange={(event) => setConnectorDraft({ ...connectorDraft, url: event.target.value })} placeholder="http://127.0.0.1:8787/mcp/health" /></label><label>API key<input type="password" value={connectorDraft.apiKey} onChange={(event) => setConnectorDraft({ ...connectorDraft, apiKey: event.target.value })} placeholder="RIGA_MCP_HEALTH_API_KEY (optional)" autoComplete="off" /></label></>}<div className="connector-form-actions"><button className="outline-button" onClick={() => setEditingConnector(null)}>Cancel</button><button className="approve-button" onClick={saveConnector}><Check size={14} /> Save connector</button></div></div> : <>{catalogLayer === "root" && !activeTrigger && !catalogQuery && <><small>Connectors</small><button className="catalog-category" onClick={() => setCatalogLayer("connectors")}><span><FolderOpen size={14} /> MCP connectors</span><em>{allConnectors.length} registered <ChevronDown size={13} /></em></button><small>Built-in tools</small></>}{(catalogLayer === "connectors" || catalogQuery || activeTrigger?.char === "/" || activeTrigger?.char === "@") && <>{catalogLayer === "connectors" && <div className="catalog-inline-actions"><button className="catalog-category" onClick={() => openConnectorEditor()}><span><Plus size={14} /> Add connector</span><em>stdio or HTTP stream</em></button></div>}{menuConnectors.map((server) => <button className="catalog-item" key={`connector-${server.name}`} onClick={() => insertCatalog(`Use MCP server ${server.name}: `)}><span>mcp/{server.name}</span><em>{server.transport === "http" ? server.url : server.command}<button type="button" className="catalog-edit" aria-label={`Edit ${server.name}`} onClick={(event) => { event.stopPropagation(); openConnectorEditor(server); }}><Pencil size={12} /></button></em></button>)}</>}{(catalogLayer === "root" || catalogLayer === "connectors" || catalogQuery || activeTrigger) && <>{menuTools.length > 0 && <small>{activeTrigger?.char === "/" ? "Commands and tools" : "Built-in tools"}</small>}{menuTools.map((item) => <button className="catalog-item" key={item.id} onClick={() => insertCatalog(activeTrigger?.char === "@" ? `@${item.id} ` : activeTrigger?.char === "/" ? item.insert_text || `Use the ${item.id} tool: ` : item.insert_text)}><span>{activeTrigger?.char === "/" ? `/${item.id}` : item.id}</span><em>{item.description}</em></button>)}{menuSkills.length > 0 && <small>{activeTrigger?.char === "/" ? "Skills" : "Skills and agents"}</small>}{menuSkills.map((skill) => <button className="catalog-item" key={skill.name} onClick={() => insertCatalog(activeTrigger?.char === "@" ? `@${skill.name} ` : activeTrigger?.char === "/" ? `Use the ${skill.name} skill: ` : `Use the skill tool with name ${skill.name}: `)}><span>{activeTrigger?.char === "@" ? `@${skill.name}` : activeTrigger?.char === "/" ? `/skills/${skill.name}` : `skill/${skill.name}`}</span><em>{skill.description}</em></button>)}{activeTrigger?.char === "@" && searchableItems.agents.length > 0 && <><small>Agents</small>{searchableItems.agents.map((agent) => <button className="catalog-item" key={`agent-${agent.name}`} onClick={() => insertCatalog(`@${agent.name} `)}><span>@{agent.name}</span><em>{agent.purpose}</em></button>)}</>}{activeTrigger?.char === "@" && searchableItems.files.length > 0 && <><small>Files</small>{searchableItems.files.map((file) => <button className="catalog-item" key={file.path} onClick={() => insertCatalog(`@${file.path} `)}><span>@{file.name}</span><em>{file.path}</em></button>)}</>}</>}</>}
              {(catalogQuery || activeTrigger?.query) && menuTools.length + menuSkills.length + menuConnectors.length + searchableItems.files.length + searchableItems.agents.length === 0 && <div className="catalog-empty">No matching tools, skills, or connectors.</div>}
            </div>}<div className="composer-footer"><span><kbd>Enter</kbd> send · <kbd>Shift Enter</kbd> newline · <kbd>↑↓</kbd> history</span>{runDeckCollapsed && <RunDeck collapsed={runDeckCollapsed} onToggle={() => setRunDeckCollapsed((value) => !value)} isRunning={isRunning} onStopRun={stopRun} activeRuns={activeRuns} lens={graphLens} onLensChange={setGraphLens} runIds={runIds} selectedRunId={selectedRunId} onRunChange={setSelectedRunId} focusNode={focusNode} onFocusNode={setFocusNode} graphNodes={graphNodes} plan={agentPlan} todos={agentTodos} tasks={agentTasks} toolRuns={taskTools} evidence={evidence} knowledge={knowledge} />}<span>RIGA Kernel · local</span></div></div>
        </section>
      </main>
              {toast && <div className={`toast ${toast.severity}`} role={toast.severity === "error" ? "alert" : "status"} aria-live={toast.severity === "error" ? "assertive" : "polite"}><span className="toast-icon" aria-hidden="true">{toast.severity === "error" ? <CircleAlert size={15} /> : <Check size={15} />}</span><span>{toast.message}</span><button type="button" className="toast-dismiss" aria-label="Dismiss notification" onClick={() => setToast(null)}><X size={13} /></button></div>}
    </div>
  );
}

function groupTranscript(items: TranscriptItem[]): TranscriptBlock[] {
  const blocks: TranscriptBlock[] = [];
  for (const item of items) {
    if (item.role === "tool") {
      const previous = blocks.at(-1);
      if (previous?.role === "timeline") {
        previous.items.push(item);
      } else {
        blocks.push({ id: `timeline-${item.id}`, role: "timeline", items: [item] });
      }
    } else {
      blocks.push(item);
    }
  }
  return blocks;
}

function ToolTimeline({ items }: { items: Extract<TranscriptItem, { role: "tool" }>[] }) {
  const running = items.some((item) => item.status === "running");
  const failed = items.some((item) => item.status === "error");
  return <details className="tool-timeline" aria-label="Agent tool timeline" open>
    <summary className="timeline-header"><div className="timeline-title"><Clock3 size={14} /><strong>{running ? "Working through tools" : failed ? "Tool run failed" : "Tool timeline"}</strong><span>{items.length} {items.length === 1 ? "step" : "steps"}</span></div><span className={`timeline-status ${running ? "running" : failed ? "error" : "complete"}`}>{running ? "Running" : failed ? "Needs attention" : "Completed"}</span></summary>
    <div className="timeline-rail">{items.map((item) => <ToolCallView key={item.id} item={item} />)}</div>
  </details>;
}

// Verb pair per tool, so a call reads as an action ("Read", "Ran") rather than
// its wire name. The settled verb shows once done, the active one while running.
const TOOL_VERBS: Record<string, [string, string]> = {
  read: ["Read", "Reading"],
  write: ["Wrote", "Writing"],
  glob: ["Listed", "Listing"],
  grep: ["Searched", "Searching"],
  bash: ["Ran", "Running"],
  shell: ["Ran", "Running"],
  web: ["Fetched", "Fetching"],
  task: ["Delegated", "Delegating"],
  skill: ["Ran skill", "Running skill"],
};

/** Parse a tool call's argument JSON, tolerating a non-object or invalid payload. */
function toolArguments(command: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(command) as unknown;
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The primary argument, shown as the disclosure's chip (path, command, query…). */
function primaryToolArgument(args: Record<string, unknown>): string {
  for (const key of ["path", "command", "pattern", "query", "url", "agent", "name"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  for (const value of Object.values(args)) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

// One tool invocation as the assistant-ui tool-call element: a single collapsed
// line (verb, primary-argument chip, status) that expands to the raw request and
// result. Never the `<tool_call>` payload the model emitted.
function ToolCallView({ item }: { item: Extract<TranscriptItem, { role: "tool" }> }) {
  const terminal = item.name === "bash" || item.name === "shell";
  const [verb, activeVerb] = TOOL_VERBS[item.name] ?? ["Called", "Calling"];
  const query = primaryToolArgument(toolArguments(item.command));
  const running = item.status === "running";
  const failed = item.status === "error";
  return <details className={`tool-card ${terminal ? "terminal-tool" : ""}`}>
    <summary className="tool-card-top">
      <div className="tool-symbol"><TerminalSquare size={15} /></div>
      <div><strong>{running ? activeVerb : verb}</strong><span className="tool-call-query" title={query || item.name}>{query || item.name}</span></div>
      <span className={`tool-status ${item.status}`}><span /> {running ? "Running" : failed ? "Failed" : "Completed"}</span>
    </summary>
    <div className="tool-output"><span className="tool-output-label">Request</span>{item.command || "{}"}</div>
    <div className={`tool-output ${terminal ? "terminal-output" : ""}`}><span className="tool-output-label">{failed ? "Tool error" : terminal ? "Terminal output" : "Tool result"}</span>{item.output || (running ? "Running…" : "")}</div>
  </details>;
}

// Reasoning as the assistant-ui "reasoning" element: the model's thinking,
// shown by default and still collapsible. Opening it is the point — a closed
// `<details>` collapses the whole block to its summary bar, which reads as a
// bare grey line rather than the reasoning the user asked to see.
function ReasoningView({ item }: { item: Extract<TranscriptItem, { role: "reasoning" }> }) {
  // A reasoning model may repeat the ` thinking` tag the template already opened;
  // it is the block delimiter, not reasoning text.
  const text = item.text.replace(/^\s*<\s*think\s*>\s*/i, "").trim();
  const words = text ? text.split(/\s+/).length : 0;
  return <details className="reasoning-block" open>
    <summary className="reasoning-summary"><Bot size={13} /><strong>Reasoning</strong><span>{words} {words === 1 ? "word" : "words"}</span></summary>
    <div className="reasoning-text">{text}</div>
  </details>;
}

// The live status line while a run is in flight: what the agent is doing now and
// for how long, per the assistant-ui "thinking indicator".
function ThinkingIndicator({ transcript }: { transcript: TranscriptItem[] }) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => setSeconds((value) => value + 1), 1000);
    return () => window.clearInterval(id);
  }, []);
  const runningTool = [...transcript].reverse().find((item): item is Extract<TranscriptItem, { role: "tool" }> => item.role === "tool" && item.status === "running");
  const label = runningTool ? `${TOOL_VERBS[runningTool.name]?.[1] ?? "Running"} ${runningTool.name}` : "Thinking";
  return <div className="thinking-indicator"><span className="thinking-pulse" /><span className="thinking-label">{label}</span><span className="thinking-elapsed">{seconds}s</span></div>;
}

function TranscriptItemView({ item }: { item: TranscriptItem }) {
  if (item.role === "reasoning") return <ReasoningView item={item} />;
  if (item.role === "tool") return <ToolCallView item={item} />;
  // Only the assistant's prose is rendered as markdown. A user message is echoed
  // back verbatim on purpose: parsing it would reflow what was literally typed,
  // and the system lines are fixed UI strings with no markdown in them.
  const body = item.role === "assistant"
    ? <Markdown text={item.text} />
    : <p>{item.text}</p>;
  return <article className={`message-row ${item.role}`}><div className="message-avatar">{item.role === "assistant" ? <Bot size={15} /> : item.role === "system" ? <ShieldCheck size={15} /> : "AM"}</div><div className="message-body"><div className="message-meta"><strong>{item.role === "assistant" ? "RIGA" : item.role === "system" ? "System" : "You"}</strong><span>{item.time}</span></div>{body}</div></article>;
}

/** The plan the agent is working through, pinned above the composer. Mirrors
 * the assistant-ui AgentPlan element: a title, an "n of m" count, an
 * accessible progress bar, and one row per step with done/active/ahead state. */
function AgentPlanCard({ plan }: { plan: AgentPlanState | null }) {
  if (!plan) return null;
  const total = plan.steps.length;
  const active = Math.min(Math.max(plan.active_index, 0), total);
  const allDone = active >= total;
  return (
    <section className="agent-plan" aria-label="Agent plan">
      <div className="agent-card-head">
        <strong>{plan.title || "Plan"}</strong>
        <span>{active} of {total}</span>
      </div>
      <div className="agent-progress" role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={active}>
        <span style={{ width: `${total ? (active / total) * 100 : 0}%` }} />
      </div>
      <ul className="agent-steps">
        {plan.steps.map((step, index) => {
          const state = index < active || allDone ? "done" : index === active ? "active" : "ahead";
          return (
            <li key={step.id ?? `${index}-${step.label}`} className={`agent-step ${state}`}>
              <span className="agent-step-icon" aria-hidden>{state === "done" ? "✓" : state === "active" ? "•" : "○"}</span>
              <span>
                <span className="agent-step-label">{step.label}</span>
                {state === "active" && step.description ? <span className="agent-step-desc">{step.description}</span> : null}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** The agent's live working list. A failed item counts toward the denominator
 * but not the numerator; a cancelled item counts toward neither, matching the
 * assistant-ui TodoList ratio. */
function AgentTodoList({ list }: { list: TodoListState | null }) {
  if (!list || list.items.length === 0) return null;
  const done = list.items.filter((item) => item.status === "done").length;
  const total = list.items.filter((item) => item.status !== "cancelled").length;
  return (
    <section className="agent-todos" aria-label="Agent todo list">
      <div className="agent-card-head">
        <strong>{list.title ?? "Todos"}</strong>
        <span>{done}/{total}{list.revision ? ` · rev ${list.revision}` : ""}</span>
      </div>
      <ul className="agent-steps">
        {list.items.map((item) => (
          <li key={item.id} className={`agent-step todo-${item.status}`}>
            <span className="agent-step-icon" aria-hidden>{todoIcon(item.status)}</span>
            <span>
              <span className="agent-step-label">{item.text}</span>
              {item.reason ? <span className="agent-step-desc">{item.reason}</span>
                : item.status === "active" && item.description ? <span className="agent-step-desc">{item.description}</span> : null}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function todoIcon(status: TodoStatus): string {
  switch (status) {
    case "done": return "✓";
    case "active": return "•";
    case "failed": return "✕";
    case "cancelled": return "–";
    default: return "○";
  }
}

function taskStateToView(state: string): AgentTaskView["state"] {
  switch (state.toLowerCase()) {
    case "pending": return "pending";
    case "running": return "running";
    case "waitingforapproval": return "waiting";
    case "completed": return "done";
    case "cancelled": return "failed";
    case "failed": return "failed";
    default: return "running";
  }
}

function RunDeck({
  collapsed,
  onToggle,
  isRunning,
  onStopRun,
  activeRuns,
  lens,
  onLensChange,
  runIds,
  selectedRunId,
  onRunChange,
  focusNode,
  onFocusNode,
  graphNodes,
  plan,
  todos,
  tasks,
  toolRuns,
  evidence,
  knowledge,
}: {
  collapsed: boolean;
  onToggle: () => void;
  isRunning: boolean;
  onStopRun: (runId?: string) => void;
  activeRuns: ActiveRun[];
  lens: GraphLens;
  onLensChange: (value: GraphLens) => void;
  runIds: string[];
  selectedRunId: string | null;
  onRunChange: (value: string) => void;
  focusNode: string | null;
  onFocusNode: (value: string | null) => void;
  graphNodes: GraphNodeView[];
  plan: AgentPlanState | null;
  todos: TodoListState | null;
  tasks: AgentTaskView[];
  toolRuns: Record<string, Extract<TranscriptItem, { role: "tool" }>[] >;
  evidence: EvidenceView[];
  knowledge: KnowledgeView[];
}) {
  if (!isRunning && activeRuns.length === 0 && !plan && !todos && tasks.length === 0 && graphNodes.length === 0 && evidence.length === 0 && knowledge.length === 0) return null;
  const total = graphNodes.length || tasks.length;
  const done = tasks.filter((task) => task.state === "done" || task.state === "failed").length;
  const running = tasks.find((task) => task.state === "running" || task.state === "waiting");
  const ready = graphNodes.filter((node) => node.state === "pending" && !(node.blockedBy?.length)).length;
  const blocked = graphNodes.filter((node) => node.state === "blocked" || (node.blockedBy?.length ?? 0) > 0).length;
  return (
    <section className={`run-deck${collapsed ? " collapsed" : ""}`} aria-label="Run Deck">
      <div className="run-deck-header">
        <div className="run-deck-title"><strong>Run Deck</strong><span>{lens[0].toUpperCase() + lens.slice(1)}</span>{selectedRunId ? <span>{selectedRunId}</span> : null}</div>
        <div className="run-deck-summary-state"><strong>{done}/{total}</strong>{isRunning ? <span className="run-deck-thinking-label"><span className="run-deck-thinking" aria-hidden><i /><i /><i /></span>thinking</span> : null}{running ? <span>running {running.agent}</span> : null}{graphNodes.length > 0 ? <span>{ready} ready · {blocked} blocked</span> : null}<button type="button" className="run-deck-toggle" aria-label="Toggle Run Deck" title={collapsed ? "Expand Run Deck" : "Collapse Run Deck"} onClick={onToggle}>{collapsed ? "▸" : "▾"}</button></div>
      </div>
      {!collapsed && <div className="run-deck-body">
        {activeRuns.length > 0 && <section className="run-active-runs" aria-label="Active runs">
          <div className="agent-card-head"><strong>Active runs</strong><span>{activeRuns.length} running</span></div>
          <ul className="active-run-list">
            {activeRuns.map((run) => <li key={run.run_id}><span><strong>{run.run_id}</strong><small>{run.session_id}{run.local ? " · local" : ""}</small></span><button type="button" className="send-button stop-ready run-stop-button" aria-label={`Stop run ${run.run_id}`} onClick={() => onStopRun(run.run_id)}><Square size={12} fill="currentColor" /></button></li>)}
          </ul>
        </section>}
        {isRunning && <div className="run-deck-live-hint"><span>Streaming now. Active subagents appear below.</span><button type="button" className="send-button stop-ready run-stop-button" aria-label="Stop active run" onClick={() => onStopRun()}><Square size={13} fill="currentColor" /></button></div>}
        <div className="run-deck-controls" aria-label="Run Deck selectors">
          <div className="run-deck-lenses" role="tablist" aria-label="Graph lens">
            {(["execution", "evidence", "knowledge"] as GraphLens[]).map((value) => <button key={value} type="button" role="tab" aria-selected={lens === value} className={lens === value ? "selected" : ""} onClick={() => onLensChange(value)}>{value[0].toUpperCase() + value.slice(1)}</button>)}
          </div>
          <label className="run-deck-run-picker">Run scope<select aria-label="Run scope" value={selectedRunId ?? ""} onChange={(event) => onRunChange(event.target.value)}>{runIds.length === 0 && <option value="">Active run</option>}{runIds.map((runId) => <option key={runId} value={runId}>{runId === selectedRunId && runId === runIds[runIds.length - 1] ? `${runId} · active` : runId}</option>)}</select></label>
        </div>
        {focusNode && <div className="run-deck-breadcrumb"><button type="button" className="outline-button" onClick={() => onFocusNode(null)}>Session › Run ›</button><strong>{focusNode}</strong></div>}
        {lens === "execution" && graphNodes.length > 0 && <RunGraphPanel nodes={graphNodes} focusNode={focusNode} onFocusNode={onFocusNode} />}
        {lens === "evidence" && <EvidenceCards evidence={evidence} />}
        {lens === "knowledge" && <KnowledgeCards knowledge={knowledge} />}
        <div className="run-deck-cards"><AgentPlanCard plan={plan} /><AgentTodoList list={todos} /><AgentTaskList tasks={tasks} toolRuns={toolRuns} /></div>
      </div>}
    </section>
  );
}

function EvidenceCards({ evidence }: { evidence: EvidenceView[] }) {
  return <section className="run-evidence-cards" aria-label="Evidence cards"><div className="agent-card-head"><strong>Evidence</strong><span>{evidence.length} source{evidence.length === 1 ? "" : "s"}</span></div>{evidence.length === 0 ? <div className="run-deck-empty">No evidence attached yet.</div> : evidence.map((item) => <article className="evidence-card" key={item.id}><strong>{item.claim}</strong><code>{item.source_ref}</code><span>{item.confidence}% confidence{item.task_id ? ` · ${item.task_id}` : ""}</span></article>)}</section>;
}
function KnowledgeCards({ knowledge }: { knowledge: KnowledgeView[] }) {
  return <section className="run-knowledge-cards" aria-label="Knowledge cards"><div className="agent-card-head"><strong>Reusable knowledge</strong><span>{knowledge.length} fact{knowledge.length === 1 ? "" : "s"}</span></div>{knowledge.length === 0 ? <div className="run-deck-empty">No reusable facts yet.</div> : knowledge.map((item) => <article className="knowledge-card" key={item.id}><strong>{item.fact}</strong><span>{item.confidence}% confidence{item.source_run_id ? ` · ${item.source_run_id}` : ""}</span></article>)}</section>;
}

/** The subagents dispatched during this run. Mirrors the assistant-ui
 * SubagentList: one row per worker with its state, plus the summary it
 * returned. */
function AgentTaskList({ tasks, toolRuns }: { tasks: AgentTaskView[]; toolRuns: Record<string, Extract<TranscriptItem, { role: "tool" }>[]> }) {
  if (tasks.length === 0) return null;
  const done = tasks.filter((task) => task.state === "done" || task.state === "failed").length;
  const failed = tasks.filter((task) => task.state === "failed").length;
  return (
    <section className="agent-tasks" aria-label="Agent subagents">
      <div className="agent-card-head">
        <strong>Subagents</strong>
        <span>{done}/{tasks.length}{failed ? ` · ${failed} failed` : ""}</span>
      </div>
      <ul className="agent-steps">
        {tasks.map((task) => {
          const runs = toolRuns[task.id] ?? [];
          const state = task.state === "running" || task.state === "waiting" ? "active" : task.state === "done" ? "done" : task.state === "failed" ? "failed" : task.state === "blocked" ? "blocked" : "pending";
          return (
            <li key={task.id} className={`agent-step todo-${state}`}>
              <span className="agent-step-icon" aria-hidden>{task.state === "running" || task.state === "waiting" ? "•" : task.state === "done" ? "✓" : task.state === "failed" ? "✕" : task.state === "blocked" ? "!" : "○"}</span>
              <span className="agent-task-body">
                {runs.length === 0 ? (
                  <span className="agent-step-label">{task.agent} · {task.description}</span>
                ) : (
                  <details className="agent-task">
                    <summary className="agent-step-label">{task.agent} · {task.description} <span className="agent-step-count">{runs.length} step{runs.length === 1 ? "" : "s"}</span></summary>
                    <ul className="agent-task-tools">
                      {runs.map((run) => (
                        <li key={run.id} className={`agent-task-tool ${run.status}`}>
                          <code>{run.name}</code>
                          <span>{run.command.length > 80 ? `${run.command.slice(0, 80)}…` : run.command}</span>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
                {task.progress !== undefined ? <span className="agent-task-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={task.progress}><span style={{ width: `${Math.max(0, Math.min(100, task.progress))}%` }} /></span> : null}
                {task.blockedBy?.length ? <span className="agent-step-desc">Blocked by: {task.blockedBy.join(", ")}</span> : null}
                {task.result ? <span className="agent-step-desc">{task.result.split("\n")[0]}</span> : null}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

type ProviderProfileDraft = ProviderProfileInput;

function newProviderProfileDraft(): ProviderProfileDraft {
  return { name: "", provider_type: "open_ai_compatible", endpoint: "", model: "", reasoning_effort: "low", api: "chat", subagent_model: "", api_key: "" };
}

function providerDraftFromProfile(profile: ProviderProfile): ProviderProfileDraft {
  return { id: profile.id, name: profile.name, provider_type: profile.provider_type, endpoint: profile.endpoint, model: profile.model, reasoning_effort: profile.reasoning_effort, api: profile.api, subagent_model: profile.subagent_model ?? "", api_key: "" };
}

function SkillsSettings({
  transport,
  connected,
  skills,
  onChanged,
  onToast,
}: {
  transport: RigaTransport | null;
  connected: boolean;
  skills: SkillSummary[];
  onChanged: () => Promise<void>;
  onToast: (message: string, severity?: ToastSeverity) => void;
}) {
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<{ original: string | null; draft: SkillInput } | null>(null);
  const [busy, setBusy] = useState(false);
  const [loadingName, setLoadingName] = useState<string | null>(null);
  const filtered = useMemo(
    () => skills.filter((skill) => matchesCatalogQuery(query, skill.name, skill.description, skill.path)),
    [query, skills],
  );

  function startNew() {
    setEditing({ original: null, draft: { name: "", description: "", body: "# New skill\n\n" } });
  }

  async function startEdit(skill: SkillSummary) {
    if (!transport) return;
    setLoadingName(skill.name);
    try {
      const document = await transport.readSkill(skill.name);
      setEditing({ original: document.name, draft: { name: document.name, description: document.description, body: document.body } });
    } catch (error) {
      // The catalog already carries the Markdown body, so a failed live read
      // (for example, an older kernel without the read endpoint) should not
      // block editing entirely.
      if (typeof skill.body === "string") {
        setEditing({ original: skill.name, draft: { name: skill.name, description: skill.description, body: skill.body } });
        onToast(`Opened ${skill.name} from the catalog snapshot; the live read failed.`, "error");
      } else {
        onToast(errorMessage(error, "Could not load that skill"), "error");
      }
    } finally {
      setLoadingName(null);
    }
  }

  async function saveSkill(event: React.FormEvent) {
    event.preventDefault();
    if (!transport || !editing) return;
    const draft = {
      name: editing.draft.name.trim(),
      description: editing.draft.description.trim(),
      body: editing.draft.body.trimEnd(),
    };
    if (!draft.name || !draft.description) {
      onToast("Skill name and description are required", "error");
      return;
    }
    setBusy(true);
    try {
      const saved = await transport.saveSkill(draft);
      setEditing({ original: saved.name, draft: { name: saved.name, description: saved.description, body: saved.body } });
      await onChanged();
      onToast(`Saved skill ${saved.name}`);
    } catch (error) {
      onToast(errorMessage(error, "Skill could not be saved"), "error");
    } finally {
      setBusy(false);
    }
  }

  async function removeSkill(skill: SkillSummary) {
    if (!transport || !window.confirm(`Delete skill “${skill.name}”? Its SKILL.md file will be removed.`)) return;
    setBusy(true);
    try {
      await transport.deleteSkill(skill.name);
      if (editing?.original === skill.name) setEditing(null);
      await onChanged();
      onToast(`Deleted skill ${skill.name}`);
    } catch (error) {
      onToast(errorMessage(error, "Skill could not be deleted"), "error");
    } finally {
      setBusy(false);
    }
  }

  return <div className="settings-section settings-collection">
    <div className="settings-collection-toolbar">
      <label className="settings-search"><Search size={13} /><input aria-label="Search skills" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search skills by name, description, or path…" /></label>
      <button className="outline-button" onClick={startNew} disabled={!connected || busy}><Plus size={14} /> Add skill</button>
    </div>
    {editing && <form className="collection-editor" onSubmit={(event) => void saveSkill(event)}>
      <div className="collection-editor-head"><div><strong>{editing.original ? `Edit ${editing.original}` : "New skill"}</strong><span>{editing.original ? "Name is the skill directory and cannot be changed here." : "Create a reusable instruction set for the agent."}</span></div><button type="button" className="icon-button" aria-label="Close skill editor" onClick={() => setEditing(null)}><X size={15} /></button></div>
      <div className="collection-editor-grid">
        <label>Name<input value={editing.draft.name} disabled={Boolean(editing.original) || busy} onChange={(event) => setEditing((current) => current ? { ...current, draft: { ...current.draft, name: event.target.value } } : current)} placeholder="code-review" /></label>
        <label>Description<input value={editing.draft.description} disabled={busy} onChange={(event) => setEditing((current) => current ? { ...current, draft: { ...current.draft, description: event.target.value } } : current)} placeholder="What this skill helps the agent do" /></label>
      </div>
      <label className="collection-editor-body">Instructions<textarea rows={8} value={editing.draft.body} disabled={busy} onChange={(event) => setEditing((current) => current ? { ...current, draft: { ...current.draft, body: event.target.value } } : current)} placeholder="# Guidelines…" /></label>
      <p className="settings-hint">Saved to <code>skills/{editing.draft.name.trim() || "<name>"}/SKILL.md</code>. It becomes available as <code>/skills/{editing.draft.name.trim() || "<name>"}</code> on the next run.</p>
      <div className="collection-editor-actions"><button type="button" className="outline-button" onClick={() => setEditing(null)} disabled={busy}>Cancel</button><button type="submit" className="approve-button" disabled={busy || !editing.draft.name.trim() || !editing.draft.description.trim()}>{busy ? "Saving…" : "Save skill"}</button></div>
    </form>}
    <div className="settings-list" role="list" aria-label="Registered skills">
      {filtered.map((skill) => <article className="settings-row" role="listitem" key={skill.name}>
        <div className="settings-row-icon"><BookOpen size={16} /></div>
        <div className="settings-row-main">
          <div className="settings-row-title"><strong>{skill.name}</strong><span className="settings-badge">SKILL</span></div>
          <p>{skill.description}</p>
          <code>skills/{skill.name}/SKILL.md</code>
        </div>
        <div className="settings-row-actions">
          <button className="outline-button" onClick={() => void startEdit(skill)} disabled={!connected || busy}>{loadingName === skill.name ? "Loading…" : "Edit"}</button>
          <button className="danger-icon-button" aria-label={`Delete ${skill.name}`} title={`Delete ${skill.name}`} onClick={() => void removeSkill(skill)} disabled={!connected || busy}><Trash2 size={14} /></button>
        </div>
      </article>)}
      {filtered.length === 0 && <p className="settings-empty">{skills.length ? "No skills match that search." : "No skills registered yet. Add one to make it available to the agent."}</p>}
    </div>
  </div>;
}

type McpDraft = { name: string; transport: "stdio" | "http"; command: string; args: string; url: string; apiKey: string };

function newMcpDraft(): McpDraft {
  return { name: "", transport: "stdio", command: "", args: "", url: "", apiKey: "" };
}

function mcpDraftFromServer(server: McpServerSummary): McpDraft {
  const transport = server.transport ?? (server.url ? "http" : "stdio");
  return {
    name: server.name,
    transport,
    command: server.command === "http-stream" || server.command === "unknown" ? "" : server.command,
    args: (server.args ?? []).join(" "),
    url: server.url ?? "",
    apiKey: "",
  };
}

function isBuiltinMcpServer(server: McpServerSummary): boolean {
  return server.name.startsWith("riga-health-");
}

function McpSettings({
  transport,
  connected,
  servers,
  onChanged,
  onToast,
}: {
  transport: RigaTransport | null;
  connected: boolean;
  servers: McpServerSummary[];
  onChanged: () => Promise<void>;
  onToast: (message: string, severity?: ToastSeverity) => void;
}) {
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<{ original: string | null; draft: McpDraft } | null>(null);
  const [busy, setBusy] = useState(false);
  const visibleServers = useMemo(() => servers
    .filter((server) => matchesCatalogQuery(query, server.name, server.command, server.url ?? "", server.transport ?? "")
      || server.tools.some((tool) => matchesCatalogQuery(query, tool)))
    .sort((left, right) => {
      const builtinOrder = Number(isBuiltinMcpServer(left)) - Number(isBuiltinMcpServer(right));
      return builtinOrder || left.name.localeCompare(right.name);
    }), [query, servers]);

  function toolsFor(server: McpServerSummary): string[] {
    const matching = server.tools.filter((tool) => matchesCatalogQuery(query, tool));
    return query.trim() && matching.length > 0 ? matching : server.tools;
  }

  function startNew() {
    setEditing({ original: null, draft: newMcpDraft() });
  }

  async function saveServer(event: React.FormEvent) {
    event.preventDefault();
    if (!transport || !editing) return;
    const draft = editing.draft;
    if (!draft.name.trim()) {
      onToast("MCP server name is required", "error");
      return;
    }
    if (draft.transport === "stdio" ? !draft.command.trim() : !draft.url.trim()) {
      onToast(draft.transport === "stdio" ? "Command is required for a stdio server" : "URL is required for an HTTP server", "error");
      return;
    }
    setBusy(true);
    try {
      await transport.saveMcpRegistry({
        name: draft.name.trim(),
        transport: draft.transport,
        command: draft.transport === "stdio" ? draft.command.trim() : undefined,
        args: draft.transport === "stdio" && draft.args.trim() ? draft.args.trim().split(/\s+/u) : [],
        url: draft.transport === "http" ? draft.url.trim() : undefined,
        api_key: draft.transport === "http" ? draft.apiKey.trim() || undefined : undefined,
      });
      setEditing(null);
      await onChanged();
      onToast(`Saved MCP server ${draft.name.trim()}`);
    } catch (error) {
      onToast(errorMessage(error, "MCP server could not be saved"), "error");
    } finally {
      setBusy(false);
    }
  }

  async function removeServer(server: McpServerSummary) {
    if (!transport || !window.confirm(`Delete MCP server “${server.name}”?`)) return;
    setBusy(true);
    try {
      await transport.deleteMcpRegistry(server.name);
      if (editing?.original === server.name) setEditing(null);
      await onChanged();
      onToast(`Deleted MCP server ${server.name}`);
    } catch (error) {
      onToast(errorMessage(error, "MCP server could not be deleted"), "error");
    } finally {
      setBusy(false);
    }
  }

  return <div className="settings-section settings-collection">
    <div className="settings-collection-toolbar">
      <label className="settings-search"><Search size={13} /><input aria-label="Search MCP servers and tools" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search servers, transports, or tool names…" /></label>
      <button className="outline-button" onClick={startNew} disabled={!connected || busy}><Plus size={14} /> Add server</button>
    </div>
    {editing && <form className="collection-editor" onSubmit={(event) => void saveServer(event)}>
      <div className="collection-editor-head"><div><strong>{editing.original ? `Edit ${editing.original}` : "New MCP server"}</strong><span>{editing.original ? "Leave the API key blank to keep the saved secret." : "Register a stdio process or an HTTP stream endpoint."}</span></div><button type="button" className="icon-button" aria-label="Close MCP server editor" onClick={() => setEditing(null)}><X size={15} /></button></div>
      <div className="collection-editor-grid">
        <label>Name<input value={editing.draft.name} disabled={Boolean(editing.original) || busy} onChange={(event) => setEditing((current) => current ? { ...current, draft: { ...current.draft, name: event.target.value } } : current)} placeholder="my-mcp-server" /></label>
        <label>Transport<select value={editing.draft.transport} disabled={busy} onChange={(event) => setEditing((current) => current ? { ...current, draft: { ...current.draft, transport: event.target.value as "stdio" | "http" } } : current)}><option value="stdio">stdio process</option><option value="http">HTTP stream</option></select></label>
        {editing.draft.transport === "stdio" ? <>
          <label>Command<input value={editing.draft.command} disabled={busy} onChange={(event) => setEditing((current) => current ? { ...current, draft: { ...current.draft, command: event.target.value } } : current)} placeholder="my-mcp-server" /></label>
          <label>Arguments<input value={editing.draft.args} disabled={busy} onChange={(event) => setEditing((current) => current ? { ...current, draft: { ...current.draft, args: event.target.value } } : current)} placeholder="--stdio --verbose" /></label>
        </> : <>
          <label>HTTP stream URL<input value={editing.draft.url} disabled={busy} onChange={(event) => setEditing((current) => current ? { ...current, draft: { ...current.draft, url: event.target.value } } : current)} placeholder="https://example.com/mcp" /></label>
          <label>API key<input type="password" value={editing.draft.apiKey} disabled={busy} onChange={(event) => setEditing((current) => current ? { ...current, draft: { ...current.draft, apiKey: event.target.value } } : current)} placeholder={servers.find((server) => server.name === editing.original)?.api_key_configured ? "•••••••• (unchanged)" : "optional"} autoComplete="new-password" /></label>
        </>}
      </div>
      <div className="collection-editor-actions"><button type="button" className="outline-button" onClick={() => setEditing(null)} disabled={busy}>Cancel</button><button type="submit" className="approve-button" disabled={busy}>{busy ? "Saving…" : "Save server"}</button></div>
    </form>}
    <div className="settings-list" role="list" aria-label="Registered MCP servers">
      {visibleServers.map((server) => {
        const builtin = isBuiltinMcpServer(server);
        return <article className="settings-row mcp-row" role="listitem" key={server.name}>
          <div className="settings-row-icon"><Server size={16} /></div>
          <div className="settings-row-main">
            <div className="settings-row-title"><strong>{server.name}</strong><span className="settings-badge">{server.transport === "http" ? "HTTP" : "STDIO"}</span>{builtin && <span className="settings-badge builtin">BUILT-IN</span>}{server.api_key_configured && <span className="settings-badge secured">KEY SAVED</span>}</div>
            <code>{server.transport === "http" ? server.url : [server.command, ...(server.args ?? [])].filter(Boolean).join(" ")}</code>
            <div className="mcp-tools" aria-label={`Tools for ${server.name}`}>
              {toolsFor(server).map((tool) => <span className="tool-chip" key={tool}><Wrench size={10} /> {tool}</span>)}
              {server.tools.length === 0 && <span className="settings-muted">No tools discovered yet; tools appear after RIGA connects to this server.</span>}
              {server.tools.length > 0 && toolsFor(server).length !== server.tools.length && <span className="settings-muted">{server.tools.length - toolsFor(server).length} more</span>}
            </div>
          </div>
          <div className="settings-row-actions">
            {builtin ? <span className="settings-muted">Managed by RIGA</span> : <>
              <button className="outline-button" onClick={() => setEditing({ original: server.name, draft: mcpDraftFromServer(server) })} disabled={!connected || busy}>Edit</button>
              <button className="danger-icon-button" aria-label={`Delete ${server.name}`} title={`Delete ${server.name}`} onClick={() => void removeServer(server)} disabled={!connected || busy}><Trash2 size={14} /></button>
            </>}
          </div>
        </article>;
      })}
      {visibleServers.length === 0 && <p className="settings-empty">{servers.length ? "No MCP servers or tools match that search." : "No MCP servers registered yet. Add one to expose its tools to the agent."}</p>}
    </div>
  </div>;
}

function ProviderProfilesManager({
  transport,
  connected,
  activeProviderId,
  onActivated,
  onRegistryChanged,
  onToast,
}: {
  transport: RigaTransport | null;
  connected: boolean;
  activeProviderId?: string;
  onActivated: (profile: ProviderProfile, model: string) => void;
  onRegistryChanged: () => void;
  onToast: (message: string, severity?: ToastSeverity) => void;
}) {
  const [profiles, setProfiles] = useState<ProviderProfile[]>([]);
  const [drafts, setDrafts] = useState<Record<string, ProviderProfileDraft>>({});
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [modelOptions, setModelOptions] = useState<Record<string, string[]>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const newKey = "__new_provider__";

  useEffect(() => {
    if (!connected || !transport) return;
    let cancelled = false;
    void transport.providerProfiles().then((loaded) => {
      if (cancelled) return;
      setProfiles(loaded);
      setDrafts(Object.fromEntries(loaded.map((profile) => [profile.id, providerDraftFromProfile(profile)])));
      if (loaded.length) setExpandedId((current) => current ?? loaded[0]?.id ?? null);
    }).catch((error: unknown) => {
      if (!cancelled) onToast(error instanceof Error ? error.message : "Could not load provider profiles", "error");
    });
    return () => { cancelled = true; };
  }, [connected, transport]);

  function updateDraft(key: string, patch: Partial<ProviderProfileDraft>) {
    setDrafts((current) => ({ ...current, [key]: { ...(current[key] ?? newProviderProfileDraft()), ...patch } }));
  }

  async function refreshModels(profileId: string) {
    if (!transport) return;
    setBusyId(profileId);
    try {
      const models = await transport.remoteModels(profileId);
      setModelOptions((current) => ({ ...current, [profileId]: models }));
      onToast(`Loaded ${models.length} models`);
    } catch (error) {
      onToast(error instanceof Error ? error.message : "Model discovery failed", "error");
    } finally {
      setBusyId(null);
    }
  }

  async function saveProfile(key: string) {
    const draft = drafts[key];
    if (!transport || !draft) return;
    if (!draft.name.trim() || !draft.endpoint.trim() || !draft.model.trim()) {
      onToast("Provider name, endpoint, and model are required", "error");
      return;
    }
    setBusyId(key);
    try {
      const saved = await transport.saveProviderProfile({ ...draft, name: draft.name.trim(), endpoint: draft.endpoint.trim(), model: draft.model.trim(), api_key: draft.api_key.trim() });
      setProfiles((current) => current.some((profile) => profile.id === saved.id) ? current.map((profile) => profile.id === saved.id ? saved : profile) : [...current, saved]);
      setDrafts((current) => { const next = { ...current }; delete next[key]; next[saved.id] = { ...draft, id: saved.id, api_key: "" }; return next; });
      setExpandedId(saved.id);
      onRegistryChanged();
      onToast(`Saved provider profile: ${saved.name}`);
    } catch (error) {
      onToast(error instanceof Error ? error.message : "Provider profile could not be saved", "error");
    } finally {
      setBusyId(null);
    }
  }

  async function activateProfile(profile: ProviderProfile, key: string) {
    const draft = drafts[key] ?? providerDraftFromProfile(profile);
    if (!transport) return;
    setBusyId(key);
    try {
      await transport.configureProvider(draft.endpoint, draft.api_key, draft.model, draft.reasoning_effort, "remote", draft.provider_type === "opencode_open_ai_compatible" ? "responses" : draft.api, draft.subagent_model ?? "", profile.id, draft.provider_type);
      onActivated(profile, draft.model);
      onToast(`Active provider: ${profile.name} · ${draft.model}`);
    } catch (error) {
      onToast(error instanceof Error ? error.message : "Could not activate provider", "error");
    } finally {
      setBusyId(null);
    }
  }

  async function deleteProfile(profile: ProviderProfile) {
    if (!transport || !window.confirm(`Delete provider profile “${profile.name}”?`)) return;
    setBusyId(profile.id);
    try {
      await transport.deleteProviderProfile(profile.id);
      setProfiles((current) => current.filter((item) => item.id !== profile.id));
      setDrafts((current) => { const next = { ...current }; delete next[profile.id]; return next; });
      setModelOptions((current) => { const next = { ...current }; delete next[profile.id]; return next; });
      if (activeProviderId === profile.id) onToast("Deleted the active provider profile");
      if (expandedId === profile.id) setExpandedId(null);
      onRegistryChanged();
    } catch (error) {
      onToast(error instanceof Error ? error.message : "Provider profile could not be deleted", "error");
    } finally {
      setBusyId(null);
    }
  }

  function renderEditor(key: string) {
    const draft = drafts[key] ?? newProviderProfileDraft();
    const profile = profiles.find((item) => item.id === key);
    const listId = `provider-models-${key.replace(/[^a-zA-Z0-9_-]/gu, "-")}`;
    return <div className="provider-profile-editor">
      <div className="provider-profile-fields">
        <label>Registration name<input value={draft.name} onChange={(event) => updateDraft(key, { name: event.target.value })} placeholder="OpenAI, OpenCode, staging…" /></label>
        <label>Provider type<select value={draft.provider_type} onChange={(event) => { const providerType = event.target.value as ProviderType; updateDraft(key, { provider_type: providerType, api: providerType === "opencode_open_ai_compatible" ? "responses" : draft.api, ...(providerType === "opencode_open_ai_compatible" && !draft.endpoint ? { endpoint: "http://127.0.0.1:8791/v1" } : {}) }); }}><option value="open_ai_compatible">OpenAI compatible</option><option value="opencode_open_ai_compatible">OpenCode OpenAI compatible</option></select></label>
        <label>API endpoint<input value={draft.endpoint} onChange={(event) => updateDraft(key, { endpoint: event.target.value })} placeholder="https://api.example.com/v1" /></label>
        <label>API key <span>{profile?.api_key_configured ? "saved · leave blank to keep" : "encrypted at rest"}</span><input type="password" value={draft.api_key} onChange={(event) => updateDraft(key, { api_key: event.target.value })} placeholder={profile?.api_key_configured ? "•••••••• (unchanged)" : "sk-…"} autoComplete="new-password" /></label>
        <label>Default model<input list={listId} value={draft.model} onChange={(event) => updateDraft(key, { model: event.target.value })} placeholder="provider/model-id" /><datalist id={listId}>{(modelOptions[key] ?? []).map((model) => <option key={model} value={model} />)}</datalist></label>
        <label>API<select value={draft.provider_type === "opencode_open_ai_compatible" ? "responses" : draft.api} disabled={draft.provider_type === "opencode_open_ai_compatible"} onChange={(event) => updateDraft(key, { api: event.target.value as "chat" | "responses" })}><option value="chat">Chat completions</option><option value="responses">Responses API</option></select></label>
        <label>Reasoning effort<select value={draft.reasoning_effort} onChange={(event) => updateDraft(key, { reasoning_effort: event.target.value as ReasoningEffort })}><option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option></select></label>
        <label>Subagent model <span>optional</span><input value={draft.subagent_model ?? ""} onChange={(event) => updateDraft(key, { subagent_model: event.target.value })} placeholder="default for this provider" /></label>
      </div>
      {draft.provider_type === "opencode_open_ai_compatible" && <p className="provider-hint">Served by the RIGA OpenCode adapter on <code>http://127.0.0.1:8791/v1</code> (clear of riga-server 8787 and riga-mcp 8788). RIGA starts it automatically when you save or activate this provider; it needs <code>riga-opencode</code> on PATH (or <code>RIGA_OPENCODE_BIN</code>, or <code>RIGA_OPENCODE_ADAPTER</code> for a .js entrypoint). No npm required.</p>}
      <div className="provider-profile-actions">
        {profile && <button className="outline-button" onClick={() => void refreshModels(key)} disabled={busyId === key}>{busyId === key ? "Loading…" : "Refresh models"}</button>}
        <button className="outline-button" onClick={() => void saveProfile(key)} disabled={busyId === key}>Save profile</button>
        {profile && <button className="approve-button" onClick={() => void activateProfile(profile, key)} disabled={busyId === key}>{activeProviderId === key ? "Active" : "Use provider"}</button>}
        {profile && <button className="danger-button" onClick={() => void deleteProfile(profile)} disabled={busyId === key}>Delete</button>}
      </div>
    </div>;
  }

  const selectedProfile = profiles.find((profile) => profile.id === expandedId);
  return <section className="provider-profiles-manager" aria-label="Remote provider profiles">
    <div className="provider-profile-heading"><div><strong>Remote providers</strong><span>Independent credentials, model catalogs, and provider-session mappings.</span></div><button className="outline-button" onClick={() => { setDrafts((current) => ({ ...current, [newKey]: newProviderProfileDraft() })); setExpandedId(newKey); }}><Plus size={14} /> Add provider</button></div>
    {!profiles.length && expandedId !== newKey
      ? <p className="provider-profile-empty">No saved providers. Add one to begin.</p>
      : <div className="provider-profile-layout">
        <div className="provider-profile-list" role="list" aria-label="Saved provider profiles">
          {profiles.map((profile) => <button type="button" role="listitem" className={`provider-profile-row ${expandedId === profile.id ? "selected" : ""}`} key={profile.id} onClick={() => setExpandedId(profile.id)}>
            <span className="provider-profile-row-main"><strong>{profile.name}</strong><small>{profile.provider_type === "opencode_open_ai_compatible" ? "OpenCode OpenAI compatible" : "OpenAI compatible"} · {profile.model || "No default model"}</small></span>
            <span className={`provider-profile-status ${activeProviderId === profile.id ? "active" : ""}`}>{activeProviderId === profile.id ? "ACTIVE" : "SAVED"}</span>
          </button>)}
          {expandedId === newKey && <button type="button" role="listitem" className="provider-profile-row selected" onClick={() => setExpandedId(newKey)}>
            <span className="provider-profile-row-main"><strong>New provider</strong><small>Configure a separate remote registration</small></span>
            <span className="provider-profile-status">DRAFT</span>
          </button>}
        </div>
        <div className="provider-profile-detail">
          {expandedId === newKey ? renderEditor(newKey) : selectedProfile ? renderEditor(selectedProfile.id) : <p className="provider-profile-empty">Select a provider to edit it, or add a new one.</p>}
        </div>
      </div>}
  </section>;
}

/**
 * Catches a render/lifecycle error and shows it.
 *
 * Without this, any uncaught error unmounts the tree and leaves a blank page —
 * which is exactly what a phone showed with no way to open a console. Rendering
 * the message inline at least says what happened.
 */
class AssistantUIErrorBoundary extends Component<
  { children: ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  render() {
    if (this.state.error) {
      return (
        <div style={{ minHeight: "100dvh", padding: 24, font: "13px/1.6 system-ui, sans-serif", color: "#e9edf5", background: "#11151d" }}>
          <h2 style={{ margin: "0 0 8px", fontSize: 16 }}>RIGA hit an error</h2>
          <p style={{ margin: "0 0 14px", opacity: 0.8 }}>{String(this.state.error.message || this.state.error)}</p>
          <button type="button" onClick={() => window.location.reload()}>Reload</button>
        </div>
      );
    }
    return this.props.children;
  }
}

export function AssistantUI(props: AssistantUIProps = {}) {
  return (
    <AssistantUIErrorBoundary>
      <AssistantUIInner {...props} />
    </AssistantUIErrorBoundary>
  );
}

export default AssistantUI;
