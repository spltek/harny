/**
 * THE SLASH MENU — skill autocomplete for the FIRST token of a "/"-led prompt, and the keys it
 * claims while it is open.
 *
 * It exists for one gesture: type `/` and the installed skills are on offer without having to
 * remember their names. That is also the whole of its rule — the prompt must START with the slash
 * and hold no space yet (`updateSlashMenu`): a slash later in a sentence is just a slash, and a
 * menu that popped up mid-sentence would cover the text the reader is writing.
 *
 * It owns the list it is showing (the filtered items and the highlighted row) and the skill list
 * the host last sent, so the two can never disagree: a `skills` push while the menu is open
 * re-filters the same query instead of leaving rows for skills that are gone.
 *
 * The keys are the panel's to route, the verdict the module's: `handleKey` answers "I took it" so
 * the prompt's own Enter/Escape rules stay in one place (`view.ts`) and this menu is the one
 * overlay that gets a key BEFORE the prompt does.
 */
export interface SlashSkill {
  name: string;
  description: string;
}

interface SlashItem {
  cmd: string;
  description: string;
}

export interface SlashMenuDeps {
  /** `#slash-menu`, the box that floats above the prompt. */
  menu: HTMLElement;
  /** The prompt itself: what is read for the query, whose box the menu is placed over. */
  input: HTMLTextAreaElement;
  /** Recompute the prompt's height after a pick wrote into it. */
  resize(): void;
}

export interface SlashMenu {
  /** The skills the host last sent (also re-filters an open menu). */
  setSkills(skills: SlashSkill[]): void;
  /** Show/refresh the menu: only for the FIRST token of a "/"-led prompt. */
  update(): void;
  /** Move the highlight by `delta`, wrapping at both ends. */
  move(delta: number): void;
  /** Take the highlighted command into the prompt. */
  select(): void;
  hide(): void;
  visible(): boolean;
  /** Keys the menu claims while it is open: `true` means the event was consumed. */
  handleKey(e: KeyboardEvent): boolean;
}

export function createSlashMenu(deps: SlashMenuDeps): SlashMenu {
  const { menu, input } = deps;

  let skills: SlashSkill[] = [];
  let items: SlashItem[] = [];
  let index = 0;

  function hide(): void {
    menu.classList.add("hidden");
    items = [];
    index = 0;
  }

  function visible(): boolean {
    return !menu.classList.contains("hidden");
  }

  function render(): void {
    menu.innerHTML = "";
    items.forEach((it, i) => {
      const el = document.createElement("div");
      el.className = "slash-item" + (i === index ? " active" : "");
      el.setAttribute("role", "option");
      const cmd = document.createElement("div");
      cmd.className = "slash-cmd";
      cmd.textContent = it.cmd;
      el.appendChild(cmd);
      if (it.description) {
        const desc = document.createElement("div");
        desc.className = "slash-desc";
        desc.textContent = it.description;
        el.appendChild(desc);
      }
      // mousedown (not click) + preventDefault keeps the textarea focused.
      el.addEventListener("mousedown", (e) => {
        e.preventDefault();
        index = i;
        select();
      });
      menu.appendChild(el);
    });
    menu.classList.remove("hidden");
    const rect = input.getBoundingClientRect();
    const h = menu.offsetHeight;
    menu.style.left = rect.left + "px";
    menu.style.width = Math.max(200, rect.width) + "px";
    menu.style.top = Math.max(8, rect.top - h - 6) + "px";
  }

  function update(): void {
    const value = input.value;
    if (!value.startsWith("/") || /\s/.test(value)) {
      hide();
      return;
    }
    const q = value.slice(1).toLowerCase();
    const all: SlashItem[] = [
      { cmd: "/skills", description: "List installed skills" },
      ...skills.map((s) => ({ cmd: `/skill ${s.name}`, description: s.description })),
    ];
    items = all.filter((it) => {
      const c = it.cmd.slice(1).toLowerCase();
      return c.startsWith(q) || c.includes(q);
    });
    if (items.length === 0) {
      hide();
      return;
    }
    index = Math.min(index, items.length - 1);
    render();
  }

  function move(delta: number): void {
    if (items.length === 0) return;
    index = (index + delta + items.length) % items.length;
    render();
  }

  function select(): void {
    const it = items[index];
    if (!it) return;
    input.value = it.cmd + " ";
    hide();
    deps.resize();
    input.focus();
  }

  function handleKey(e: KeyboardEvent): boolean {
    if (!visible()) return false;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      move(1);
      return true;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      move(-1);
      return true;
    }
    if (e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      select();
      return true;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      hide();
      return true;
    }
    return false;
  }

  return {
    setSkills: (next) => {
      skills = next;
    },
    update,
    move,
    select,
    hide,
    visible,
    handleKey,
  };
}
