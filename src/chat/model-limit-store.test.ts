import { describe, it, expect } from "vitest";
import { ModelLimitStore } from "./model-limit-store";
import { MAX_CONTEXT_WINDOW } from "../core/config/context-window";

/**
 * The store is the single cache of what a MODEL can do, and its worth is that the three answers it
 * holds stay apart: what a host REPORTED (and therefore caps the sliders), what the USER typed (and
 * therefore does not), and which models were already asked about.
 */

const P = "host-a";
const M = "model-x";
const KEY = `${P}|${M}`;

describe("ModelLimitStore", () => {
  describe("ceilingsFor", () => {
    it("falls back to the global ceiling when nothing is known", () => {
      expect(new ModelLimitStore().ceilingsFor(P, M)).toEqual({
        ctx: MAX_CONTEXT_WINDOW,
        out: MAX_CONTEXT_WINDOW,
      });
    });

    it("uses the known window, and the window as the reply cap when only that is known", () => {
      const store = new ModelLimitStore();
      store.remember(P, M, { context: 128_000 });
      expect(store.ceilingsFor(P, M)).toEqual({ ctx: 128_000, out: 128_000 });
    });

    it("uses BOTH when the output cap is known too", () => {
      const store = new ModelLimitStore();
      store.remember(P, M, { context: 128_000, output: 16_000 });
      expect(store.ceilingsFor(P, M)).toEqual({ ctx: 128_000, out: 16_000 });
    });

    it("answers the global ceiling for a model whose provider or model is missing", () => {
      const store = new ModelLimitStore();
      store.remember(P, M, { context: 128_000 });
      expect(store.ceilingsFor(undefined, M).ctx).toBe(MAX_CONTEXT_WINDOW);
      expect(store.ceilingsFor(P, undefined).ctx).toBe(MAX_CONTEXT_WINDOW);
    });

    it("does not read a half-key: an empty model is NOT the same row as a stored one", () => {
      const store = new ModelLimitStore();
      // A key with an empty model half is a row the store can hold (a provider that reports a
      // blank id) but that no slider may ever read as a limit for the missing model.
      store.remember(P, "", { context: 128_000 });
      expect(store.ceilingsFor(P, "").ctx).toBe(MAX_CONTEXT_WINDOW);
      expect(store.ceilingsFor(undefined, M).ctx).toBe(MAX_CONTEXT_WINDOW);
    });

    it("keys by provider AND model: another provider's numbers are not this model's", () => {
      const store = new ModelLimitStore();
      store.remember(P, M, { context: 128_000 });
      expect(store.ceilingsFor("host-b", M).ctx).toBe(MAX_CONTEXT_WINDOW);
    });
  });

  describe("known", () => {
    it("is empty for a model nobody reported", () => {
      expect(new ModelLimitStore().known(P, M)).toEqual({});
    });

    it("carries only the side that is known", () => {
      const store = new ModelLimitStore();
      store.remember(P, M, { context: 128_000 });
      expect(store.known(P, M)).toEqual({ context: 128_000 });
      const other = new ModelLimitStore();
      other.remember(P, M, { output: 16_000 });
      expect(other.known(P, M)).toEqual({ output: 16_000 });
    });

    it("carries both sides once both are known", () => {
      const store = new ModelLimitStore();
      store.remember(P, M, { context: 128_000 });
      store.remember(P, M, { output: 16_000 });
      expect(store.known(P, M)).toEqual({ context: 128_000, output: 16_000 });
    });
  });

  describe("remember", () => {
    it("stores both sides and reports that something was stored", () => {
      const store = new ModelLimitStore();
      expect(store.remember(P, M, { context: 128_000, output: 16_000 })).toBe(true);
      expect(store.context.get(KEY)).toBe(128_000);
      expect(store.output.get(KEY)).toBe(16_000);
    });

    it("stores one side alone and leaves the other untouched", () => {
      const store = new ModelLimitStore();
      store.remember(P, M, { context: 128_000 });
      expect(store.context.get(KEY)).toBe(128_000);
      expect(store.output.has(KEY)).toBe(false);

      store.remember(P, M, { output: 16_000 });
      expect(store.context.get(KEY)).toBe(128_000);
      expect(store.output.get(KEY)).toBe(16_000);
    });

    it("stores NOTHING for a caller with no provider: there is no key to store it under", () => {
      const store = new ModelLimitStore();
      expect(store.remember(undefined, M, { context: 128_000, output: 16_000 })).toBe(false);
      expect(store.context.size).toBe(0);
      expect(store.output.size).toBe(0);
    });

    it("stores nothing, and says so, when neither side came back", () => {
      const store = new ModelLimitStore();
      expect(store.remember(P, M, {})).toBe(false);
      expect(store.context.size).toBe(0);
      expect(store.output.size).toBe(0);
    });

    it("overwrites a stored side with the newer number", () => {
      const store = new ModelLimitStore();
      store.remember(P, M, { context: 128_000 });
      store.remember(P, M, { context: 200_000 });
      expect(store.context.get(KEY)).toBe(200_000);
    });

    it("keeps a zero out of the maps: 0 is 'not reported', not a limit", () => {
      const store = new ModelLimitStore();
      expect(store.remember(P, M, { context: 0, output: 0 })).toBe(false);
      expect(store.context.has(KEY)).toBe(false);
      expect(store.output.has(KEY)).toBe(false);
    });
  });

  describe("user limits", () => {
    it("has no answer for a model the user was never asked about", () => {
      expect(new ModelLimitStore().userFor(P, M)).toBeUndefined();
    });

    it("keeps the user's answer, and keeps it OUT of the reported maps", () => {
      const store = new ModelLimitStore();
      store.rememberUser(P, M, { context: 32_000, output: 4_000 });
      expect(store.userFor(P, M)).toEqual({ context: 32_000, output: 4_000 });
      expect(store.context.has(KEY)).toBe(false);
      expect(store.output.has(KEY)).toBe(false);
      expect(store.ceilingsFor(P, M).ctx).toBe(MAX_CONTEXT_WINDOW);
    });

    it("keys the answer by provider too", () => {
      const store = new ModelLimitStore();
      store.rememberUser(P, M, { context: 32_000, output: 4_000 });
      expect(store.userFor("host-b", M)).toBeUndefined();
    });

    it("drops an answer with no provider: the question was not about a keyable model", () => {
      const store = new ModelLimitStore();
      store.rememberUser(undefined, M, { context: 32_000, output: 4_000 });
      expect(store.userFor(P, M)).toBeUndefined();
      // Not even under a made-up provider spelled like the missing one.
      expect(store.userFor("undefined", M)).toBeUndefined();
    });

    it("overwrites an earlier answer for the same model", () => {
      const store = new ModelLimitStore();
      store.rememberUser(P, M, { context: 32_000, output: 4_000 });
      store.rememberUser(P, M, { context: 64_000, output: 8_000 });
      expect(store.userFor(P, M)).toEqual({ context: 64_000, output: 8_000 });
    });
  });

  describe("asked", () => {
    it("is false until the model is marked, then true for that provider only", () => {
      const store = new ModelLimitStore();
      expect(store.asked(P, M)).toBe(false);
      store.markAsked(P, M);
      expect(store.asked(P, M)).toBe(true);
      expect(store.asked("host-b", M)).toBe(false);
      expect(store.asked(P, "model-y")).toBe(false);
    });
  });
});
