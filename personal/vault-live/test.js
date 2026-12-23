// bun test.js [filter]            the editor in a headless Chrome, with a stand-in for the mod
// bun test.js --vault DIR i/n     opens part of a vault's notes (read only): each must come back exactly
import { chromium } from "playwright-core";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";

const browser = await chromium.launch({ channel: "chrome", headless: true });
async function start(viewport = { width: 900, height: 900 }) {
  const page = await browser.newPage({ viewport });
  await page.route(/^(https?|wss?):/, r => r.abort());
  page.errors = [];
  page.on("pageerror", e => page.errors.push(String(e.stack ?? e)));
  page.on("console", m => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) page.errors.push(m.text()); });
  await page.addInitScript(() => { window.got = []; window.webkit = { messageHandlers: { herdr: { postMessage: s => window.got.push(JSON.parse(s)) } } }; });
  await page.goto(new URL("../mods/vault/live.html", import.meta.url).href);
  await page.evaluate(() => herdrReceive({ t: "setup", dark: true, vars: { background: "#16171a", foreground: "#e8e8ea", muted: "#a5a7ad", dim: "#74767d", border: "#303238", surface: "#202226", raised: "#292b30", popover: "#202226", selected: "#33363c", selection: "#3a5070", accent: "#7aa2f7", ansi1: "#f7768e", ansi2: "#9ece6a", ansi3: "#e0af68", ansi4: "#7aa2f7", ansi5: "#bb9af7" } }));
  page.open = (text, more = {}) => page.evaluate(m => { window.got = []; herdrReceive(m); }, { t: "open", id: "n1", title: "노트", text, ...more });
  page.tell = m => page.evaluate(m => herdrReceive(m), m);
  page.got = t => page.evaluate(t => window.got.filter(m => m.t === t), t);
  page.text = async () => { await page.tell({ t: "flush", n: 1 }); return (await page.got("change")).at(-1)?.text; };
  page.shown = () => page.evaluate(() => [...document.querySelectorAll(".cm-line")].map(l => l.textContent).join("\n"));
  return page;
}

