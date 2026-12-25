// The Notes row above the spaces: opens the notes (the `vault` mod) in a tab, with today's note and
// a menu for the rest beside it, and the open notes under it, as a space has its tabs.
import { div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { appHome, closeOverlay, exec, openOverlay, panes, props, readTextFile, run, setShared, shared, spaces, tr } from "herdr";

const book = size => svg("mods/vault/book-open.svg").size(size).flex_none();

// Shows the vault's tab (its own if open, else a new one). `command` waits in shared
// `vault.request` until the vault has been read, so it also works on a tab just opened.
export function openVault(command = null) {
  if (command) setShared("vault.request", { command, at: Date.now() });
  const open = panes().find(p => p.mod === "vault");
  if (open) run("tab.select", { id: open.tab });
  else run("tab.new", { name: "Notes", mod: "vault" });
}

const openMenu = () => openOverlay({ mod: "sheet-side-tabs", kind: "popup", width: 230, height: 190, props: { menu: "vault" } });

// Syncs the vault while Herdr is open: the sidebar is always there, the vault's tab isn't. Asks
// each minute; sync.py knows whether it's time and never runs twice at once.
export class VaultSync {
  constructor(cx, persist) {
    if (!persist) return;
    cx.spawn(async (cx) => {
      await cx.sleep(5000);
      for (;;) {
        await this.tick().catch(() => {});
        await cx.sleep(60000);
      }
    });
  }

  async tick() {
    const config = JSON.parse(await readTextFile(`${appHome()}/data/vault-sync/config.json`) ?? "null");
    if (!config?.repo || !config.enabled) return;
    const { stdout } = await exec("/usr/bin/python3", ["-I", `${appHome()}/mods/vault/sync.py`, "run", "--due"], { timeout: 600000 });
    const now = JSON.parse(stdout);
    if (JSON.stringify(now) !== JSON.stringify(shared("vault.sync"))) setShared("vault.sync", now);
  }
}

export function vaultItems() {
  const item = (label, icon, action, separated = false) => ({ label, icon, separated, action: () => {
    closeOverlay(props().overlay);
    action();
  } });
  return [
    item(tr("Open notes"), "file-text", () => openVault()),
    item(tr("Today's note"), "clock", () => openVault("daily")),
    item(tr("Find or create a note"), "search", () => openVault("quick")),
    item(tr("Notes settings"), "settings", () => openVault("settings"), true),
  ];
}

// A tab that only holds the notes is listed under Notes, not in its space.
export const isNotesTab = (id, ps) => { const mine = ps.filter(p => p.tab === id); return mine.length > 0 && mine.every(p => p.mod === "vault"); };

let folded = null;
const isFolded = () => folded ??= localStorage.getItem("notes.folded") === "1";

export function vaultRow(t, narrow, button) {
  const shown = panes().some(p => p.mod === "vault" && p.focused);
  if (narrow) {
    return h_flex().id("sheet-vault").h(30).flex_none().items_center().justify_center().cursor_pointer()
      .text_color(shown ? t.foreground : t.dim).hover(s => s.text_color(t.foreground)).tooltip(tr("Notes"))
      .on_click(() => openVault()).on_mouse_down("right", openMenu).child(book(15));
  }
  const { list = [], at = null } = shared("vault.tabs") ?? {};
  const row = h_flex().flex_none().h(30).pr(8).items_center().rounded(7)
    .when(shown, el => el.bg(t.selected))
    .child(h_flex().id("sheet-vault").flex_1().min_w(0).h_full().px(9).gap(9).items_center().rounded(7)
      .text_size(12.8).text_color(shown ? t.foreground : t.muted).cursor_pointer()
      .hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip(tr("Open notes"))
      .on_click(() => openVault()).on_mouse_down("right", openMenu)
      .child(book(15)).child(div().min_w(0).truncate().child(tr("Notes"))))
    .child(button(t, "sheet-vault-daily", "square-pen", tr("Today's note"), () => openVault("daily")))
    .child(button(t, "sheet-vault-menu", "settings", tr("Notes menu"), openMenu))
    .when(list.length > 0, el => el.child(button(t, "sheet-vault-fold", isFolded() ? "chevron-right" : "chevron-down",
      isFolded() ? tr("Show the open notes") : tr("Hide the open notes"), (_e, cx) => {
        folded = !isFolded();
        localStorage.setItem("notes.folded", folded ? "1" : "0");
        cx.notify();
      })));
  return v_flex().flex_none().mt(6).mx(8).child(row)
    .when(list.length > 0 && !isFolded(), el => el.child(v_flex().id("sheet-notes").flex_none().max_h(24 * 10).overflow_y_scrollbar().mode("hover")
      .children(list.map(rel => noteRow(t, rel, shown && rel === at)))));
}

// Out of sight the notes' mod gets no commands: the note leaves the list here, and `vault.closed`
// tells the mod when it is back.
function closeNote(rel) {
  const tabs = new Set(panes().filter(p => p.mod === "vault").map(p => p.tab));
  if (spaces().some(s => s.active && s.tabs.some(c => c.active && tabs.has(c.id)))) { run(`vault.close:${rel}`); return; }
  const { list = [], at = null } = shared("vault.tabs") ?? {};
  setShared("vault.closed", [...(shared("vault.closed") ?? []), rel]);
  setShared("vault.tabs", { list: list.filter(r => r !== rel), at: at === rel ? null : at });
}

// An open note, as a space's tab is drawn.
function noteRow(t, rel, on) {
  const name = rel.split("/").pop().replace(/\.md$/i, "");
  return h_flex().id(`sheet-note-${rel}`).relative().h(24).flex_none().pl(32).pr(4).gap(6).items_center().rounded(6).text_size(12)
    .text_color(on ? t.foreground : t.dim).cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip(rel)
    .when(on, el => el.font_medium().child(div().absolute().left(23).top(7).bottom(7).w(2).rounded(1).bg(t.accent)))
    .on_click(() => openVault(`open:${rel}`))
    .child(svg("mods/workspace-chrome/file-text.svg").size(13).flex_none().opacity(on ? 1 : 0.6))
    .child(div().flex_1().min_w(0).truncate().child(name))
    .child(h_flex().id(`sheet-note-x-${rel}`).size(18).flex_none().items_center().justify_center().rounded(4).text_color(t.dim)
      .hover(s => s.bg(t.selected).text_color(t.foreground)).tooltip(tr("Close this note"))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); closeNote(rel); })
      .child(svg("mods/workspace-chrome/x.svg").size(11)));
}
