// Folders for the space list: a folder has a name, a color, folds away, and collects spaces
// by hand (its menu, a drag) or by rules on the folder a space works in. A space in a
// colored folder takes the folder's color. Kept in shared "space.folders":
//   { list: [{ id, name, color, folded, rules: ["herdr", "~/github/3_*"] }], of: { space id: folder id or "" } }
// "" files a space under no folder even when a rule matches it.
// The idea follows jankeesvw/herdr-space-folders (MIT); this is a smaller version of it.

import { div, svg } from "gpui-kit";
import { h_flex, v_flex, InputState, Input } from "gpui-base";
import { closeOverlay, home, props, setShared, shared, spaces, tr } from "herdr";

const KEY = "space.folders";
const PENDING = "space.folders.pending";

export function folderData() {
  const d = shared(KEY);
  const list = Array.isArray(d?.list) ? d.list.filter((f) => f && typeof f.id === "string") : [];
  const of = d?.of && typeof d.of === "object" && !Array.isArray(d.of) ? d.of : {};
  return { list, of };
}

export function saveFolders(data) {
  setShared(KEY, { list: data.list, of: data.of });
}

export function changeFolder(id, change) {
  const data = folderData();
  data.list = data.list.map((f) => f.id === id ? { ...f, ...change } : f);
  saveFolders(data);
}

export function addFolder(fields) {
  const data = folderData();
  const id = `f${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  data.list = [...data.list, { id, name: tr("New folder"), color: null, folded: false, rules: [], ...fields }];
  saveFolders(data);
  return id;
}

export function deleteFolder(id) {
  const data = folderData();
  data.list = data.list.filter((f) => f.id !== id);
  for (const [space, folder] of Object.entries(data.of)) if (folder === id) delete data.of[space];
  saveFolders(data);
}

// Files `space` under folder `id` ("" for none, null to let the rules decide).
export function fileSpace(space, id) {
  const data = folderData();
  if (id === null) delete data.of[space];
  else data.of[space] = id;
  // Spaces that are gone leave the map.
  const ids = new Set(spaces().map((s) => s.id));
  for (const k of Object.keys(data.of)) if (!ids.has(k)) delete data.of[k];
  saveFolders(data);
}

// The next space made within half a minute goes into `folder`.
export function newSpaceIn(folder) {
  setShared(PENDING, { folder, at: Date.now(), known: spaces().map((s) => s.id) });
}

// Files a space made by newSpaceIn under its folder; true when it changed something.
export function settlePending(sp) {
  const p = shared(PENDING);
  if (!p) return false;
  if (Date.now() - (p.at ?? 0) > 30000) { setShared(PENDING, null); return false; }
  const known = new Set(p.known ?? []);
  const made = sp.find((s) => !known.has(s.id));
  if (!made) return false;
  setShared(PENDING, null);
  fileSpace(made.id, p.folder);
  return true;
}

const escape = (s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");

// A rule with a slash is a path ("~/code/client-*": `*` is one folder name) matching that
// folder or one inside it; without one it's a folder name anywhere in the path.
export function ruleMatches(rule, cwd) {
  const r = String(rule ?? "").trim().replace(/\/+$/, "");
  if (!r || !cwd) return false;
  const path = cwd.replace(/\/+$/, "");
  const glob = (text) => escape(text).replace(/\*/g, "[^/]*");
  if (r.includes("/")) {
    const full = r.startsWith("~") ? home() + r.slice(1) : r;
    return new RegExp(`^${glob(full)}(?:/|$)`).test(path);
  }
  const name = new RegExp(`^${glob(r)}$`);
  return path.split("/").some((part) => name.test(part));
}

// Which folder each space is in: its own choice first, then the most specific rule.
export function foldersOf(sp, cwdOf, data = folderData()) {
  const known = new Set(data.list.map((f) => f.id));
  const out = new Map();
  for (const s of sp) {
    const own = data.of[s.id];
    if (own === "" || known.has(own)) { if (own) out.set(s.id, own); continue; }
    const cwd = cwdOf(s);
    let best = null, length = -1;
    for (const f of data.list) for (const rule of f.rules ?? []) {
      if (rule.length > length && ruleMatches(rule, cwd)) { best = f.id; length = rule.length; }
    }
    if (best) out.set(s.id, best);
  }
  return out;
}

// The dialog that names a folder and sets its rules (props: folder, or space for a new one).
export class FolderEditor {
  constructor(options, cx) {
    this.options = options;
    const folder = folderData().list.find((f) => f.id === options.folder);
    this.folder = folder ?? null;
    this.name = InputState.new({ value: folder?.name ?? "", placeholder: tr("Folder name") });
    this.rules = InputState.new({ value: (folder?.rules ?? []).join(", "), placeholder: tr("herdr, ~/github/3_*") });
    this.name.on("submit", () => this.save());
    this.rules.on("submit", () => this.save());
    this.name.focus();
    cx.timer.after(300, () => this.name.focus());
    this.handle = cx.focus_handle();
  }

  save() {
    const name = this.name.value().trim() || tr("New folder");
    const rules = this.rules.value().split(",").map((r) => r.trim()).filter(Boolean);
    if (this.folder) changeFolder(this.folder.id, { name, rules });
    else {
      const id = addFolder({ name, rules, color: this.options.color ?? null });
      if (this.options.space) fileSpace(this.options.space, id);
    }
    closeOverlay(props().overlay);
  }

  render(t) {
    const label = (text) => div().pt(14).pb(6).text_size(11.5).text_color(t.dim).child(text);
    const field = (state) => Input.new(state).h(34).px(10).rounded(8).border_1().border_color(t.input)
      .bg(t.background).text_size(12.8).text_color(t.foreground);
    const button = (id, text, primary, action) => h_flex().id(id).h(30).px(14).items_center().rounded(8)
      .border_1().border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground).text_size(12.5).font_medium().cursor_pointer()
      .hover((s) => s.opacity(0.88)).on_click(action).child(text);
    return v_flex().id("folder-editor").track_focus(this.handle).w_full().min_h(0).p(18).bg(t.popover).text_color(t.foreground)
      .on_key_down((e, cx) => { if (e.key === "escape") { closeOverlay(props().overlay); cx.stop_propagation(); } })
      .child(h_flex().items_center().gap(8)
        .child(svg("mods/workspace-chrome/folder.svg").size(15).text_color(t.muted))
        .child(div().flex_1().text_size(15).font_semibold().child(this.folder ? tr("Edit folder") : tr("New folder")))
        .child(div().text_size(11).text_color(t.dim).child("Esc")))
      .child(label(tr("Name")))
      .child(field(this.name))
      .child(label(tr("Collect spaces working in")))
      .child(field(this.rules))
      .child(div().pt(6).text_size(11.5).line_height("16px").text_color(t.dim)
        .child(tr("Comma-separated. A folder name anywhere in the path (herdr), or a path where * is one folder name (~/github/3_*). Spaces you file by hand stay where you put them.")))
      .child(h_flex().pt(18).gap(8).justify_end()
        .child(button("folder-cancel", tr("Cancel"), false, () => closeOverlay(props().overlay)))
        .child(button("folder-save", tr("Save"), true, () => this.save())));
  }
}
