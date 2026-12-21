// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  SPINNER,
  asDisclosureButton,
  escapeHtml,
  formatArgs,
  toolLabel,
  toolTargetArg,
  wireCollapsible,
} from "./bubble-chrome";

/**
 * The chrome every bubble is built from, on its own: the escape, the JSON of a call's arguments,
 * the clamped tool name and its target, the fold header that behaves like a button, and the
 * click wiring that hands the fold over to the panel (`setBodyFold` is PASSED IN on purpose:
 * reaching for `setFold` directly would skip the selection release the panel's helper does).
 */

beforeEach(() => {
  document.body.innerHTML = "";
});

describe("escapeHtml", () => {
  it("escapes the four characters that can break out of markup", () => {
    expect(escapeHtml(`a & <b class="x">y</b>`)).toBe("a &amp; &lt;b class=&quot;x&quot;&gt;y&lt;/b&gt;");
  });

  it("treats a missing text as the empty string", () => {
    expect(escapeHtml("")).toBe("");
    expect(escapeHtml(undefined as unknown as string)).toBe("");
  });
});

describe("formatArgs", () => {
  it("pretty-prints the arguments as JSON", () => {
    expect(formatArgs({ path: "a.ts", n: 1 })).toBe('{\n  "path": "a.ts",\n  "n": 1\n}');
  });

  it("prints nothing for an empty or missing arguments object", () => {
    expect(formatArgs(undefined)).toBe("");
    expect(formatArgs(null)).toBe("");
  });

  it("falls back to the string form when JSON cannot serialise the value", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(formatArgs(cyclic)).toBe("[object Object]");
  });
});

describe("toolLabel", () => {
  it("keeps a name that fits untouched", () => {
    const name = "a".repeat(44);
    expect(toolLabel(name)).toBe(name);
  });

  it("clamps a longer name at 44 chars with an ellipsis, never a mid-name cut that lies", () => {
    expect(toolLabel("a".repeat(45))).toBe("a".repeat(44) + "…");
  });
});

describe("toolTargetArg", () => {
  it("reads the subject of the call out of its arguments", () => {
    expect(toolTargetArg({ path: "src/a.ts" })).toBe("src/a.ts");
    expect(toolTargetArg({ command: "ls -la" })).toBe("ls -la");
  });

  it("answers undefined when the call carries no subject", () => {
    expect(toolTargetArg({})).toBeUndefined();
    expect(toolTargetArg("not an object")).toBeUndefined();
  });
});

describe("the spinner", () => {
  it("is a hidden decoration: the word beside it is what announces the state", () => {
    expect(SPINNER).toContain('class="harny-spinner"');
    expect(SPINNER).toContain('aria-hidden="true"');
  });
});

describe("asDisclosureButton", () => {
  let header: HTMLElement;

  beforeEach(() => {
    header = document.createElement("div");
    document.body.appendChild(header);
  });

  it("gives the header the role, the tab stop and the announced state", () => {
    asDisclosureButton(header);
    expect(header.getAttribute("role")).toBe("button");
    expect(header.getAttribute("tabindex")).toBe("0");
    expect(header.getAttribute("aria-expanded")).toBe("false");
  });

  it("keeps an aria-expanded the header already carries", () => {
    header.setAttribute("aria-expanded", "true");
    asDisclosureButton(header);
    expect(header.getAttribute("aria-expanded")).toBe("true");
  });

  it("turns Enter and Space into a click, and swallows only those keys", () => {
    const click = vi.fn();
    header.addEventListener("click", click);
    asDisclosureButton(header);

    header.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    expect(click).not.toHaveBeenCalled();

    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    header.dispatchEvent(enter);
    expect(click).toHaveBeenCalledTimes(1);
    expect(enter.defaultPrevented).toBe(true);

    const space = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
    header.dispatchEvent(space);
    expect(click).toHaveBeenCalledTimes(2);
    expect(space.defaultPrevented).toBe(true);
  });

  it("ignores a missing header", () => {
    expect(() => asDisclosureButton(null)).not.toThrow();
  });
});

describe("wireCollapsible", () => {
  let div: HTMLElement;
  let setBodyFold: ReturnType<typeof vi.fn<(body: Element, open: boolean) => void>>;

  beforeEach(() => {
    div = document.createElement("div");
    div.innerHTML =
      '<div class="tool-header"><span class="tool-toggle"></span></div>' + '<div class="tool-details collapsed"></div>';
    document.body.appendChild(div);
    setBodyFold = vi.fn<(body: Element, open: boolean) => void>();
  });

  it("makes the header a disclosure button", () => {
    wireCollapsible(div, setBodyFold);
    expect(div.querySelector(".tool-header")?.getAttribute("role")).toBe("button");
  });

  it("asks the panel's own fold helper for the INVERSE of the current state", () => {
    wireCollapsible(div, setBodyFold);
    const header = div.querySelector(".tool-header") as HTMLElement;
    const details = div.querySelector(".tool-details") as HTMLElement;

    header.click();
    expect(setBodyFold).toHaveBeenLastCalledWith(details, true);

    details.classList.remove("collapsed");
    header.click();
    expect(setBodyFold).toHaveBeenLastCalledWith(details, false);
  });

  it("does nothing when the details or the toggle are missing", () => {
    const bare = document.createElement("div");
    bare.innerHTML = '<div class="tool-header"></div>';
    document.body.appendChild(bare);
    wireCollapsible(bare, setBodyFold);
    (bare.querySelector(".tool-header") as HTMLElement).click();
    expect(setBodyFold).not.toHaveBeenCalled();
  });
});