const tests = {
  async "marks hide until the cursor is there"(p) {
    await p.open("# 제목\n\n**굵게** 그리고 `code` ==강조== [[다른 노트|별칭]] [링크](https://x.y)\n");
    assert.equal(await p.shown(), "제목\n\n굵게 그리고 code 강조 별칭 링크\n");
    await p.click(".strong"); await p.waitForTimeout(50);
    assert.match(await p.shown(), /\*\*굵게\*\* 그리고 code/);
    await p.keyboard.press("ArrowUp"); await p.keyboard.press("ArrowUp");
    assert.match(await p.shown(), /^# 제목/);
    assert.equal((await p.got("change")).length, 0);
  },
  async "typing changes that line only"(p) {
    const text = "---\ntags: [a]\n---\n* 하나\n+ 둘\n\n| a|b |\n|--|:-:|\n|1 | 2|\n\nSetext\n===\n끝  \n";
    await p.open(text);
    await p.locator(".cm-line", { hasText: "둘" }).click();
    await p.keyboard.press("End"); await p.keyboard.type("!");
    assert.equal(await p.text(), text.replace("둘", "둘!"));
  },
  async "Korean input by composition"(p) {
    const cdp = await p.context().newCDPSession(p);
    await p.open("**굵게** 글\n- 항목\n", { focus: true });
    const word = async parts => { for (const s of parts) await cdp.send("Input.imeSetComposition", { text: s, selectionStart: s.length, selectionEnd: s.length }); await cdp.send("Input.insertText", { text: parts.at(-1) }); };
    await p.locator(".cm-line", { hasText: "글" }).click(); await p.keyboard.press("End");
    await word(["ㅎ", "하", "한"]); await word(["ㄱ", "그", "글"]);
    await p.locator(".cm-line", { hasText: "항목" }).click(); await p.keyboard.press("End"); await p.keyboard.press("Enter");
    await word(["ㄴ", "나"]);
    await p.keyboard.type(" **"); await word(["ㄷ", "다"]); await p.keyboard.type("**");
    assert.equal(await p.text(), "**굵게** 글한글\n- 항목\n- 나 **다**\n");
  },
  async "a list starts at the space, also right under text"(p) {
    for (const [before, typed, shown, li] of [
      ["", "- ", "• ", 1], ["글\n\n", "- ", "글\n\n• ", 1], ["글\n", "- ", "글\n• ", 1], ["글\n", "* ", "글\n• ", 1], ["글\n", "+ ", "글\n• ", 1],
      ["글\n", "1. ", "글\n1. ", 1], ["> 글\n", "> - ", null, 1], ["- 하나\n", "\t- ", "• 하나\n\t• ", 2],
      ["글\n", "-", "글\n-", 1], ["글\n", "---", null, 0], ["글\n", "-5", "글\n-5", 0], ["글\n", "2026.", "글\n2026.", 0],
    ]) {
      await p.open(before, { focus: true, at: before.length });
      await p.keyboard.type(typed); await p.waitForTimeout(30);
      const text = await p.text(), at = JSON.stringify(before + typed);
      assert.equal(text.startsWith(before) && text.endsWith(typed.trimStart()), true, at);
      if (shown !== null) assert.equal(await p.shown(), shown, at);
      assert.equal(await p.locator(".li").count(), li, at);
      assert.equal(await p.locator(".h").count(), typed === "---" ? 1 : 0, at);
    }
    await p.open("글\n", { focus: true, at: 2 });
    await p.keyboard.type("- 하나"); await p.keyboard.press("Enter"); await p.keyboard.type("둘"); await p.keyboard.press("Enter"); await p.keyboard.press("Enter"); await p.keyboard.type("끝");
    assert.equal(await p.text(), "글\n- 하나\n- 둘\n끝");
    await p.open("제목\n===\n\n제목 둘\n---\n");
    assert.equal(await p.locator(".h1").count() > 0 && await p.locator(".h2").count() > 0, true);
  },
  async "a key that arrives as text isn't text, and an arrow still moves"(p) {
    const cdp = await p.context().newCDPSession(p);
    const text = "하나\n\n글\n- 둘\n- 셋\n";
    await p.open(text, { focus: true, at: text.length - 1 });
    const head = () => p.evaluate(() => { const l = getSelection().focusNode.parentElement.closest(".cm-line"); return [...document.querySelectorAll(".cm-line")].indexOf(l); });
    assert.equal(await head(), 4);
    await cdp.send("Input.insertText", { text: "\x1e" }); await p.waitForTimeout(80);
    assert.equal(await head(), 3);
    await cdp.send("Input.imeSetComposition", { text: "하", selectionStart: 1, selectionEnd: 1 });
    await cdp.send("Input.insertText", { text: "한\x1e" }); await p.waitForTimeout(80);
    assert.equal(await head(), 2);
    await cdp.send("Input.insertText", { text: "\x7f" }); await p.waitForTimeout(80);
    await p.keyboard.press("End"); await p.keyboard.type("!");
    const got = await p.text();
    assert.equal(/[\x00-\x08\x0e-\x1f\x7f]/.test(got), false);
    assert.equal(got, "하나\n\n글!\n- 둘한\n- 셋\n");
    assert.equal((await p.shown()).includes("\x1e"), false);
    // Notes that hold one already keep it.
    await p.open("a\x1eb\n", { focus: true, at: 0 }); await p.keyboard.type("x");
    assert.equal(await p.text(), "xa\x1eb\n");
    await p.open("앞\n\n| 가 |\n|---|\n| 나 |\n");
    await p.locator("td").first().click(); await p.keyboard.press("End");
    await cdp.send("Input.insertText", { text: "\x1e" }); await p.keyboard.type("다");
    assert.equal(await p.text(), "앞\n\n| 가 |\n|---|\n| 나다 |\n");
  },
  async "a cell's keys, also with Korean input on"(p) {
    const text = "앞\n\n| 이름 | 값 |\n|---|---|\n| 하나 둘 | 1 |\n";
    await p.open(text);
    const td = p.locator("td").first();
    await td.click();
    await p.keyboard.press("Home"); await p.keyboard.type("a"); await p.keyboard.press("End"); await p.keyboard.type("z");
    assert.equal(await p.text(), text.replace("하나 둘", "a하나 둘z"));
    await td.evaluate(d => d.dispatchEvent(new KeyboardEvent("keydown", { key: "ㅋ", code: "KeyZ", metaKey: true, bubbles: true, cancelable: true })));
    assert.notEqual(await p.text(), text.replace("하나 둘", "a하나 둘z"));
    await p.evaluate(() => { window.got = []; });
    await td.click();
    await td.evaluate(d => d.dispatchEvent(new KeyboardEvent("keydown", { key: "ㄷ", code: "KeyE", metaKey: true, bubbles: true, cancelable: true })));
    assert.deepEqual((await p.got("key")).map(m => m.key), ["cmd-e"]);
  },
  async "a list goes on, and a checkbox ticks"(p) {
    await p.open("- [ ] 할 일\n- [x] 한 일\n");
    await p.locator(".check").first().click();
    assert.equal(await p.text(), "- [x] 할 일\n- [x] 한 일\n");
    await p.locator(".cm-line").nth(1).click(); await p.keyboard.press("End"); await p.keyboard.press("Enter"); await p.keyboard.type("새 일");
    assert.equal(await p.text(), "- [x] 할 일\n- [x] 한 일\n- [ ] 새 일\n");
  },
  async "a table's cell is edited in place"(p) {
    const text = "앞\n\n| 이름 | 값  |\n|---|:-:|\n| **가** |  1 |\n| 나 ||\n\n뒤\n";
    await p.open(text);
    assert.equal(await p.locator("td .strong").innerText(), "가");
    const td = p.locator("td");
    await td.nth(1).click(); await p.keyboard.type("2|3");
    let want = text.replace("|  1 |", "|  12\\|3 |");
    assert.equal(await p.text(), want);
    await p.keyboard.press("Enter"); await p.keyboard.type("x");
    want = want.replace("| 나 ||", "| 나 | x |");
    assert.equal(await p.text(), want);
    await p.keyboard.press("Tab"); await p.keyboard.type("다");
    assert.equal(await p.text(), want.replace("| 나 | x |", "| 나 | x |\n| 다 |  |"));
    await p.keyboard.press("Escape"); await p.keyboard.type("끝");
    assert.equal(await p.text(), want.replace("| 나 | x |", "| 나 | x |\n| 다 |  |").replace("\n\n뒤", "\n끝\n뒤"));
    await p.keyboard.press("Meta+z"); await p.keyboard.press("Meta+z"); await p.keyboard.press("Meta+z");
    assert.equal(await p.locator("table").count(), 1);
  },
  async "Korean in a cell"(p) {
    const cdp = await p.context().newCDPSession(p);
    await p.open("| a | b |\n|---|---|\n| 1 | 2 |\n");
    await p.locator("td").first().click();
    for (const s of ["ㅎ", "하", "한"]) await cdp.send("Input.imeSetComposition", { text: s, selectionStart: 1, selectionEnd: 1 });
    await cdp.send("Input.insertText", { text: "한" });
    assert.equal(await p.text(), "| a | b |\n|---|---|\n| 1한 | 2 |\n");
  },
  async "line breaks stay as they were"(p) {
    for (const text of ["a\r\nb\r\n", "a\nb\r\nc\n", "\ufeffa\n\n\n", "", "a\u2028b\n", "| a | b |\r\n|---|---|\r\n| 1 | 2 |\r\n"]) {
      await p.open(text, { focus: true });
      assert.equal((await p.got("refused")).length, 0, JSON.stringify(text));
      await p.tell({ t: "jump", id: "n1", at: 0 }); await p.keyboard.type("Z");
      assert.equal(await p.text(), "Z" + text);
    }
    await p.open("앞\r\n\r\n| a | b |\r\n|---|---|\r\n| 1 | 2 |\r\n");
    await p.locator("td").nth(1).click(); await p.keyboard.type("9");
    assert.equal(await p.text(), "앞\r\n\r\n| a | b |\r\n|---|---|\r\n| 1 | 29 |\r\n");
  },
  async "undo can't empty the note"(p) {
    await p.open("안녕\n", { focus: true });
    await p.keyboard.press("Meta+z");
    assert.equal(await p.text(), undefined);
  },
  async "a change on disk keeps the cursor; typing wins over a stale one"(p) {
    await p.open("하나\n둘\n셋\n");
    await p.locator(".cm-line", { hasText: "셋" }).click(); await p.keyboard.press("End");
    await p.tell({ t: "text", id: "n1", rev: 0, text: "하나 바뀜\n둘\n셋\n" });
    assert.equal((await p.got("change")).length, 0);
    await p.keyboard.type("!");
    await p.tell({ t: "text", id: "n1", rev: 0, text: "디스크\n" });
    assert.equal((await p.got("stale")).at(-1).text, "하나 바뀜\n둘\n셋!\n");
    await p.tell({ t: "text", id: "n1", force: true, text: "디스크\n" });
    assert.match(await p.shown(), /디스크/);
  },
  async "typing for another note is dropped, the last typing is handed over"(p) {
    await p.open("하나\n", { focus: true });
    await p.keyboard.type("가");
    await p.evaluate(() => herdrReceive({ t: "open", id: "n2", title: "둘", text: "둘\n" }));
    const c = (await p.got("change")).at(-1);
    assert.deepEqual([c.id, c.text], ["n1", "가하나\n"]);
    await p.tell({ t: "text", id: "n1", text: "x", force: true });
    assert.match(await p.shown(), /둘/);
  },
  async "links are followed, and edited when the cursor is in them"(p) {
    await p.open("가 [[폴더/노트#절|별칭]] 나 #태그 [밖](https://a.b/c)\n");
    await p.click(".link"); await p.click(".tag"); await p.locator(".link").nth(1).click();
    assert.deepEqual((await p.got("follow")).map(m => decodeURIComponent(m.url)), ["vault:폴더/노트#절|별칭", "vault-tag:태그", "https://a.b/c"]);
  },
  async "suggests notes after [["(p) {
    await p.open("", { focus: true });
    await p.keyboard.type("[[회");
    await p.waitForFunction(() => got.some(m => m.t === "complete" && m.q === "회"));
    const n = (await p.got("complete")).at(-1).n;
    await p.tell({ t: "complete", n, items: [{ link: "업무/회의", name: "회의", folder: "업무" }] });
    await p.waitForSelector(".cm-tooltip-autocomplete li");
    await p.waitForTimeout(120); await p.keyboard.press("Enter"); await p.keyboard.type(" 끝");
    assert.equal(await p.text(), "[[업무/회의]] 끝");
  },
  async "a change on disk never lands in the wrong cell"(p) {
    const text = "앞\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n뒤\n";
    for (const [disk, cell] of [["앞\n\n| a | b |\n|---|---|\n| new | row |\n| 1 | 2 |\n\n뒤\n", 0], [text.replace("| 1 ", "| 100 "), 0], [text.replace("뒤", "뒤 바뀜"), 0]]) {
      await p.open(text);
      await p.locator("td").nth(cell).click();
      await p.tell({ t: "text", id: "n1", rev: 0, text: disk });
      await p.locator(".cm-line", { hasText: "뒤" }).click();
      assert.equal(await p.text(), undefined, disk);
      assert.equal((await p.got("stale")).length, 0);
    }
    await p.open(text);
    await p.locator("td").first().click();
    await p.tell({ t: "text", id: "n1", rev: 0, text: text.replace("뒤", "뒤 바뀜") });
    await p.keyboard.type("9");
    assert.equal(await p.text(), text.replace("뒤", "뒤 바뀜").replace("| 1 ", "| 19 "));
    // One that is only looked at keeps what can't be typed.
    await p.open(text.replace("1", "1\x1e")); await p.locator("td").first().click(); await p.locator(".cm-line", { hasText: "뒤" }).click();
    assert.equal(await p.text(), undefined);
  },
  async "a cell's text can't break its row"(p) {
    for (const [row, cell, keys, want] of [
      ["|1|2|", 0, ["\\", "x"], "|1\\x |2|"],
      ["1 | 2", 0, ["Backspace", "x"], "| x | 2"],
      ["1 | 2", 1, ["Backspace", "x", "y", "z"], "1 | xyz |"],
      ["| 1 | ", 1, ["x", "y", "z"], "| 1 |  xyz |"],
    ]) {
      await p.open(`a | b\n--|--\n${row}\n`);
      await p.locator("td").nth(cell).click();
      for (const k of keys) await p.keyboard.press(k);
      const got = (await p.text()).split("\n");
      const cells = await p.evaluate(() => [...document.querySelectorAll("td")].map(d => d.textContent));
      assert.equal(got[2].replace(/ +/g, " "), want.replace(/ +/g, " "), row);
      assert.equal(cells.length, 2, row);
      assert.equal(got.length, 4);
    }
  },
  async "undo in a cell keeps the cursor there, and leaving a table finds a line"(p) {
    const text = "| a | b |\n|---|---|\n| 1 | 2 |";
    await p.open(text);
    await p.locator("td").first().click(); await p.keyboard.type("5"); await p.keyboard.press("Meta+z"); await p.keyboard.type("7");
    assert.equal(await p.text(), text.replace("1", "17"));
    await p.evaluate(() => document.activeElement.blur()); await p.waitForTimeout(30);
    await p.open(text);
    await p.locator("td").first().click(); await p.keyboard.press("ArrowDown"); await p.keyboard.type("Z");
    assert.equal(await p.text(), text + "\nZ");
    await p.evaluate(() => document.activeElement.blur()); await p.waitForTimeout(30);
    await p.open(text);
    await p.locator("th").first().click(); await p.keyboard.press("ArrowUp"); await p.keyboard.type("Z");
    assert.equal(await p.text(), "Z\n" + text);
  },
  async "Enter while Korean is composed in a cell goes down"(p) {
    const text = "| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n";
    const cdp = await p.context().newCDPSession(p);
    await p.open(text);
    await p.locator("td").first().click();
    await cdp.send("Input.imeSetComposition", { text: "한", selectionStart: 1, selectionEnd: 1 });
    await p.evaluate(() => { const d = document.activeElement; d.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true, cancelable: true })); d.dispatchEvent(new InputEvent("beforeinput", { inputType: "insertParagraph", bubbles: true, cancelable: true })); });
    await p.waitForTimeout(50);
    await p.keyboard.type("x");
    assert.equal(await p.text(), text.replace("1", "1한").replace("3", "3x"));
    // Leaving the note in the middle of a word keeps it.
    await p.open(text); await p.locator("td").first().click();
    await cdp.send("Input.imeSetComposition", { text: "글", selectionStart: 1, selectionEnd: 1 });
    await p.evaluate(() => herdrReceive({ t: "open", id: "n2", title: "둘", text: "둘\n" }));
    const c = (await p.got("change")).at(-1);
    assert.deepEqual([c.id, c.text], ["n1", text.replace("1", "1글")]);
  },
  async "pasted lines get the note's own line breaks"(p) {
    const paste = t => p.evaluate(t => { const d = new DataTransfer(); d.setData("text/plain", t); document.querySelector(".cm-content").dispatchEvent(new ClipboardEvent("paste", { clipboardData: d, bubbles: true, cancelable: true })); }, t);
    await p.open("a\r\nb\r\n", { focus: true, at: 1 }); await paste("x\ny\nz");
    assert.equal(await p.text(), "ax\r\ny\r\nz\r\nb\r\n");
    await p.open("a\nb\n", { focus: true, at: 1 }); await paste("x\r\ny");
    assert.equal(await p.text(), "ax\ny\nb\n");
  },
  async "typing starts under the properties"(p) {
    await p.open("---\ntags: [a]\n---\n글\n", { focus: true }); await p.keyboard.type("x");
    assert.equal(await p.text(), "---\ntags: [a]\n---\nx글\n");
    assert.equal(await p.locator(".props").count(), 1);
  },
  async "lists end and nest as in Obsidian"(p) {
    for (const [text, keys, want] of [
      ["", ["- 하나", "Enter", "Enter", "끝"], "- 하나\n끝"],
      ["", ["- [ ] 하나", "Enter", "Enter", "끝"], "- [ ] 하나\n끝"],
      ["1. 하나\n2. 둘", ["Tab"], "1. 하나\n\t2. 둘"],
      ["- 하나\n- 둘", ["Tab", "Shift+Tab"], undefined],
      ["글", ["Tab", "x"], "글\tx"],
    ]) {
      await p.open(text, { focus: true, at: text.length });
      for (const k of keys) if (/^(Enter|Tab|Shift\+Tab)$/.test(k)) await p.keyboard.press(k); else await p.keyboard.type(k);
      const got = await p.text();
      if (want === undefined) assert.equal(got ?? text, text); else assert.equal(got, want);
    }
  },
  async "bold and italic together"(p) {
    for (const [text, from, to, key, want] of [["**bold**", 2, 6, "i", "***bold***"], ["***bold***", 3, 7, "i", "**bold**"], ["***bold***", 3, 7, "b", "*bold*"], ["*bold*", 1, 5, "b", "***bold***"], ["*bold*", 1, 5, "i", "bold"], ["bold", 0, 4, "b", "**bold**"]]) {
      await p.open(text, { focus: true, at: from });
      for (let i = from; i < to; i++) await p.keyboard.press("Shift+ArrowRight");
      await p.keyboard.press(`Meta+${key}`);
      assert.equal(await p.text(), want, `${text} ${key}`);
    }
  },
  async "line breaks changed on disk are no conflict"(p) {
    await p.open("a\nb\n", { focus: true, at: 0 }); await p.keyboard.type("x"); await p.text();
    const rev = (await p.got("change")).at(-1).rev;
    await p.tell({ t: "text", id: "n1", rev, text: "xa\r\nb\r\n" });
    await p.tell({ t: "text", id: "n1", rev, text: "xa\r\nb\r\nc\r\n" });
    assert.equal((await p.got("stale")).length, 0);
    assert.match(await p.shown(), /c/);
  },
  async "nothing in a note runs or loads as HTML"(p) {
    await p.open("<img src=x onerror=\"window.bad=1\"> <script>window.bad=1</script>\n\n| <img src=x onerror=window.bad=1> | b |\n|---|---|\n| <b onclick=1>x</b> | 2 |\n");
    await p.waitForTimeout(100);
    assert.equal(await p.evaluate(() => window.bad), undefined);
    assert.equal(await p.locator("#note img").count(), 0);
  },
};

