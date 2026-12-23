// Makes mods/vault/live.html, one file with everything in it: bun install && bun build.js
import { readdirSync, readFileSync } from "node:fs";
const at = p => new URL(p, import.meta.url).pathname;
const built = await Bun.build({ entrypoints: [at("live.js")], minify: true, target: "browser", format: "iife" });
if (!built.success) throw new AggregateError(built.logs);
const js = (await built.outputs[0].text()).replace(/<\/script/gi, "<\\/script").replace(/<!--/g, "\\x3C!--");
const packages = ["@codemirror", "@lezer", "@marijn", "style-mod", "w3c-keyname", "crelt"].flatMap(p =>
  p[0] === "@" ? readdirSync(at(`node_modules/${p}`)).map(n => `${p}/${n}`) : [p]);
const license = readFileSync(at("node_modules/@codemirror/view/LICENSE"), "utf8").trim();
const html = `<!DOCTYPE html>
<!-- Made by personal/vault-live/build.js; edit the sources there.

Contains ${packages.join(", ")}:

${license}
-->
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: https:">
<style>
${readFileSync(at("live.css"), "utf8")}</style></head><body><div id="note"></div><script>
${js}</script></body></html>
`;
await Bun.write(at("../mods/vault/live.html"), html);
console.log(`live.html ${Math.round(html.length / 1024)} KB`);
