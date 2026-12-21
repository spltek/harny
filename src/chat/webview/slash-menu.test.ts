// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { createSlashMenu, type SlashMenu, type SlashMenuDeps } from "./slash-menu";

/**
 * The slash menu on its own: when it is allowed to exist (a prompt that STARTS with "/" and holds
 * no space), what it lists, which row is highlighted, and the keys it takes before the prompt sees
 * them.
 *
 * `view.test.ts` types into the real panel; these pin the rules the panel cannot show one at a
 * time — the substring match, the wrap at both ends, the clamp when a `skills` push shrinks the
 * list under the highlight, and the promise that a menu that is CLOSED claims no key at all.
 */

let menu: HTMLDivElement;
let input: HTMLTextAreaElement;
let resize: ReturnType<typeof vi.fn<() => void>>;
let slash: SlashMenu;

const rows = (): HTMLElement[] => Array.from(menu.querySelectorAll<HTMLElement>(".slash-item"));
const rowText = (el: HTMLElement): string => el.textContent ?? "";

/** jsdom has no layout: the menu is positioned from the prompt's box and its own height. */
function layout(left: number, width: number, height: number): void {
  input.getBoundingClientRect = () => ({
    left,
    width,
    top: 300,
    height: 40,
    right: left + width,
    bottom: 340,
    x: left,
    y: 300,
    toJSON: () => ({}),
  });
  Object.defineProperty(menu, "offsetHeight", { value: height, configurable: true });
}

beforeEach(() => {
  document.body.innerHTML = `<textarea id="prompt"></textarea><div id="slash-menu" class="hidden"></div>`;
  menu = document.getElementById("slash-menu") as HTMLDivElement;
  input = document.getElementById("prompt") as HTMLTextAreaElement;
  resize = vi.fn<() => void>();
  const deps: SlashMenuDeps = { menu, input, resize };
  slash = createSlashMenu(deps);
  layout(40, 260, 48);
});

const key = (k: string): KeyboardEvent => new KeyboardEvent("keydown", { key: k, cancelable: true });

describe("update: when the menu exists", () => {
  it("stays closed unless the prompt STARTS with a slash", () => {
    for (const value of ["", "hello", "a /skill", "/skill x"]) {
      input.value = value;
      slash.update();
      expect(slash.visible(), JSON.stringify(value)).toBe(false);
    }
  });

  it("shows the built-in command for a lone slash", () => {
    input.value = "/";
    slash.update();
    expect(slash.visible()).toBe(true);
    expect(rows()).toHaveLength(1);
    expect(rowText(rows()[0])).toBe("/skillsList installed skills");
  });

  it("lists the installed skills under it", () => {
    slash.setSkills([
      { name: "review", description: "Review a diff" },
      { name: "deploy", description: "Ship it" },
    ]);
    input.value = "/";
    slash.update();
    expect(rows().map(rowText)).toEqual([
      "/skillsList installed skills",
      "/skill reviewReview a diff",
      "/skill deployShip it",
    ]);
  });

  it("matches by prefix OR substring, case-insensitively", () => {
    slash.setSkills([{ name: "review", description: "Review a diff" }]);
    input.value = "/REV";
    slash.update();
    expect(rows().map(rowText)).toEqual(["/skill reviewReview a diff"]);
    input.value = "/view";
    slash.update();
    expect(rows().map(rowText)).toEqual(["/skill reviewReview a diff"]);
    input.value = "/review";
    slash.update();
    expect(slash.visible()).toBe(true);
  });

  it("hides itself when nothing matches", () => {
    input.value = "/zzz";
    slash.update();
    expect(slash.visible()).toBe(false);
    expect(menu.children).toHaveLength(0);
  });

  it("filters the skills the host sent, and a push clears rows that are gone", () => {
    slash.setSkills([{ name: "review", description: "a" }]);
    input.value = "/rev";
    slash.update();
    expect(rows()).toHaveLength(1);
    slash.setSkills([]);
    slash.update();
    expect(slash.visible()).toBe(false);
  });
});

describe("the rows", () => {
  it("marks the highlighted one and gives each the option role", () => {
    input.value = "/";
    slash.update();
    slash.setSkills([{ name: "review", description: "a" }]);
    input.value = "/s";
    slash.update();
    const [builtin, skill] = rows();
    expect(builtin.classList.contains("active")).toBe(true);
    expect(skill.classList.contains("active")).toBe(false);
    expect(builtin.getAttribute("role")).toBe("option");
    expect(skill.querySelector(".slash-cmd")?.textContent).toBe("/skill review");
    expect(skill.querySelector(".slash-desc")?.textContent).toBe("a");
  });

  it("omits the description row when a skill has none", () => {
    slash.setSkills([{ name: "plain", description: "" }]);
    input.value = "/plain";
    slash.update();
    expect(rows()[0].querySelector(".slash-desc")).toBeNull();
  });

  it("places itself above the prompt, at least 200 wide and never off the top", () => {
    input.value = "/";
    slash.update();
    expect(menu.style.left).toBe("40px");
    expect(menu.style.width).toBe("260px");
    expect(menu.style.top).toBe("246px");
    layout(10, 90, 500);
    slash.update();
    expect(menu.style.width).toBe("200px");
    expect(menu.style.top).toBe("8px");
  });
});

