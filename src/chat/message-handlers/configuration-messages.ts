import { Uri, window, workspace } from "vscode";
import { preprocessJsonc } from "../../core/config/jsonc";
import type {
  HarnyConfig,
  McpHttpServerConfig,
  McpServerConfig,
  McpStdioServerConfig,
  ProviderCatalog,
  ProviderEditorData,
} from "../../core/config/types";
import type { ModelListProvider } from "../../core/llm/model-list";
import type { SessionRegistry } from "../session-registry";
import type { SkillRegistry } from "../../core/skills/skill-registry";
import { McpHttpClient, McpStdioClient, type McpClient, type McpManager } from "../../core/mcp";
import { infoLog } from "../../logger";
import type { PanelAlertOptions } from "./panel-actions";

export interface ConfigurationMessageDeps {
  providers: ProviderCatalog;
  modelList: ModelListProvider;
  registry: SessionRegistry;
  skills?: SkillRegistry;
  mcp?: McpManager;
  post(message: unknown): void;
  pushConfig(): Promise<void>;
  skillCatalog(): unknown;
  mcpEditorData(): unknown;
  workingIds(): string[];
  isWorking(id: string): boolean;
  config(): HarnyConfig;
  alert(options: PanelAlertOptions): Promise<unknown>;
}

/** Handles provider, model-host, skill and MCP configuration messages. */
export class ConfigurationMessageHandler {
  private static readonly types = new Set([
    "getConfig",
    "getSkills",
    "getMcpServers",
    "toggleMcpServer",
    "saveMcpServers",
    "testMcpServer",
    "getProvidersEditor",
    "saveProviders",
    "exportProviders",
    "importProviders",
    "testProvider",
  ]);

  constructor(private readonly deps: ConfigurationMessageDeps) {}

  handles(type: unknown): boolean {
    return typeof type === "string" && ConfigurationMessageHandler.types.has(type);
  }

