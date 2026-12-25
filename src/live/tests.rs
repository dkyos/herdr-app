use super::*;
// Not GPUI's attribute of the same name, which writes this one.
use core::prelude::v1::test;
use gpui::{TestAppContext, VisualTestContext};

/// An editor in a window with a note open, and the keyboard in it.
fn open<'a>(text: &str, cx: &'a mut TestAppContext) -> (Entity<Live>, &'a mut VisualTestContext) {
    cx.update(|cx| {
        gpui_base::init(cx);
        crate::keys::install(vec![KeyBinding::new("cmd-b", gpui_base::input::SelectAll, None)], cx);
    });
    let (view, cx) = cx.add_window_view(|window, cx| Live::new(1, 1., window, cx));
    let message = json!({ "t": "open", "id": "n1", "title": "제목", "text": text });
    view.update_in(cx, |v, window, cx| {
        v.receive(&message, window, cx);
        v.focus.focus(window, cx);
    });
    cx.run_until_parked();
    (view, cx)
}

fn text(view: &Entity<Live>, cx: &VisualTestContext) -> String {
    view.read_with(cx, |v, _| v.buffer.as_ref().unwrap().text().to_owned())
}

fn put(view: &Entity<Live>, at: usize, cx: &mut VisualTestContext) {
    view.update_in(cx, |v, _, cx| v.go(at, false, cx));
    cx.run_until_parked();
}

fn head(view: &Entity<Live>, cx: &VisualTestContext) -> usize {
    view.read_with(cx, |v, _| v.buffer.as_ref().unwrap().sel.head)
}

#[gpui::test]
fn keys_and_typing(cx: &mut TestAppContext) {
    let (view, cx) = open("가나\n", cx);
    put(&view, 6, cx);
    cx.simulate_keystrokes("enter");
    cx.simulate_input("- a");
    cx.simulate_keystrokes("enter");
    cx.simulate_input("b");
    cx.simulate_keystrokes("tab");
    assert_eq!(text(&view, cx), "가나\n- a\n\t- b\n");
    cx.simulate_keystrokes("shift-tab enter enter");
    assert_eq!(text(&view, cx), "가나\n- a\n- b\n\n");
    cx.simulate_keystrokes("cmd-z cmd-z cmd-z cmd-z cmd-z cmd-z cmd-z cmd-z cmd-z cmd-z cmd-z");
    assert_eq!(text(&view, cx), "가나\n");
    // The app's own ⌘B doesn't come first.
    cx.simulate_keystrokes("home shift-end cmd-b");
    assert_eq!(text(&view, cx), "**가나**\n");
    cx.simulate_keystrokes("cmd-z");
    cx.simulate_keystrokes("cmd-a cmd-c");
    assert_eq!(cx.read_from_clipboard().and_then(|c| c.text()).as_deref(), Some("가나\n"));
    cx.simulate_keystrokes("cmd-x");
    assert_eq!(text(&view, cx), "");
    cx.simulate_keystrokes("cmd-v cmd-v");
    assert_eq!(text(&view, cx), "가나\n가나\n");
}

#[gpui::test]
fn up_and_down_go_through_everything(cx: &mut TestAppContext) {
    let note = "---\ntags: a\n---\n# 제목\n글\n\n| a | b |\n|---|---|\n| c | d |\n\n```\ncode\n```\n![[그림.png]]\n끝";
    let (view, cx) = open(note, cx);
    // It opens under the properties.
    assert_eq!(head(&view, cx), note.find("# 제목").unwrap());
    let mut lines = Vec::new();
    for _ in 0..12 {
        lines.push(note[..head(&view, cx)].matches('\n').count());
        cx.simulate_keystrokes("down");
    }
    // Every line once but the table's rule.
    assert_eq!(lines, [3, 4, 5, 6, 8, 9, 10, 11, 12, 13, 14, 14]);
    lines.clear();
    for _ in 0..14 {
        lines.push(note[..head(&view, cx)].matches('\n').count());
        cx.simulate_keystrokes("up");
    }
    assert_eq!(lines, [14, 13, 12, 11, 10, 9, 8, 6, 5, 4, 3, 2, 1, 0]);
    assert_eq!(text(&view, cx), note);
}

#[gpui::test]
fn korean_in_a_cell(cx: &mut TestAppContext) {
    let note = "| a | b |\n|---|---|\n| c |  |\n";
    let (view, cx) = open(note, cx);
    put(&view, note.rfind("|  |").unwrap() + 2, cx);
    view.update_in(cx, |v, window, cx| {
        v.replace_and_mark_text_in_range(None, "ㅎ", Some(1..1), window, cx);
        v.replace_and_mark_text_in_range(None, "하", Some(1..1), window, cx);
        assert_eq!(v.marked_text_range(window, cx).map(|r| r.len()), Some(1));
        v.replace_text_in_range(None, "하", window, cx);
    });
    cx.simulate_keystrokes("enter");
    cx.simulate_input("x|y");
    assert_eq!(text(&view, cx), "| a | b |\n|---|---|\n| c | 하 |\n|  | x\\|y |\n");
    // An arrow that comes as a character moves, and isn't written.
    view.update_in(cx, |v, window, cx| v.replace_text_in_range(None, "\u{1e}", window, cx));
    let at = head(&view, cx);
    let now = text(&view, cx);
    assert!(at >= now.find('하').unwrap() && at <= now.find('하').unwrap() + 3, "{at}");
}