let failed = 0;
const [flag, dir, part] = process.argv.slice(2);
if (flag === "--vault") {
  const [i, n] = (part ?? "0/1").split("/").map(Number), files = [];
  const walk = d => { for (const f of readdirSync(d, { withFileTypes: true })) { if (f.name.startsWith(".") || f.name === "node_modules") continue; const at = join(d, f.name); if (f.isDirectory()) walk(at); else if (/\.md$/i.test(f.name) && statSync(at).size <= 1 << 20) files.push(at); } };
  walk(dir);
  const mine = files.sort().filter((_, k) => k % n === i), page = await start();
  let slow = [0, ""], refused = 0;
  for (const file of mine) {
    const text = readFileSync(file, "utf8"), t = Date.now();
    page.errors.length = 0;
    await page.open(text);
    await page.evaluate(() => new Promise(requestAnimationFrame));
    const ms = Date.now() - t;
    if (ms > slow[0]) slow = [ms, file];
    // Through the whole note, then a letter at its end: nothing else may differ.
    await page.evaluate(async () => { const s = document.querySelector(".cm-scroller"); for (let k = 1; k <= 4; k++) { s.scrollTop = s.scrollHeight * k / 4; await new Promise(requestAnimationFrame); } });
    const early = (await page.got("change")).length;
    if ((await page.got("refused")).length) { refused++; continue; }
    await page.tell({ t: "focus", id: "n1" });
    await page.evaluate(at => herdrReceive({ t: "jump", id: "n1", at }), text.length);
    await page.evaluate(() => new Promise(requestAnimationFrame));
    await page.keyboard.type("Z");
    const back = await page.text();
    if (early || back !== text + "Z" || page.errors.length) { failed++; console.log("FAIL", file, { early, same: back === text + "Z" }, page.errors[0]?.slice(0, 300)); }
  }
  console.log(`${part}: ${mine.length} notes, ${failed} failed, ${refused} refused, slowest ${slow[0]} ms (${slow[1].split("/").pop()})`);
} else {
  await Promise.all(Object.entries(tests).filter(([name]) => !flag || name.includes(flag)).map(async ([name, run]) => {
    const p = await start();
    try { await run(p); assert.deepEqual(p.errors, []); console.log("ok  ", name); }
    catch (e) { failed++; console.log("FAIL", name, "\n", String(e.message).slice(0, 900), p.errors[0]?.slice(0, 400) ?? ""); }
    await p.close();
  }));
}
await browser.close();
process.exit(failed ? 1 : 0);
