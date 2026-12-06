// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AssistantUI } from "./AssistantUI";
import type {
  McpServerSummary,
  RigaTransport,
  RigaTransportListeners,
  SkillSummary,
} from "./protocol";

type CatalogState = {
  skills: SkillSummary[];
  mcp_servers: McpServerSummary[];
};

function createTransport(initial: Partial<CatalogState> = {}) {
  let listeners: RigaTransportListeners | undefined;
  const state: CatalogState = {
    skills: initial.skills ?? [],
    mcp_servers: initial.mcp_servers ?? [],
  };

  const transport: RigaTransport = {
    connect: async () => { listeners?.onStatus?.("connected"); },
    wake: () => undefined,
    close: () => undefined,
    health: async () => ({ protocol_version: 1, adapter: "test" }),
    catalog: async () => ({
      tools: [],
      agents: [],
      files: [],
      skills: state.skills.map((skill) => ({ ...skill })),
      mcp_servers: state.mcp_servers.map((server) => ({ ...server, tools: [...server.tools] })),
    }),
    listSessions: async () => [],
    createSession: async (request) => ({ id: "riga", title: request.title, workspace: request.workspace, created_at: "now", updated_at: "now" }),
    sessionHistory: async () => [],
    renameSession: async (sessionId, title) => ({ id: sessionId, title, workspace: ".", created_at: "now", updated_at: "now" }),
    configureProvider: async () => undefined,
    remoteModels: async () => [],
    providerProfiles: async () => [],
    saveProviderProfile: async (input) => ({ ...input, id: input.id ?? "profile-new", api_key_configured: Boolean(input.api_key) }),
    deleteProviderProfile: async () => undefined,
    startRun: async () => undefined,
    resumeRun: async () => undefined,
    cancelRun: async () => undefined,
    listActiveRuns: async () => [],
    respondToApproval: async () => undefined,
    listMcpRegistry: async () => state.mcp_servers.map((server) => ({ ...server })),
    saveMcpRegistry: async (request) => {
      const summary: McpServerSummary = {
        name: request.name,
        command: request.command ?? (request.transport === "http" ? "http-stream" : "unknown"),
        args: request.args ?? [],
        tools: request.name.startsWith("riga-health-") ? ["health"] : [],
        transport: request.transport,
        url: request.url,
        api_key_configured: Boolean(request.api_key),
      };
      state.mcp_servers = [...state.mcp_servers.filter((server) => server.name !== request.name), summary];
      return state.mcp_servers;
    },
    deleteMcpRegistry: async (name) => {
      state.mcp_servers = state.mcp_servers.filter((server) => server.name !== name);
      return state.mcp_servers;
    },
    readSkill: async (name) => {
      const skill = state.skills.find((item) => item.name === name);
      return { name, description: skill?.description ?? "", body: `# ${name}\n`, path: skill?.path ?? `skills/${name}/SKILL.md` };
    },
    saveSkill: async (input) => {
      const summary: SkillSummary = {
        name: input.name,
        description: input.description,
        path: `skills/${input.name}/SKILL.md`,
      };
      state.skills = [...state.skills.filter((skill) => skill.name !== input.name), summary];
      return { ...input, path: summary.path };
    },
    deleteSkill: async (name) => {
      state.skills = state.skills.filter((skill) => skill.name !== name);
    },
    uploadAttachment: async (file) => ({ name: file.name, path: `tmp/${file.name}`, size: file.size }),
    workspaceEntries: async () => [],
    workspaceFile: async (_sessionId, path) => ({ path, text: "", size: 0, truncated: false, binary: false }),
    gitStatus: async () => [],
    gitDiff: async (_sessionId, path) => ({ path, status: "modified", diff: "", binary: false }),
    gitCommit: async () => ({ committed: true, message: "ok" }),
    gitPush: async () => ({ pushed: true, message: "ok" }),
    gitLog: async () => [],
    gitCommitDiff: async (_sessionId, commit) => ({ path: commit, status: "commit", diff: "", binary: false }),
    listLocalModels: async () => ({ accelerator: "CPU", catalog: [], installed: [], loaded: null }),
    subscribeLocalModels: () => () => undefined,
    downloadModel: async () => undefined,
    cancelDownload: async () => undefined,
    loadModel: async () => undefined,
    unloadModel: async () => undefined,
  };

  return {
    state,
    transport,
    factory: (nextListeners: RigaTransportListeners) => {
      listeners = nextListeners;
      return transport;
    },
  };
}