#[gpui::test]
fn the_mouse_finds_boxes_cells_and_text(cx: &mut TestAppContext) {
    let note = "- [ ] 할 일\n\n| a | b |\n|---|---|\n| c |\n";
    let (view, cx) = open(note, cx);
    view.update_in(cx, |_, window, cx| window.blur(cx));
    cx.run_until_parked();
    let at = |want: &Hit, cx: &VisualTestContext| view.read_with(cx, |v, _| {
        let f = &v.frame;
        f.items.iter().find_map(|(y, i)| i.hits.iter().find(|(_, h)| h == want).map(|(b, _)| b.center() + f.bounds.origin + point(f.left, *y))).unwrap()
    });
    let p = at(&Hit::Task(3), cx);
    cx.simulate_click(p, Modifiers::default());
    assert!(text(&view, cx).starts_with("- [x] 할 일"));
    // The cell the row lacks is made when it is gone to.
    let p = at(&Hit::Cell { line: 4, col: 1 }, cx);
    cx.simulate_click(p, Modifiers::default());
    cx.simulate_input("d");
    assert!(text(&view, cx).ends_with("| c | d |\n"), "{:?}", text(&view, cx));
    let p = at(&Hit::AddRow(2), cx);
    cx.simulate_click(p, Modifiers::default());
    cx.simulate_input("e");
    assert!(text(&view, cx).ends_with("| c | d |\n| e |  |\n"), "{:?}", text(&view, cx));
}

#[gpui::test]
fn the_disk_and_typing_meet(cx: &mut TestAppContext) {
    let (view, cx) = open("가\r\n나", cx);
    let send = |m: Value, cx: &mut VisualTestContext| { view.update_in(cx, |v, window, cx| v.receive(&m, window, cx)); cx.run_until_parked(); };
    put(&view, 3, cx);
    cx.simulate_input("a");
    // Typed and not handed over yet: the disk's text isn't put over it.
    view.update_in(cx, |v, window, cx| v.receive(&json!({ "t": "text", "id": "n1", "rev": 0, "text": "다" }), window, cx));
    assert_eq!(text(&view, cx), "가a\r\n나");
    let rev = view.read_with(cx, |v, _| { assert_eq!(v.posted, "가a\r\n나"); v.rev });
    send(json!({ "t": "text", "id": "n1", "rev": rev, "text": "앞\r\n가a\r\n나" }), cx);
    assert_eq!(text(&view, cx), "앞\r\n가a\r\n나");
    assert_eq!(head(&view, cx), "앞\r\n가a".len());
    // For another note: not this one's.
    send(json!({ "t": "text", "id": "n0", "rev": rev, "text": "x", "force": true }), cx);
    assert_eq!(text(&view, cx), "앞\r\n가a\r\n나");
}

#[gpui::test]
fn the_cursor_stays_in_view(cx: &mut TestAppContext) {
    let note = (0..3000).map(|n| format!("줄 {n}")).collect::<Vec<_>>().join("\n");
    let (view, cx) = open(&note, cx);
    let shows = |cx: &VisualTestContext| view.read_with(cx, |v, _| v.caret().is_some_and(|c| c.top() >= v.frame.bounds.top() && c.bottom() <= v.frame.bounds.bottom()));
    for keys in ["cmd-down", "up", "pageup", "cmd-up", "pagedown pagedown", "cmd-down", "enter"] {
        cx.simulate_keystrokes(keys);
        assert!(shows(cx), "{keys}");
    }
    view.update_in(cx, |v, window, cx| v.receive(&json!({ "t": "jump", "id": "n1", "at": 9000 }), window, cx));
    cx.run_until_parked();
    assert!(shows(cx));
    assert!(view.read_with(cx, |v, _| v.frame.items.len()) < 100, "only what shows is laid out");
}

#[gpui::test]
fn links_are_suggested_and_put_in(cx: &mut TestAppContext) {
    let (view, cx) = open("", cx);
    cx.simulate_input("[[회");
    let n = view.read_with(cx, |v, _| v.requests);
    view.update_in(cx, |v, window, cx| v.receive(&json!({ "t": "complete", "n": n, "items": [
        { "name": "회의", "folder": "", "link": "회의" }, { "name": "회의", "folder": "업무", "link": "업무/회의" }] }), window, cx));
    cx.run_until_parked();
    cx.simulate_keystrokes("down enter");
    assert_eq!(text(&view, cx), "[[업무/회의]]");
    assert!(view.read_with(cx, |v, _| v.popup.is_none()));
}

