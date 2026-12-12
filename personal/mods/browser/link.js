// A web link clicked in a terminal opens in the browser panel at the right (shown if it was
// hidden), unless shared "browser.links" is false: then the default browser, as before.
import { run, shared } from "herdr";

export function handleLink({ link }) {
  if (shared("browser.links") === false) return "pass";
  run("browser.panel", { url: link.raw });
  return "handled";
}
