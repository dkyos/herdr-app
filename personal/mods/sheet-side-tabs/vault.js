// The Obsidian row above the spaces: opens the vault (the `vault` mod) in a tab, with today's
// note and a menu for the rest beside it.
import { div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { appHome, closeOverlay, exec, openOverlay, panes, props, readTextFile, run, setShared, shared, tr } from "herdr";

const gem = size => svg("mods/vault/gem.svg").size(size).flex_none();

// Shows the vault's tab (its own if open, else a new one). `command` waits in shared
// `vault.request` until the vault has been read, so it also works on a tab just opened.
export function openVault(command = null) {
  if (command) setShared("vault.request", { command, at: Date.now() });
  const open = panes().find(p => p.mod === "vault");
  if (open) run("tab.select", { id: open.tab });
  else run("tab.new", { name: "Vault", mod: "vault" });
}

const openMenu = () => openOverlay({ mod: "sheet-side-tabs", kind: "popup", width: 230, height: 220, props: { menu: "vault" } });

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
    item(tr("Open the Obsidian app"), "panel-right", () => { exec("open", ["-a", "Obsidian"]).catch(() => {}); }, true),
    item(tr("Vault settings"), "settings", () => openVault("settings")),
  ];
}

export function vaultRow(t, narrow, button) {
  const shown = panes().some(p => p.mod === "vault" && p.focused);
  if (narrow) {
    return h_flex().id("sheet-vault").h(30).flex_none().items_center().justify_center().cursor_pointer()
      .text_color(shown ? t.foreground : t.dim).hover(s => s.text_color(t.foreground)).tooltip(tr("Obsidian"))
      .on_click(() => openVault()).on_mouse_down("right", openMenu).child(gem(15));
  }
  return h_flex().flex_none().mt(6).mx(8).h(30).pr(8).items_center().rounded(7)
    .when(shown, el => el.bg(t.selected))
    .child(h_flex().id("sheet-vault").flex_1().min_w(0).h_full().px(9).gap(9).items_center().rounded(7)
      .text_size(12.8).text_color(shown ? t.foreground : t.muted).cursor_pointer()
      .hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip(tr("Open your Obsidian notes"))
      .on_click(() => openVault()).on_mouse_down("right", openMenu)
      .child(gem(15)).child(div().min_w(0).truncate().child(tr("Obsidian"))))
    .child(button(t, "sheet-vault-daily", "square-pen", tr("Today's note"), () => openVault("daily")))
    .child(button(t, "sheet-vault-menu", "chevron-down", tr("Obsidian menu"), openMenu));
}
