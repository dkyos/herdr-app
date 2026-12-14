// A web link clicked in a terminal opens in the browser panel at the right (shown if it was
// hidden). It goes to the default browser, as before, when shared "browser.links" is false,
// off macOS (pages are drawn natively there only), or when the layout's side panel has no
// browser block (a layout from before the panel browser, or another layout).
import { layout, run, shared, window } from "herdr";

function find(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const child of node.children ?? []) {
    const hit = find(child, id);
    if (hit) return hit;
  }
  return null;
}

export function handleLink({ link }) {
  if (shared("browser.links") === false) return "pass";
  if (window()?.platform !== "macos") return "pass";
  const body = find(layout(), "panel-body");
  if (!body?.children?.some(c => c.id === "browser")) return "pass";
  run("browser.panel", { url: link.raw });
  return "handled";
}
