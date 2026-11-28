import { describe, it, expect, afterEach } from "vitest";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, basename } from "node:path";
import { WebSearchTool } from "./web-search-tool";
import { WebFetchTool, downloadName } from "./web-fetch-tool";
import { ReadLintsTool } from "./read-lints-tool";
import type { HttpClient, HttpResponse } from "../llm/http-client";
import type { DiagnosticsProvider } from "./diagnostics-provider";

function httpResponse(body: string, headers: Record<string, string> = {}): HttpResponse {
  return {
    ok: true,
    status: 200,
    headers: { get: (n: string) => headers[n.toLowerCase()] ?? null },
    text: async () => body,
    json: async () => JSON.parse(body),
    body: null,
  };
}

/** A response with a REAL byte stream (a binary body cannot be expressed through `text()`). */
function streamResponse(
  chunks: Uint8Array[],
  headers: Record<string, string> = {},
  onCancel?: () => void,
): HttpResponse {
  let next = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (next < chunks.length) controller.enqueue(chunks[next++]);
      else controller.close();
    },
    cancel() {
      onCancel?.();
    },
  });
  const text = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
  return {
    ok: true,
    status: 200,
    headers: { get: (n: string) => headers[n.toLowerCase()] ?? null },
    text: async () => text,
    json: async () => JSON.parse(text),
    body,
  };
}

/** A real session id shape (`randomUUID()`): the only thing a persisting tool accepts as a folder
 * name, and the thing that ties an artefact to the session that must remove it. */
const SESSION_ID = "3f0a1c62-5d4b-4f27-9d3e-0b1a2c3d4e5f";

describe("WebSearchTool", () => {
  it("extracts snippets from DuckDuckGo HTML", async () => {
    const html =
      '<a class="result__snippet">First <b>result</b> here</a> junk <a class="result__snippet">Second result</a>';
    const http: HttpClient = {
      get: async () => httpResponse(html),
      post: async () => {
        throw new Error("no post");
      },
    };
    const tool = new WebSearchTool(http);

    const result = await tool.execute({ search_term: "typescript" });

    expect(result.isError).toBe(false);
    expect(result.content).toContain("1. First result here");
    expect(result.content).toContain("2. Second result");
  });

  it("errors on missing search_term", async () => {
    const tool = new WebSearchTool({
      get: async () => {
        throw new Error("should not be called");
      },
      post: async () => {
        throw new Error("no post");
      },
    });
    expect((await tool.execute({})).isError).toBe(true);
  });
});

describe("WebFetchTool", () => {
  it("strips HTML tags from fetched content", async () => {
    const http: HttpClient = {
      get: async () =>
        httpResponse("<html><body><h1>Title</h1><p>Hello <b>world</b></p></body></html>", {
          "content-type": "text/html",
        }),
      post: async () => {
        throw new Error("no post");
      },
    };
    const tool = new WebFetchTool(http);

    const result = await tool.execute({ url: "https://example.com" });

    expect(result.isError).toBe(false);
    expect(result.content).toContain("Title");
    expect(result.content).toContain("Hello world");
    expect(result.content).not.toContain("<b>");
  });

  it("normalizes protocol-less URLs to https", async () => {
    let requestedUrl = "";
    const http: HttpClient = {
      get: async (url) => {
        requestedUrl = url;
        return httpResponse("<html><body>ok</body></html>", { "content-type": "text/html" });
      },
      post: async () => {
        throw new Error("no post");
      },
    };
    const tool = new WebFetchTool(http);

    const result = await tool.execute({ url: "www.spltek.com" });

    expect(result.isError).toBe(false);
    expect(requestedUrl).toBe("https://www.spltek.com");
  });

  it("formats JSON responses as code blocks", async () => {
    const http: HttpClient = {
      get: async () => httpResponse('{"a":1}', { "content-type": "application/json" }),
      post: async () => {
        throw new Error("no post");
      },
    };
    const tool = new WebFetchTool(http);

    const result = await tool.execute({ url: "https://api.example.com/x" });

    expect(result.content).toContain("```json");
    expect(result.content).toContain('"a": 1');
  });

  it("reports redirects: final URL when it differs from the requested one", async () => {
    const http: HttpClient = {
      get: async () => ({
        ...httpResponse("<html><body>landed</body></html>", { "content-type": "text/html" }),
        url: "https://final.example/page2",
      }),
      post: async () => {
        throw new Error("no post");
      },
    };
    const tool = new WebFetchTool(http);

    const result = await tool.execute({ url: "https://api.example.com/page1" });

    expect(result.isError).toBe(false);
    expect(result.content).toContain(
      "## Fetched: https://final.example/page2 (redirected from https://api.example.com/page1)",
    );
  });
});