/// `HERDR_VAULT=<folder> cargo test -- --ignored every_note`: draws each note with the cursor in
/// several places, and undoes an edit in each. It only reads them.
#[gpui::test]
#[ignore = "needs a vault"]
fn every_note_is_drawn_and_comes_back(cx: &mut TestAppContext) {
    let Some(root) = std::env::var_os("HERDR_VAULT") else { return };
    let (view, cx) = open("", cx);
    let mut dirs = vec![std::path::PathBuf::from(root)];
    let (mut notes, mut slowest) = (0, Duration::ZERO);
    while let Some(dir) = dirs.pop() {
        for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            let path = e.path();
            if e.file_name().to_string_lossy().starts_with('.') || e.file_name() == "node_modules" { continue }
            if path.is_dir() { dirs.push(path); continue }
            if path.extension().is_none_or(|x| x != "md") { continue }
            let Ok(note) = std::fs::read_to_string(&path) else { continue };
            view.update_in(cx, |v, window, cx| v.receive(&json!({ "t": "open", "id": "n", "title": "t", "text": note }), window, cx));
            assert_eq!(text(&view, cx), note);
            for part in 0..4 {
                let units = note.encode_utf16().count() * part / 3;
                let started = std::time::Instant::now();
                view.update_in(cx, |v, window, cx| v.receive(&json!({ "t": "jump", "id": "n", "at": units }), window, cx));
                cx.run_until_parked();
                slowest = slowest.max(started.elapsed());
                cx.simulate_keystrokes("down up enter");
                view.update_in(cx, |v, _, cx| v.act(cx, |b| { b.insert("한|글"); while b.undo() {} }));
                assert!(text(&view, cx) == note, "changed: {}", path.display());
            }
            notes += 1;
        }
    }
    println!("{notes} notes, the slowest step {slowest:?}");
    assert!(notes > 0);
}

#[gpui::test]
fn the_title_is_typed_in_its_place(cx: &mut TestAppContext) {
    let (view, cx) = open("---\na: 1\n---\n글\n둘\n", cx);
    let state = |cx: &VisualTestContext| view.read_with(cx, |v, _| (v.title.clone(), v.naming.as_ref().map(|n| n.text.clone())));
    let on_title = |cx: &VisualTestContext| view.read_with(cx, |v, _| v.title_place().unwrap().1.origin + point(px(200.), px(10.)));
    // A click in it, past its end.
    cx.simulate_click(on_title(cx), Modifiers::default());
    assert_eq!(state(cx), ("제목".into(), Some("제목".into())));
    cx.simulate_input(" 새");
    cx.simulate_keystrokes("enter");
    assert_eq!(state(cx), ("제목 새".into(), None));
    // The note is as it was, and has the keyboard under its properties.
    assert_eq!(text(&view, cx), "---\na: 1\n---\n글\n둘\n");
    cx.simulate_input("x");
    assert_eq!(text(&view, cx), "---\na: 1\n---\nx글\n둘\n");
    // Escape leaves the name alone; so does the mod, when it can't be had.
    cx.simulate_click(on_title(cx), Modifiers::default());
    cx.simulate_input("!!");
    cx.simulate_keystrokes("escape");
    assert_eq!(state(cx), ("제목 새".into(), None));
    view.update_in(cx, |v, window, cx| v.receive(&json!({ "t": "title", "id": "n1", "title": "제목" }), window, cx));
    assert_eq!(state(cx).0, "제목");
    // Up from the first row goes there and down comes back. Lines pasted are one name; an emptied
    // one keeps its place.
    cx.simulate_keystrokes("cmd-up up");
    assert_eq!(state(cx).1.as_deref(), Some("제목"));
    cx.write_to_clipboard(ClipboardItem::new_string("a\nb\n".into()));
    cx.simulate_keystrokes("cmd-a cmd-v");
    assert_eq!(state(cx).1.as_deref(), Some("a b"));
    cx.simulate_keystrokes("cmd-a backspace");
    assert_eq!(state(cx).1.as_deref(), Some(""));
    assert!(view.read_with(cx, |v, _| v.title_place()).is_some());
    cx.simulate_input("끝");
    cx.simulate_keystrokes("down");
    assert_eq!(state(cx), ("끝".into(), None));
    // Leaving it for the note's text keeps what was typed, and the click is where it was made.
    cx.simulate_click(on_title(cx), Modifiers::default());
    cx.simulate_input("1");
    let line = view.read_with(cx, |v, _| v.box_of(text(&view, cx).find("둘").unwrap(), false).unwrap().center());
    cx.simulate_click(line, Modifiers::default());
    assert_eq!(state(cx), ("끝1".into(), None));
    let line = text(&view, cx).find("둘").unwrap();
    assert!((line..=line + 3).contains(&head(&view, cx)));
    // So does leaving the editor altogether.
    cx.update(|window, _| window.activate_window());
    cx.simulate_click(on_title(cx), Modifiers::default());
    cx.simulate_input("2");
    assert!(state(cx).1.is_some());
    let name = state(cx).1.unwrap();
    cx.update(|window, cx| window.blur(cx));
    cx.run_until_parked();
    assert_eq!(state(cx), (name, None));
}