async function openSettings(section: "Models" | "Skills" | "MCP servers") {
  fireEvent.click(screen.getByRole("button", { name: "Open settings" }));
  if (section !== "Models") fireEvent.click(screen.getByRole("button", { name: section }));
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

beforeEach(() => {
  HTMLElement.prototype.scrollTo = vi.fn();
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});

describe("settings", () => {
  it("switches between models, skills, and MCP server sections", async () => {
    const test = createTransport();
    render(<AssistantUI transportFactory={test.factory} />);
    await waitFor(() => expect(screen.getByText("connected")).toBeInTheDocument());

    await openSettings("Models");
    expect(screen.getByText("Connect your model.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Skills" }));
    expect(screen.getByRole("textbox", { name: "Search skills" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save skill" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "MCP servers" }));
    expect(screen.getByRole("textbox", { name: "Search MCP servers and tools" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save server" })).not.toBeInTheDocument();
  });

  it("surfaces string IPC errors when a skill cannot be read", async () => {
    const test = createTransport({
      skills: [{ name: "rundeck", description: "Orchestrate subagents", path: "skills/rundeck/SKILL.md" }],
    });
    vi.spyOn(test.transport, "readSkill").mockRejectedValue("skill file is unavailable");
    render(<AssistantUI transportFactory={test.factory} />);
    await waitFor(() => expect(screen.getByText("connected")).toBeInTheDocument());
    await openSettings("Skills");

    const row = screen.getByText("rundeck").closest(".settings-row") as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "Edit" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("skill file is unavailable");
  });

  it("opens the editor from the catalog body when the live read fails", async () => {
    const test = createTransport({
      skills: [{ name: "rundeck", description: "Orchestrate subagents", path: "skills/rundeck/SKILL.md", body: "# RunDeck\n\nCoordinate agents." }],
    });
    vi.spyOn(test.transport, "readSkill").mockRejectedValue("read endpoint unavailable");
    render(<AssistantUI transportFactory={test.factory} />);
    await waitFor(() => expect(screen.getByText("connected")).toBeInTheDocument());
    await openSettings("Skills");

    const row = screen.getByText("rundeck").closest(".settings-row") as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "Edit" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Opened rundeck from the catalog snapshot");
    expect(screen.getByLabelText("Instructions")).toHaveValue("# RunDeck\n\nCoordinate agents.");
  });

  it("searches, creates, edits, and deletes skills", async () => {
    const test = createTransport({
      skills: [
        { name: "rundeck", description: "Orchestrate subagents", path: "skills/rundeck/SKILL.md" },
        { name: "code-review", description: "Review code", path: "skills/code-review/SKILL.md" },
      ],
    });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<AssistantUI transportFactory={test.factory} />);
    await waitFor(() => expect(screen.getByText("connected")).toBeInTheDocument());
    await openSettings("Skills");

    const list = screen.getByRole("list", { name: "Registered skills" });
    expect(within(list).getByText("rundeck")).toBeInTheDocument();
    expect(within(list).getByText("code-review")).toBeInTheDocument();

    fireEvent.change(screen.getByRole("textbox", { name: "Search skills" }), { target: { value: "review" } });
    expect(within(list).queryByText("rundeck")).not.toBeInTheDocument();
    expect(within(list).getByText("code-review")).toBeInTheDocument();

    fireEvent.change(screen.getByRole("textbox", { name: "Search skills" }), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Add skill" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "deploy" } });
    fireEvent.change(screen.getByLabelText("Description"), { target: { value: "Ship safely" } });
    fireEvent.change(screen.getByLabelText("Instructions"), { target: { value: "# Deploy\n\nRun the checks." } });
    fireEvent.click(screen.getByRole("button", { name: "Save skill" }));

    await waitFor(() => expect(within(list).getByText("deploy")).toBeInTheDocument());
    expect(test.state.skills.find((skill) => skill.name === "deploy")?.description).toBe("Ship safely");

    const deployRow = within(list).getByText("deploy").closest(".settings-row") as HTMLElement;
    fireEvent.click(within(deployRow).getByRole("button", { name: "Edit" }));
    await waitFor(() => expect(screen.getByLabelText("Description")).toHaveValue("Ship safely"));
    fireEvent.change(screen.getByLabelText("Description"), { target: { value: "Ship safely and quickly" } });
    fireEvent.click(screen.getByRole("button", { name: "Save skill" }));
    await waitFor(() => expect(test.state.skills.find((skill) => skill.name === "deploy")?.description).toBe("Ship safely and quickly"));

    fireEvent.click(screen.getByRole("button", { name: "Delete rundeck" }));
    await waitFor(() => expect(within(list).queryByText("rundeck")).not.toBeInTheDocument());
    expect(test.state.skills.map((skill) => skill.name)).not.toContain("rundeck");
  });

  it("searches MCP servers and tools, then creates, edits, and deletes custom servers", async () => {
    const test = createTransport({
      mcp_servers: [
        { name: "riga-health-stdio", command: "riga-health", args: [], tools: ["health"], transport: "stdio" },
        { name: "github", command: "github-mcp", args: ["--stdio"], tools: ["search_issues", "create_pull_request"], transport: "stdio" },
      ],
    });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<AssistantUI transportFactory={test.factory} />);
    await waitFor(() => expect(screen.getByText("connected")).toBeInTheDocument());
    await openSettings("MCP servers");

    const list = screen.getByRole("list", { name: "Registered MCP servers" });
    expect(within(list).getByText("riga-health-stdio")).toBeInTheDocument();
    expect(within(list).getByText("github")).toBeInTheDocument();
    expect(within(list).getByText("Managed by RIGA")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Delete riga-health-stdio" })).not.toBeInTheDocument();

    fireEvent.change(screen.getByRole("textbox", { name: "Search MCP servers and tools" }), { target: { value: "create_pull_request" } });
    expect(within(list).queryByText("riga-health-stdio")).not.toBeInTheDocument();
    expect(within(list).getByText("github")).toBeInTheDocument();
    expect(within(list).getByText("create_pull_request")).toBeInTheDocument();
    expect(within(list).queryByText("search_issues")).not.toBeInTheDocument();

    fireEvent.change(screen.getByRole("textbox", { name: "Search MCP servers and tools" }), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Add server" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "notion" } });
    fireEvent.change(screen.getByLabelText("Command"), { target: { value: "notion-mcp" } });
    fireEvent.change(screen.getByLabelText("Arguments"), { target: { value: "--stdio --verbose" } });
    fireEvent.click(screen.getByRole("button", { name: "Save server" }));

    await waitFor(() => expect(within(list).getByText("notion")).toBeInTheDocument());
    expect(test.state.mcp_servers.find((server) => server.name === "notion")?.args).toEqual(["--stdio", "--verbose"]);

    const notionRow = within(list).getByText("notion").closest(".settings-row") as HTMLElement;
    fireEvent.click(within(notionRow).getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Arguments"), { target: { value: "--stdio" } });
    fireEvent.click(screen.getByRole("button", { name: "Save server" }));
    await waitFor(() => expect(test.state.mcp_servers.find((server) => server.name === "notion")?.args).toEqual(["--stdio"]));

    fireEvent.click(screen.getByRole("button", { name: "Delete github" }));
    await waitFor(() => expect(within(list).queryByText("github")).not.toBeInTheDocument());
    expect(test.state.mcp_servers.map((server) => server.name)).not.toContain("github");
  });
});