describe("WebFetchTool — bodies that are not text", () => {
  const tempDirs: string[] = [];
  const tempDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "harny-fetch-"));
    tempDirs.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const http = (resp: HttpResponse): HttpClient => ({
    get: async () => resp,
    post: async () => {
      throw new Error("no post");
    },
  });

  it("DECLARES a binary body and saves it, instead of pasting mojibake", async () => {
    // The server calls a PDF `text/html`: the header is a claim, the bytes are the fact.
    const pdf = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x25, 0xe2, 0xe3]);
    const dir = tempDir();
    const tool = new WebFetchTool(http(streamResponse([pdf], { "content-type": "text/html" })), () => dir);

    const result = await tool.execute({ url: "https://example.com/paper.pdf" }, { sessionId: SESSION_ID });

    expect(result.isError).toBe(false);
    expect(result.content).toContain("Binary body (PDF)");
    expect(result.content).toContain("not displayed");
    expect(result.content).toContain("Saved to:");
    expect(result.content).toContain("xxd -l 256");
    expect(result.content).toContain("strings -a");
    expect(result.content).not.toContain("\uFFFD");
    expect(result.content.length).toBeLessThan(600); // a note, not a payload
    // The bytes on disk are the bytes served: nothing was decoded on the way.
    const saved = result.content.split("Saved to: ")[1].split("\n")[0];
    expect(saved.endsWith(".pdf")).toBe(true);
    expect(readFileSync(saved)).toEqual(pdf);
  });

  it("declares the body even when there is nowhere to save it", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const tool = new WebFetchTool(http(streamResponse([png], { "content-type": "image/png" })), () => undefined);

    const result = await tool.execute({ url: "https://example.com/x.png" });

    expect(result.content).toContain("Binary body (PNG)");
    expect(result.content).toContain("not on disk");
    expect(result.isError).toBe(false);
  });

  it("saves into the ONE cache root, flat: no session in the path, no folder to attribute", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const dir = tempDir();
    const tool = new WebFetchTool(http(streamResponse([png], { "content-type": "image/png" })), () => dir);

    const result = await tool.execute({ url: "https://example.com/x.png" }, { sessionId: SESSION_ID });

    // The bytes are a CACHE of what the URL still produces, so nothing owns them: a per-session
    // folder would be a directory to attribute, sweep and delete — three chances to get it wrong.
    // Compared by DIRECTORY, not by string: the separator is `\` on Windows, and `dir + "/"` is
    // only a prefix of the real path there (it made this test fail on windows-latest alone).
    const saved = result.content.split("Saved to: ")[1].split("\n")[0];
    expect(dirname(saved)).toBe(dir);
    expect(basename(saved)).toMatch(/\.png$/);
    expect(result.content).toContain("temporary file: the OS may delete it");
    expect(result.content).not.toContain(SESSION_ID);
    // One file, straight in the root — and it is the bytes that were served.
    expect(readdirSync(dir)).toEqual([expect.stringMatching(/\.png$/)]);
  });

  it("saves even when no session owns the call: the cache belongs to no one", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const dir = tempDir();
    const tool = new WebFetchTool(http(streamResponse([png], { "content-type": "image/png" })), () => dir);

    const result = await tool.execute({ url: "https://example.com/x.png" }); // no ctx at all

    // With no owner there is nothing to fail closed about: the file is regenerable and the tool is
    // the only writer, so a missing session id costs nothing.
    expect(result.content).toContain("Saved to: ");
    expect(result.content).not.toContain("could not be saved");
    expect(readdirSync(dir)).toHaveLength(1);
  });

  it("trusts the bytes over a `text/plain` header that lies", async () => {
    const tool = new WebFetchTool(
      http(streamResponse([Buffer.from([0x61, 0x00, 0x62])], { "content-type": "text/plain" })),
    );

    const result = await tool.execute({ url: "https://example.com/not-really.txt" });

    expect(result.content).toContain("Binary body (unrecognised format)");
    expect(result.content).not.toContain("not-really.txt\n\nab");
  });

  it("stops downloading at the cap, cancels the body, and says so", async () => {
    // An INFINITE body: the 500MB download nobody wants. The tool is the one that must stop.
    const chunk = new Uint8Array(1024 * 1024).fill(0x61); // 1MB of 'a'
    let pulled = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const tool = new WebFetchTool({
      get: async () => ({
        ok: true,
        status: 200,
        headers: { get: () => "text/plain" },
        text: async () => "",
        json: async () => ({}),
        body,
      }),
      post: async () => {
        throw new Error("no post");
      },
    });

    const result = await tool.execute({ url: "https://example.com/huge.txt" });

    expect(result.content).toContain("Only the first 5.0MB");
    expect(result.content).toContain("NOT read");
    expect(cancelled).toBe(true); // the socket is released, not kept until the timeout
    expect(pulled).toBeLessThanOrEqual(8); // 5MB in 1MB chunks, plus prefetch — not 500
  });

  it("leaves a plain-text body alone (tags are not markup there)", async () => {
    const tool = new WebFetchTool(http(httpResponse("if a <b> then c", { "content-type": "text/plain" })));

    const result = await tool.execute({ url: "https://example.com/notes.txt" });

    expect(result.content).toContain("if a <b> then c");
  });

  it("names the saved file from the BYTES, not from the URL extension", () => {
    const at = new Date("2026-03-01T10:12:44.500Z");
    expect(downloadName("https://x.test/path/fake.png?token=1", { kind: "binary", format: "PDF" }, at)).toBe(
      "20260301-101244-x.test-fake.pdf",
    );
    expect(downloadName("https://x.test/path", { kind: "binary" }, at)).toBe("20260301-101244-x.test-path.bin");
  });

  it("writes nowhere outside the cache root", async () => {
    const dir = tempDir();
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const tool = new WebFetchTool(http(streamResponse([png], { "content-type": "image/png" })), () => dir);

    const result = await tool.execute({ url: "https://example.com/a.png" }, { sessionId: SESSION_ID });

    const saved = result.content.split("Saved to: ")[1].split("\n")[0];
    expect(saved.startsWith(dir)).toBe(true);
    expect(existsSync(saved)).toBe(true);
  });
});