  async handle(msg: any): Promise<void> {
    switch (msg.type) {
      case "getConfig":
        await this.deps.pushConfig();
        break;
      case "getSkills":
        // Lightweight (no network): the webview re-reads the installed skills
        // when the control stack is expanded or the panel regains focus, so an
        // install/REMOVE shows up at once. Invalidate the cache to force a scan.
        this.deps.skills?.invalidate();
        this.deps.post({ type: "skills", skills: this.deps.skillCatalog() });
        break;
      case "getMcpServers":
        this.deps.post({ type: "mcpServers", data: this.deps.mcpEditorData(), open: true });
        break;
      case "toggleMcpServer": {
        // Enable/disable ONE server from the card: persisted with the config,
        // then reconnect (a disabled server is not connected and exposes no tools).
        const name = typeof msg.name === "string" ? msg.name : "";
        const enabled = msg.enabled === true;
        const servers = this.deps.providers.readMcpServers?.() ?? {};
        if (!name || !servers[name]) break;
        infoLog(`[mcp] toggle "${name}" enabled=${enabled}`);
        servers[name] = { ...servers[name], enabled };
        const ok = this.deps.providers.saveMcpServers?.(servers) ?? false;
        if (ok) {
          // ONLY this server: a full pass would respawn every other npx process, and the
          // card would rewrite every row while the user is clicking in it.
          await this.deps.mcp?.connect(name);
          this.deps.post({ type: "mcpServers", data: this.deps.mcpEditorData() });
          void this.deps.pushConfig();
        }
        break;
      }
      case "saveMcpServers": {
        const servers =
          msg.servers && typeof msg.servers === "object" ? (msg.servers as Record<string, McpServerConfig>) : {};
        // A REMOVAL breaks an in-flight turn that is using that server: its tools leave the
        // registry immediately, and the model may be about to call one (the call would come back as
        // "Unknown tool"). So a removal is refused WHILE a RUNNING session has that server on —
        // and only then: a server nobody is using can be removed in a second, and one used by a
        // session that is idle can too (it will simply not be there when that session next runs).
        // Editing the file by hand skips this, which is why the graceful path stays tested.
        const removed = Object.keys(this.deps.providers.readMcpServers?.() ?? {}).filter((name) => !(name in servers));
        const busyUsing = removed.flatMap((name) =>
          this.deps.registry
            .listOpenIds()
            .filter((id) => {
              if (!this.deps.isWorking(id)) return false;
              const scope = this.deps.registry.get(id)?.toolScope;
              // An UNDECLARED scope ALLOWS every server (the legacy meaning, see toolScopeAllows),
              // so a working session without one may well be using this very server — the brake
              // must hold for it too, or it would be missing exactly where it matters most.
              return !scope || scope.mcp.includes(name);
            })
            .map((id) => ({ id, name })),
        );
        if (busyUsing.length > 0) {
          const [first] = busyUsing;
          this.deps.post({
            type: "mcpSaved",
            ok: false,
            reason: `Stop the run first — a session is using "${first.name}" right now`,
          });
          break;
        }
        const ok = this.deps.providers.saveMcpServers?.(servers) ?? false;
        if (ok) {
          // Reconnect + re-register the MCP tools, then refresh the card/modal.
          await this.deps.mcp?.connect();
          this.deps.post({ type: "mcpServers", data: this.deps.mcpEditorData() });
          void this.deps.pushConfig();
        }
        this.deps.post({ type: "mcpSaved", ok });
        break;
      }
      case "testMcpServer": {
        const cfg = msg.server as McpServerConfig | undefined;
        const isStdio = !!cfg && typeof cfg === "object" && "command" in cfg && !!cfg.command;
        const isHttp = !!cfg && typeof cfg === "object" && "url" in cfg && !!cfg.url;
        if (!isStdio && !isHttp) {
          this.deps.post({
            type: "mcpTested",
            ok: false,
            error: "A server needs 'command' (stdio) or 'url' (http).",
          });
          break;
        }
        const client: McpClient = isStdio
          ? new McpStdioClient({
              command: (cfg as McpStdioServerConfig).command,
              args: (cfg as McpStdioServerConfig).args,
              env: (cfg as McpStdioServerConfig).env,
              timeoutMs: 15000,
            })
          : new McpHttpClient({
              url: (cfg as McpHttpServerConfig).url,
              headers: (cfg as McpHttpServerConfig).headers,
              timeoutMs: 15000,
            });
        try {
          await client.start();
          const infos = await client.listTools();
          this.deps.post({
            type: "mcpTested",
            ok: true,
            toolCount: infos.length,
            tools: infos.map((t) => t.name),
          });
        } catch (e) {
          this.deps.post({
            type: "mcpTested",
            ok: false,
            error: e instanceof Error ? e.message : String(e),
          });
        } finally {
          client.close();
        }
        break;
      }
      case "getProvidersEditor":
        this.deps.post({
          type: "providersEditor",
          data: this.deps.providers.readProvidersEditor(),
        });
        break;
      case "saveProviders": {
        const data = msg.data;
        if (!data || typeof data !== "object") break;
        // A provider edit rewrites the endpoint/key that EVERY open run resolves on
        // its NEXT request: while anything streams, that would silently change a run
        // already in flight (the gears stay usable — the session manager does not
        // touch runs — but this save does).
        if (this.deps.workingIds().length > 0) {
          await this.deps.alert({
            kind: "info",
            title: "Sessions still working",
            message:
              "A session is still working: changing providers now would change the endpoint or key of a run already in flight.\n" +
              "Stop the running sessions, then save.",
            confirmText: "OK",
          });
          this.deps.post({ type: "providersSaved", ok: false });
          break;
        }
        // The modal no longer edits the legacy global cap: carry the existing
        // config value through so a providers save never wipes it.
        const merged: ProviderEditorData = {
          ...(data as ProviderEditorData),
          maxParallelSubAgents:
            (data as ProviderEditorData).maxParallelSubAgents ?? this.deps.config().maxParallelSubAgents,
        };
        const ok = this.deps.providers.saveProvidersEditor(merged);
        if (ok) {
          // Refresh the dropdown/thinking state from the new config immediately.
          void this.deps.pushConfig();
        }
        this.deps.post({ type: "providersSaved", ok });
        break;
      }
      case "exportProviders": {
        const data = this.deps.providers.exportProviders();
        const payload = JSON.stringify({ harny: 1, ...data }, null, 2) + "\n";
        const target = await window.showSaveDialog({
          saveLabel: "Export",
          filters: { "Harny providers": ["json"] },
          defaultUri: Uri.file("harny-providers.json"),
        });
        if (!target) break;
        try {
          await workspace.fs.writeFile(target, Buffer.from(payload, "utf8"));
          this.deps.post({ type: "providersExported", ok: true, path: target.fsPath });
        } catch (e) {
          this.deps.post({ type: "providersExported", ok: false, error: (e as Error)?.message });
        }
        break;
      }
      case "importProviders": {
        const picked = await window.showOpenDialog({
          canSelectMany: false,
          openLabel: "Import",
          filters: { "Harny providers": ["json", "jsonc"] },
        });
        const uri = picked?.[0];
        if (!uri) break;
        try {
          const text = Buffer.from(await workspace.fs.readFile(uri)).toString("utf8");
          const parsed = JSON.parse(preprocessJsonc(text));
          const ok = this.deps.providers.importProviders(parsed, "merge");
          this.deps.post({ type: "providersImported", ok, path: uri.fsPath });
          if (ok) {
            // Reload the editor with the merged providers + refresh the picker.
            this.deps.post({ type: "providersEditor", data: this.deps.providers.readProvidersEditor() });
            void this.deps.pushConfig();
          }
        } catch (e) {
          this.deps.post({ type: "providersImported", ok: false, error: (e as Error)?.message });
        }
        break;
      }
      case "testProvider": {
        const data = msg.data ?? {};
        const baseUrl = typeof data.baseUrl === "string" ? data.baseUrl.trim() : "";
        if (!baseUrl) break;
        const apiKey = typeof data.apiKey === "string" ? data.apiKey : undefined;
        try {
          const models = await this.deps.modelList.fetchModels({ baseUrl, apiKey });
          this.deps.post({ type: "providersTested", ok: true, models });
        } catch (e) {
          this.deps.post({
            type: "providersTested",
            ok: false,
            error: e instanceof Error ? e.message : String(e),
          });
        }
        break;
      }
      default:
        return;
    }
  }
}
