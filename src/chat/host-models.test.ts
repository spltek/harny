import { describe, it, expect, vi } from "vitest";
import { HostModels, HOST_MODEL_CACHE_TTL_MS, HOST_MODEL_FAILURE_TTL_MS } from "./host-models";
import type { ModelInfo } from "../core/llm/model-list";

/**
 * A host's model list, asked for on every config build (i.e. on every setting write), so the cache
 * is not an optimisation: it is what keeps an unreachable host from making every toggle wait for
 * its connect timeout. The two TTLs and the endpoint key are the whole behaviour.
 */

interface Harness {
  host: HostModels;
  fetch: ReturnType<typeof vi.fn>;
  log: ReturnType<typeof vi.fn>;
  setEndpoint(name: string, endpoint: { baseUrl?: string; apiKey?: string } | undefined): void;
  advance(ms: number): void;
}

function harness(modelInfo: ModelInfo[] = [{ id: "m1" }]): Harness {
  let now = 1_000;
  const endpoints = new Map<string, { baseUrl?: string; apiKey?: string } | undefined>([
    ["host-a", { baseUrl: "https://a.test", apiKey: "ka" }],
  ]);
  const fetch = vi.fn(async () => modelInfo);
  const log = vi.fn();
  const host = new HostModels({
    endpoint: (name) => endpoints.get(name),
    fetch,
    now: () => now,
    log,
  });
  return {
    host,
    fetch,
    log,
    setEndpoint: (name, endpoint) => void endpoints.set(name, endpoint),
    advance: (ms) => void (now += ms),
  };
}

describe("HostModels", () => {
  it("asks the endpoint once and answers the same list while the cache is fresh", async () => {
    const h = harness();
    expect(await h.host.models("host-a")).toEqual([{ id: "m1" }]);
    h.advance(HOST_MODEL_CACHE_TTL_MS - 1);
    expect(await h.host.models("host-a")).toEqual([{ id: "m1" }]);
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(h.fetch).toHaveBeenCalledWith({ baseUrl: "https://a.test", apiKey: "ka" });
  });

  it("asks again once a SUCCESS is as old as its TTL: a host that came up must show up", async () => {
    const h = harness();
    await h.host.models("host-a");
    h.advance(HOST_MODEL_CACHE_TTL_MS);
    await h.host.models("host-a");
    expect(h.fetch).toHaveBeenCalledTimes(2);
  });

  it("keys the cache by ENDPOINT: editing the url or the key is a different host", async () => {
    const h = harness();
    await h.host.models("host-a");
    h.setEndpoint("host-a", { baseUrl: "https://b.test", apiKey: "ka" });
    await h.host.models("host-a");
    expect(h.fetch).toHaveBeenCalledTimes(2);
    h.setEndpoint("host-a", { baseUrl: "https://b.test", apiKey: "kb" });
    await h.host.models("host-a");
    expect(h.fetch).toHaveBeenCalledTimes(3);
  });

  it("keeps two providers on the same endpoint apart", async () => {
    const h = harness();
    h.setEndpoint("host-b", { baseUrl: "https://a.test", apiKey: "ka" });
    await h.host.models("host-a");
    await h.host.models("host-b");
    expect(h.fetch).toHaveBeenCalledTimes(2);
  });

  it("answers a provider with no api key (the endpoint key spells it as empty)", async () => {
    const h = harness();
    h.setEndpoint("host-a", { baseUrl: "https://a.test" });
    await h.host.models("host-a");
    expect(h.fetch).toHaveBeenCalledWith({ baseUrl: "https://a.test", apiKey: undefined });
    expect(await h.host.models("host-a")).toEqual([{ id: "m1" }]);
    expect(h.fetch).toHaveBeenCalledTimes(1);
  });

  it("refuses a provider that is not configured, or has no url, without a fetch", async () => {
    const h = harness();
    h.setEndpoint("host-c", { apiKey: "kc" });
    await expect(h.host.models("host-c")).rejects.toThrow("no baseUrl configured");
    await expect(h.host.models("nobody")).rejects.toThrow("no baseUrl configured");
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it("remembers a FAILURE and re-throws it while the failure TTL lasts", async () => {
    const h = harness();
    h.fetch.mockRejectedValueOnce(new Error("connect timeout"));
    await expect(h.host.models("host-a")).rejects.toThrow("connect timeout");
    // Still remembered past the SUCCESS ttl: that gap is the whole point of the second TTL.
    h.advance(HOST_MODEL_CACHE_TTL_MS + 1);
    await expect(h.host.models("host-a")).rejects.toThrow("connect timeout");
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(HOST_MODEL_FAILURE_TTL_MS).toBeGreaterThan(HOST_MODEL_CACHE_TTL_MS);
  });

  it("asks again once the failure is as old as its TTL", async () => {
    const h = harness();
    h.fetch.mockRejectedValueOnce(new Error("connect timeout"));
    await expect(h.host.models("host-a")).rejects.toThrow("connect timeout");
    h.advance(HOST_MODEL_FAILURE_TTL_MS);
    expect(await h.host.models("host-a")).toEqual([{ id: "m1" }]);
    expect(h.fetch).toHaveBeenCalledTimes(2);
  });

  it("re-throws the ORIGINAL failure, even when it is not an Error", async () => {
    const h = harness();
    h.fetch.mockRejectedValueOnce("plain string");
    await expect(h.host.models("host-a")).rejects.toBe("plain string");
    await expect(h.host.models("host-a")).rejects.toThrow("plain string");
  });

  it("a success overrides a remembered failure", async () => {
    const h = harness();
    h.fetch.mockRejectedValueOnce(new Error("down"));
    await expect(h.host.models("host-a")).rejects.toThrow("down");
    h.advance(HOST_MODEL_FAILURE_TTL_MS);
    expect(await h.host.models("host-a")).toEqual([{ id: "m1" }]);
    h.advance(1);
    expect(await h.host.models("host-a")).toEqual([{ id: "m1" }]);
    expect(h.fetch).toHaveBeenCalledTimes(2);
  });

  it("logs how many models reported a context window, with an example when there is one", async () => {
    const h = harness([{ id: "m1", contextLength: 128_000 }, { id: "m2" }]);
    await h.host.models("host-a");
    expect(h.log).toHaveBeenCalledWith("[models] host-a: 2 model(s), 1 with a context window (e.g. m1 = 128000)");
  });

  it("logs a line without the example when no model reported one", async () => {
    const h = harness([{ id: "m1" }, { id: "m2" }]);
    await h.host.models("host-a");
    expect(h.log).toHaveBeenCalledWith("[models] host-a: 2 model(s), 0 with a context window");
  });
});