describe("the highlight", () => {
  beforeEach(() => {
    slash.setSkills([
      { name: "alpha", description: "" },
      { name: "beta", description: "" },
    ]);
    input.value = "/";
    slash.update();
  });

  it("wraps at both ends", () => {
    slash.move(1);
    expect(rows()[1].classList.contains("active")).toBe(true);
    slash.move(1);
    expect(rows()[2].classList.contains("active")).toBe(true);
    slash.move(1);
    expect(rows()[0].classList.contains("active")).toBe(true);
    slash.move(-1);
    expect(rows()[2].classList.contains("active")).toBe(true);
  });

  it("does nothing when the list is empty", () => {
    slash.hide();
    slash.move(1);
    expect(slash.visible()).toBe(false);
  });

  it("clamps when the list shrinks under it", () => {
    slash.move(2);
    input.value = "/beta";
    slash.update();
    expect(rows()).toHaveLength(1);
    expect(rows()[0].classList.contains("active")).toBe(true);
  });
});

describe("select", () => {
  it("writes the command and a space, closes, re-measures and returns the caret", () => {
    input.value = "/";
    slash.update();
    slash.select();
    expect(input.value).toBe("/skills ");
    expect(slash.visible()).toBe(false);
    expect(resize).toHaveBeenCalled();
    expect(document.activeElement).toBe(input);
  });

  it("writes the highlighted skill, not the first", () => {
    slash.setSkills([{ name: "review", description: "" }]);
    input.value = "/";
    slash.update();
    slash.move(1);
    slash.select();
    expect(input.value).toBe("/skill review ");
  });

  it("does nothing with no items", () => {
    slash.select();
    expect(input.value).toBe("");
    expect(resize).not.toHaveBeenCalled();
  });

  it("a mousedown on a row picks THAT row and keeps the prompt focused", () => {
    slash.setSkills([{ name: "review", description: "" }]);
    input.value = "/";
    slash.update();
    const down = new MouseEvent("mousedown", { cancelable: true, bubbles: true });
    rows()[1].dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    expect(input.value).toBe("/skill review ");
    expect(slash.visible()).toBe(false);
  });
});

describe("handleKey", () => {
  it("claims nothing while the menu is closed", () => {
    for (const k of ["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"]) {
      const e = key(k);
      expect(slash.handleKey(e), k).toBe(false);
      expect(e.defaultPrevented, k).toBe(false);
    }
  });

  it("takes arrows, Enter, Tab and Escape while it is open", () => {
    input.value = "/";
    slash.update();
    const down = key("ArrowDown");
    expect(slash.handleKey(down)).toBe(true);
    expect(down.defaultPrevented).toBe(true);
    const up = key("ArrowUp");
    expect(slash.handleKey(up)).toBe(true);
    expect(up.defaultPrevented).toBe(true);
    const tab = key("Tab");
    expect(slash.handleKey(tab)).toBe(true);
    expect(tab.defaultPrevented).toBe(true);
    expect(input.value).toBe("/skills ");
    expect(slash.visible()).toBe(false);
  });

  it("Enter picks the highlighted row too", () => {
    input.value = "/";
    slash.update();
    expect(slash.handleKey(key("Enter"))).toBe(true);
    expect(input.value).toBe("/skills ");
  });

  it("Escape closes it without picking anything", () => {
    input.value = "/";
    slash.update();
    const esc = key("Escape");
    expect(slash.handleKey(esc)).toBe(true);
    expect(esc.defaultPrevented).toBe(true);
    expect(slash.visible()).toBe(false);
    expect(input.value).toBe("/");
    expect(resize).not.toHaveBeenCalled();
  });

  it("leaves every other key to the prompt", () => {
    input.value = "/";
    slash.update();
    for (const k of ["a", "Backspace", " ", "ArrowLeft"]) {
      const e = key(k);
      expect(slash.handleKey(e), k).toBe(false);
      expect(e.defaultPrevented, k).toBe(false);
    }
    expect(slash.visible()).toBe(true);
  });
});

describe("hide / visible", () => {
  it("hide clears the highlight so the next open starts at the top", () => {
    slash.setSkills([{ name: "review", description: "" }]);
    input.value = "/";
    slash.update();
    slash.move(2);
    slash.hide();
    expect(slash.visible()).toBe(false);
    slash.update();
    expect(rows()[0].classList.contains("active")).toBe(true);
  });

  it("visible follows the hidden class the markup starts with", () => {
    expect(slash.visible()).toBe(false);
    menu.classList.remove("hidden");
    expect(slash.visible()).toBe(true);
  });
});