describe("ReadLintsTool", () => {
  const cwd = () => "/workspace";

  it("returns all diagnostics when no paths are given", async () => {
    const diagnostics: DiagnosticsProvider = {
      getDiagnostics: () => [
        {
          uri: "/workspace/a.ts",
          diagnostics: [{ severity: 0, message: "syntax error", line: 2, character: 4 }],
        },
      ],
    };
    const tool = new ReadLintsTool(diagnostics, cwd);

    const result = await tool.execute({});

    expect(result.isError).toBe(false);
    expect(result.content).toContain("a.ts");
    expect(result.content).toContain("[ERROR] L3:5 - syntax error");
    expect(result.content).toContain("1 error(s), 0 warning(s)");
  });

  it("filters by path", async () => {
    const diagnostics: DiagnosticsProvider = {
      getDiagnostics: () => [
        { uri: "/workspace/a.ts", diagnostics: [{ severity: 1, message: "warn a", line: 0, character: 0 }] },
        { uri: "/workspace/b.ts", diagnostics: [{ severity: 0, message: "err b", line: 0, character: 0 }] },
      ],
    };
    const tool = new ReadLintsTool(diagnostics, cwd);

    const result = await tool.execute({ paths: ["a.ts"] });

    expect(result.content).toContain("warn a");
    expect(result.content).not.toContain("err b");
  });

  it("returns no-errors message when clean", async () => {
    const diagnostics: DiagnosticsProvider = { getDiagnostics: () => [] };
    const tool = new ReadLintsTool(diagnostics, cwd);

    const result = await tool.execute({});

    expect(result.content).toContain("No linter errors found");
    // honest: files without an active language server produce no diagnostics,
    // so a zero may be absence of checking, not absence of errors.
    expect(result.content).toContain("active language server");
    expect(result.isError).toBe(false);
  });
});
