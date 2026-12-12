// A web link clicked in a terminal opens in Chrome beside Herdr, unless that's turned off
// (shared "side-browser.links" = false) or Chrome can't be driven: then the default browser.
import { openBeside, linksOn } from "./side.js";

export async function handleLink({ link }) {
  if (!linksOn()) return "pass";
  const error = await openBeside(link.raw);
  return error ? "pass" : "handled";
}
