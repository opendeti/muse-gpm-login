import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Resolve GPMLogin MCP endpoint URL and Bearer token from env vars or gpmlogin-mcp local store.
 * Never logs the raw token.
 */
export function resolveGpmConfig(overrides = {}) {
  let url = overrides.url || process.env.GPM_MCP_URL || "";
  let token = overrides.token || process.env.GPM_MCP_TOKEN || "";

  if (!url || !token) {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    const storePath =
      process.env.GPMLOGIN_MCP_DATA_DIR
        ? path.join(process.env.GPMLOGIN_MCP_DATA_DIR, "instances.json")
        : path.join(localAppData, "deti-gpmlogin-mcp", "instances.json");

    if (fs.existsSync(storePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(storePath, "utf8"));
        const defaultId = overrides.instanceId || parsed.defaultInstanceId || "default";
        const instances = parsed.instances || {};
        const entry = instances[defaultId] || Object.values(instances)[0];
        if (entry) {
          if (!url && entry.url) url = entry.url;
          if (!token && entry.token) token = entry.token;
        }
      } catch {
        // Ignore unreadable store; caller will receive clear error if config missing.
      }
    }
  }

  return {
    url: url || "http://127.0.0.1:9495/mcp",
    token,
  };
}

/**
 * Parse either application/json or text/event-stream MCP HTTP response body.
 * @param {string} rawText
 * @param {string} contentType
 */
export function parseMcpHttpBody(rawText, contentType = "") {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) return null;

  if (contentType.includes("text/event-stream") || trimmed.startsWith("event:") || trimmed.startsWith("data:")) {
    const lines = trimmed.split(/\r?\n/);
    let lastJson = null;
    for (const line of lines) {
      if (line.startsWith("data:")) {
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        try {
          lastJson = JSON.parse(payload);
        } catch {
          // Ignore non-JSON SSE chunks
        }
      }
    }
    return lastJson;
  }

  return JSON.parse(trimmed);
}

/**
 * Lightweight client for GPMLogin Global v5.1+ Streamable HTTP MCP API.
 */
export class GpmMcpClient {
  constructor(opts = {}) {
    const cfg = resolveGpmConfig(opts);
    this.url = cfg.url;
    this.token = cfg.token;
    this.sessionId = null;
    this.nextId = 1;
    this.initialized = false;
    this._initPromise = null;
  }

  async rpc(method, params = {}, timeoutMs = 60_000) {
    const id = this.nextId++;
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    if (this.sessionId) {
      headers["Mcp-Session-Id"] = this.sessionId;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(this.url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method,
          params,
        }),
        signal: controller.signal,
      });

      const returnedSessionId = response.headers.get("mcp-session-id");
      if (returnedSessionId) {
        this.sessionId = returnedSessionId;
      }

      const rawText = await response.text();
      if (!response.ok) {
        throw new Error(`GPMLogin MCP HTTP ${response.status}: ${rawText.slice(0, 240)}`);
      }

      const message = parseMcpHttpBody(rawText, response.headers.get("content-type") || "");
      if (!message) {
        throw new Error("GPMLogin MCP returned an empty response.");
      }
      if (message.error) {
        throw new Error(message.error.message || `GPMLogin MCP error ${message.error.code}`);
      }
      return message.result;
    } finally {
      clearTimeout(timer);
    }
  }

  async initialize() {
    if (this.initialized) return;
    if (!this._initPromise) {
      this._initPromise = this.rpc("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "deti-muse-gpm-login", version: "0.1.0" },
      })
        .then((result) => {
          this.initialized = true;
          return result;
        })
        .catch((err) => {
          this._initPromise = null;
          throw err;
        });
    }
    return this._initPromise;
  }

  async callTool(name, args = {}, timeoutMs = 60_000) {
    await this.initialize();
    const result = await this.rpc("tools/call", { name, arguments: args }, timeoutMs);
    if (result?.isError) {
      const text = result?.content?.map((c) => c.text).filter(Boolean).join(" ") || `Tool ${name} failed`;
      throw new Error(text);
    }

    if (result?.structuredContent) {
      return result.structuredContent;
    }
    const textBlock = result?.content?.find((c) => c.type === "text")?.text;
    if (textBlock) {
      try {
        return JSON.parse(textBlock);
      } catch {
        return { text: textBlock };
      }
    }
    return result;
  }

  async listGroups() {
    const res = await this.callTool("list_groups", { page: 1, page_size: 200 });
    return res?.data?.data || res?.data || [];
  }

  async ensureGroup(name) {
    const groups = await this.listGroups();
    const existing = groups.find((g) => String(g.name || "").toLowerCase() === name.toLowerCase());
    if (existing) return existing;
    const created = await this.callTool("create_group", { name });
    return created?.data || created;
  }

  async listProfiles(search = "") {
    const res = await this.callTool("list_profiles", {
      page: 1,
      page_size: 200,
      ...(search ? { search } : {}),
    });
    return res?.data?.data || res?.data || [];
  }

  async listBrowserVersions() {
    const res = await this.callTool("list_browser_versions", {});
    return res?.data || res;
  }

  async ensureProfile({ name, groupId, browserVersion, rawProxy, note, existingMap }) {
    let existing = existingMap ? existingMap.get(name) : undefined;
    if (!existingMap) {
      const existingList = await this.listProfiles(name);
      existing = existingList.find((p) => p.name === name);
    }
    if (existing) {
      const needsUpdate =
        (rawProxy !== undefined && rawProxy !== "" && existing.raw_proxy !== rawProxy) ||
        (browserVersion && existing.browser?.version !== browserVersion);
      if (needsUpdate) {
        const updated = await this.callTool("update_profile", {
          id: existing.id,
          ...(rawProxy !== undefined && rawProxy !== "" ? { raw_proxy: rawProxy } : {}),
          ...(browserVersion ? { browser_version: browserVersion } : {}),
        });
        return { profile: updated?.data || existing, created: false, updated: true };
      }
      return { profile: existing, created: false, updated: false };
    }

    const created = await this.callTool("create_profile", {
      name,
      ...(groupId ? { group_id: groupId } : {}),
      browser_type: 1,
      ...(browserVersion ? { browser_version: browserVersion } : {}),
      os_type: 1,
      ...(rawProxy ? { raw_proxy: rawProxy } : {}),
      ...(note ? { note } : {}),
    });
    return { profile: created?.data || created, created: true, updated: false };
  }

  async startProfile(id, opts = {}) {
    const res = await this.callTool(
      "start_profile",
      {
        id,
        ...(opts.skipProxyCheck ? { skip_proxy_check: true } : {}),
        ...(opts.windowSize ? { window_size: opts.windowSize } : {}),
        ...(opts.windowPos ? { window_pos: opts.windowPos } : {}),
        ...(opts.windowScale ? { window_scale: opts.windowScale } : {}),
        ...(opts.additionArgs ? { addition_args: opts.additionArgs } : {}),
      },
      90_000,
    );
    const data = res?.data || res;
    if (!data?.websocket_debugging_url && !data?.remote_debugging_port) {
      throw new Error(`GPMLogin start_profile returned no CDP endpoint: ${JSON.stringify(res)}`);
    }
    return {
      profileId: data.profile_id || id,
      remoteDebuggingPort: data.remote_debugging_port,
      websocketDebuggingUrl: data.websocket_debugging_url,
      processId: data.addition_info?.process_id,
    };
  }

  async stopProfile(id) {
    return this.callTool("stop_profile", { id }, 30_000);
  }
}
