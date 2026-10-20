// Contract tests for the sibling Aerie controller used by the Workbench IME build.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { WORKBENCH_IME_INDEX_PATHS, WORKBENCH_PINYIN_DICTIONARY_PATHS } from "../src/channels/workbench/ime/indexes.ts";
import { parseImeIndex, PinyinDictionary, PinyinLearningStore, PinyinScheme, SmartPinyinScheme, WubiScheme } from "../../aerie/packages/ime-core/src/index.ts";
import { WebImeController, type WebImeKey } from "../../aerie/aerie-desktop/webview/lib/ime/controller.ts";

const INDEX = "aaaa\t工 戈\naaab\t式 弋\n";

function controller(options: ConstructorParameters<typeof WebImeController>[0] = {}) {
	const controller = new WebImeController(options);
	controller.setScheme(new WubiScheme(parseImeIndex(INDEX, { maxCodeLength: 4, lastCodeCharCode: 121 })));
	return controller;
}

const key = (partial: Partial<WebImeKey> & { key: string }): WebImeKey => ({
	ctrlKey: false, shiftKey: false, metaKey: false, altKey: false, isComposing: false, keyCode: 0, ...partial,
});
const cycleKey = () => key({ key: " ", ctrlKey: true, shiftKey: true });
const context = { text: "", caret: 0 };

function activate(options: ConstructorParameters<typeof WebImeController>[0] = {}) {
	const instance = controller(options);
	expect(instance.feedKey(cycleKey(), context)).toEqual({ handled: true });
	return instance;
}

describe("web wubi controller", () => {
	test("is dormant after load and passes every key through", () => {
		const instance = controller();
		expect(instance.feedKey(key({ key: "a" }), context)).toEqual({ handled: false });
		expect(instance.snapshot().composing).toBe(false);
	});

	test("Ctrl+Shift+Space activates and composes wubi codes", () => {
		const instance = activate();
		for (const letter of ["a", "a", "a", "a"]) {
			expect(instance.feedKey(key({ key: letter }), context).handled).toBe(true);
		}
		const snapshot = instance.snapshot();
		expect(snapshot).toMatchObject({ active: true, composing: true, preedit: "aaaa", candidates: ["工", "戈"], activeIndex: 0 });
	});

	test("Enter commits the active candidate and suppresses the control's Enter", () => {
		const instance = activate();
		for (const letter of "aaaa") instance.feedKey(key({ key: letter }), context);
		expect(instance.feedKey(key({ key: "Enter" }), context)).toEqual({ handled: true, commit: "工" });
		expect(instance.snapshot().composing).toBe(false);
	});

	test("Space commits and digits select directly", () => {
		const spaced = activate();
		for (const letter of "aaaa") spaced.feedKey(key({ key: letter }), context);
		expect(spaced.feedKey(key({ key: " " }), context)).toEqual({ handled: true, commit: "工" });
		const digit = activate();
		for (const letter of "aaaa") digit.feedKey(key({ key: letter }), context);
		expect(digit.feedKey(key({ key: "2" }), context)).toEqual({ handled: true, commit: "戈" });
	});

	test("Backspace edits the code and passes through when empty", () => {
		const instance = activate();
		for (const letter of "aaa") instance.feedKey(key({ key: letter }), context);
		expect(instance.feedKey(key({ key: "Backspace" }), context)).toEqual({ handled: true });
		expect(instance.snapshot().preedit).toBe("aa");
		const dormant = controller();
		expect(dormant.feedKey(key({ key: "Backspace" }), context)).toEqual({ handled: false });
	});

	test("Escape cancels, arrows move and page", () => {
		const instance = activate();
		for (const letter of "aaaa") instance.feedKey(key({ key: letter }), context);
		expect(instance.feedKey(key({ key: "ArrowRight" }), context)).toEqual({ handled: true });
		expect(instance.snapshot().activeIndex).toBe(1);
		expect(instance.feedKey(key({ key: "ArrowLeft" }), context)).toEqual({ handled: true });
		expect(instance.feedKey(key({ key: "ArrowDown" }), context).handled).toBe(true);
		expect(instance.feedKey(key({ key: "Escape" }), context)).toEqual({ handled: true });
		expect(instance.snapshot().composing).toBe(false);
	});

	test("ArrowUp and ArrowDown page candidates, including Chrome IME key codes", () => {
		const instance = new WebImeController();
		instance.setScheme(new WubiScheme(parseImeIndex(INDEX, { maxCodeLength: 4, lastCodeCharCode: 121 }), { maxCandidates: 1 }));
		expect(instance.feedKey(key({ key: " ", ctrlKey: true, shiftKey: true }), context)).toEqual({ handled: true });
		for (const letter of "aaaa") instance.feedKey(key({ key: letter }), context);
		expect(instance.snapshot()).toMatchObject({ candidates: ["工"], pageIndex: 0, hasNextPage: true });
		expect(instance.feedKey(key({ key: "ArrowDown", keyCode: 229, isComposing: true }), context)).toEqual({ handled: true });
		expect(instance.snapshot()).toMatchObject({ candidates: ["戈"], pageIndex: 1, hasPreviousPage: true });
		expect(instance.feedKey(key({ key: "ArrowUp" }), context)).toEqual({ handled: true });
		expect(instance.snapshot()).toMatchObject({ candidates: ["工"], pageIndex: 0 });
	});

	test("slash-skill tokens bypass composition start", () => {
		const instance = activate({ shouldStartComposition: (text, caret) => !text.slice(0, caret).startsWith("/") });
		const slash = { text: "/", caret: 1 };
		expect(instance.feedKey(key({ key: "a" }), slash)).toEqual({ handled: false });
		expect(instance.snapshot().composing).toBe(false);
		expect(instance.feedKey(key({ key: "a" }), context).handled).toBe(true);
	});

	test("native composition and modifier chords pass through", () => {
		const instance = activate();
		expect(instance.feedKey(key({ key: "a", isComposing: true }), context)).toEqual({ handled: false });
		expect(instance.feedKey(key({ key: "a", keyCode: 229 }), context)).toEqual({ handled: false });
		instance.feedKey(key({ key: "a" }), context);
		expect(instance.feedKey(key({ key: "c", ctrlKey: true }), context)).toEqual({ handled: false });
		expect(instance.snapshot().preedit).toBe("a");
	});

	test("external printable input and rejected codes abandon the preedit", () => {
		const instance = activate();
		for (const letter of "aa") instance.feedKey(key({ key: letter }), context);
		expect(instance.feedKey(key({ key: "中" }), context)).toEqual({ handled: false });
		expect(instance.snapshot().composing).toBe(false);
		for (const letter of "aa") instance.feedKey(key({ key: letter }), context);
		expect(instance.feedKey(key({ key: "z" }), context)).toEqual({ handled: false });
		expect(instance.snapshot().composing).toBe(false);
	});

	test("disallowed composition targets abandon the preedit and pass keys through", () => {
		const instance = activate();
		for (const letter of "aa") instance.feedKey(key({ key: letter }), context);
		expect(instance.feedKey(key({ key: "a" }), { text: "", caret: 0, compositionAllowed: false })).toEqual({ handled: false });
		expect(instance.snapshot().composing).toBe(false);
		expect(instance.feedKey(key({ key: "a" }), { text: "", caret: 0, compositionAllowed: false })).toEqual({ handled: false });
	});

	test("Ctrl+Shift+Space cycles pinyin, wubi, then off when both schemes are armed", () => {
		const instance = new WebImeController();
		instance.arm(["pinyin", "wubi86"], true);
		expect(instance.snapshot()).toMatchObject({ active: true, scheme: "pinyin" });
		expect(instance.feedKey(cycleKey(), context)).toEqual({ handled: true });
		expect(instance.snapshot()).toMatchObject({ active: true, scheme: "wubi86" });
		expect(instance.feedKey(cycleKey(), context)).toEqual({ handled: true });
		expect(instance.snapshot()).toMatchObject({ active: false, scheme: null });
		expect(instance.feedKey(cycleKey(), context)).toEqual({ handled: true });
		expect(instance.snapshot()).toMatchObject({ active: true, scheme: "pinyin" });
	});

	test("arm restores a remembered mode over the host default", () => {
		const english = new WebImeController();
		english.arm(["pinyin", "wubi86"], true, { scheme: "pinyin", latin: true });
		expect(english.snapshot()).toMatchObject({ active: true, scheme: "pinyin", latin: true });
		expect(english.mode).toEqual({ scheme: "pinyin", latin: true });
		const off = new WebImeController();
		off.arm(["pinyin", "wubi86"], true, { scheme: null, latin: false });
		expect(off.snapshot()).toMatchObject({ active: false, scheme: null });
		const wubi = new WebImeController();
		wubi.arm(["pinyin", "wubi86"], true, { scheme: "wubi86", latin: false });
		expect(wubi.snapshot()).toMatchObject({ active: true, scheme: "wubi86", latin: false });
		// A scheme the host no longer enables falls back to the host default.
		const stale = new WebImeController();
		stale.arm(["pinyin"], true, { scheme: "wubi86", latin: false });
		expect(stale.snapshot()).toMatchObject({ active: true, scheme: "pinyin" });
	});

	test("Ctrl+Shift+Space still cycles when Linux inserts a non-breaking space", () => {
		const instance = new WebImeController();
		instance.arm(["pinyin", "wubi86"], true);
		expect(instance.feedKey(key({ key: "\u00a0", keyCode: 160, ctrlKey: true, shiftKey: true }), context)).toEqual({ handled: true });
		expect(instance.snapshot()).toMatchObject({ active: true, scheme: "wubi86" });
	});

	test("Ctrl+Shift+Space still cycles when Chrome reports the chord as an IME key", () => {
		const instance = new WebImeController();
		instance.arm(["pinyin", "wubi86"], true);
		const chord = key({ key: "Process", code: "Space", ctrlKey: true, shiftKey: true, keyCode: 229, isComposing: true });
		expect(instance.feedKey(chord, context)).toEqual({ handled: true });
		expect(instance.snapshot()).toMatchObject({ active: true, scheme: "wubi86" });
		expect(instance.feedKey(chord, context)).toEqual({ handled: true });
		expect(instance.snapshot()).toMatchObject({ active: false, scheme: null, latin: false });
		expect(instance.feedKey(chord, context)).toEqual({ handled: true });
		expect(instance.snapshot()).toMatchObject({ active: true, scheme: "pinyin" });
	});

	test("Ctrl+Space turns the IME on and off and resumes the selected scheme", () => {
		const instance = new WebImeController();
		instance.arm(["pinyin", "wubi86"], false);
		const power = key({ key: " ", ctrlKey: true });
		expect(instance.feedKey(power, context)).toEqual({ handled: true });
		expect(instance.snapshot()).toMatchObject({ active: true, scheme: "pinyin" });
		expect(instance.feedKey(cycleKey(), context)).toEqual({ handled: true });
		expect(instance.snapshot()).toMatchObject({ active: true, scheme: "wubi86" });
		instance.setScheme(new WubiScheme(parseImeIndex(INDEX, { maxCodeLength: 4, lastCodeCharCode: 121 })));
		for (const letter of "aaaa") instance.feedKey(key({ key: letter }), context);
		expect(instance.snapshot().composing).toBe(true);
		expect(instance.feedKey(power, context)).toEqual({ handled: true });
		expect(instance.snapshot()).toMatchObject({ active: false, scheme: null, composing: false });
		expect(instance.feedKey(power, context)).toEqual({ handled: true });
		expect(instance.snapshot()).toMatchObject({ active: true, scheme: "wubi86", latin: false });
		// Chrome can report this shortcut as a native IME event.
		expect(instance.feedKey(key({ key: "Process", code: "Space", ctrlKey: true, keyCode: 229, isComposing: true }), context)).toEqual({ handled: true });
		expect(instance.snapshot().active).toBe(false);
	});

	test("Ctrl+Space passes through when the host disables every IME scheme", () => {
		const instance = new WebImeController();
		instance.arm([], false);
		expect(instance.feedKey(key({ key: " ", ctrlKey: true }), context)).toEqual({ handled: false });
		expect(instance.snapshot()).toMatchObject({ active: false, scheme: null });
	});

	test("a bare Shift toggles Chinese and English without leaving the scheme", () => {
		const instance = activate();
		expect(instance.toggleLatin()).toBe(true);
		expect(instance.snapshot()).toMatchObject({ active: true, latin: true });
		expect(instance.feedKey(key({ key: "a" }), context)).toEqual({ handled: false });
		expect(instance.toggleLatin()).toBe(true);
		expect(instance.snapshot().latin).toBe(false);
		expect(instance.feedKey(key({ key: "a" }), context).handled).toBe(true);
	});

	test("Ctrl+Shift+Space again returns the adapter to dormancy", () => {
		const instance = activate();
		instance.feedKey(key({ key: "a" }), context);
		expect(instance.feedKey(cycleKey(), context)).toEqual({ handled: true });
		expect(instance.snapshot()).toMatchObject({ active: false, composing: false });
		expect(instance.feedKey(key({ key: "a" }), context)).toEqual({ handled: false });
	});
});

test("typing pinyin on the real dictionary yields candidates and space commits", () => {
  const controller = new WebImeController();
  controller.setScheme(new PinyinScheme(parseImeIndex(
    readFileSync(WORKBENCH_IME_INDEX_PATHS.pinyin, "utf8"),
    { maxCodeLength: 24, lastCodeCharCode: 122 },
  )));
  controller.toggle();
  const key = (value: string) => ({
    key: value, ctrlKey: false, shiftKey: false, metaKey: false, altKey: false, isComposing: false, keyCode: 0,
  });
  for (const letter of "nihao") expect(controller.feedKey(key(letter), { text: "", caret: 0 }).handled).toBe(true);
  const snapshot = controller.snapshot();
  expect(snapshot.composing).toBe(true);
  expect(snapshot.candidates).toContain("你好");
  const chosen = snapshot.candidates[snapshot.activeIndex]!;
  expect(controller.feedKey(key(" "), { text: "", caret: 0 })).toEqual({ handled: true, commit: chosen });
  expect(controller.snapshot().composing).toBe(false);
});


test("smart pinyin on the real rime-pinyin-simp dictionary: nh finds 你好, xi'an puts 西安 first", async () => {
  const dictionary = PinyinDictionary.decode(
    await Bun.file(WORKBENCH_PINYIN_DICTIONARY_PATHS["rime-pinyin-simp"]).arrayBuffer(),
  );
  const controller = new WebImeController();
  controller.setScheme(new SmartPinyinScheme(dictionary));
  controller.toggle();
  const key = (value: string) => ({
    key: value, ctrlKey: false, shiftKey: false, metaKey: false, altKey: false, isComposing: false, keyCode: 0,
  });
  const type = (text: string) => {
    for (const letter of text) expect(controller.feedKey(key(letter), { text: "", caret: 0 }).handled).toBe(true);
    return controller.snapshot();
  };
  expect(type("nh").candidates.slice(0, 3)).toContain("你好");
  controller.feedKey(key("Escape"), { text: "", caret: 0 });
  const xian = type("xi'an");
  expect(xian.candidates[0]).toBe("西安");
  expect(xian.segmentedPreedit || xian.preedit).toContain("xi");
});

async function realSimpController(learning?: PinyinLearningStore) {
  const dictionary = PinyinDictionary.decode(
    await Bun.file(WORKBENCH_PINYIN_DICTIONARY_PATHS["rime-pinyin-simp"]).arrayBuffer(),
  );
  const controller = new WebImeController();
  controller.setScheme(new SmartPinyinScheme(dictionary, learning ? { learning } : undefined));
  controller.toggle();
  const ctx = { text: "", caret: 0 };
  const key = (value: string) => ({
    key: value, ctrlKey: false, shiftKey: false, metaKey: false, altKey: false, isComposing: false, keyCode: 0,
  });
  const type = (text: string) => {
    for (const letter of text) expect(controller.feedKey(key(letter), ctx).handled).toBe(true);
    return controller.snapshot();
  };
  return { controller, ctx, key, type };
}

test("smart pinyin sentence mode on the real rime-pinyin-simp dictionary: the whole sentence ranks first and Space commits it", async () => {
  const { controller, ctx, key, type } = await realSimpController();
  expect(type("woshiyigezhongguoren").candidates[0]).toBe("我是一个中国人");
  expect(controller.feedKey(key(" "), ctx)).toEqual({ handled: true, commit: "我是一个中国人" });
  expect(controller.snapshot()).toMatchObject({ composing: false, committedText: "" });
});

test("smart pinyin partial select keeps composing and Backspace reverts it (real dictionary)", async () => {
  const { controller, ctx, key, type } = await realSimpController();
  const snapshot = type("woshiyigezhongguoren");
  const slot = snapshot.candidates.findIndex((candidate) => candidate !== "我是一个中国人" && "我是一个中国人".startsWith(candidate));
  expect(slot).toBeGreaterThan(0);
  const chosen = snapshot.candidates[slot]!;
  expect(controller.feedKey(key(String(slot + 1)), ctx)).toEqual({ handled: true, commit: undefined });
  const partial = controller.snapshot();
  expect(partial.composing).toBe(true);
  expect(partial.committedText).toBe(chosen);
  expect(partial.segmentedPreedit.startsWith(chosen)).toBe(true);
  expect(controller.feedKey(key("Backspace"), ctx)).toEqual({ handled: true });
  expect(controller.snapshot()).toMatchObject({ committedText: "", preedit: "woshiyigezhongguoren" });
});

test("smart pinyin Enter commits the raw letters while Space still commits the sentence (real dictionary)", async () => {
  const raw = await realSimpController();
  raw.type("hello");
  expect(raw.controller.feedKey(raw.key("Enter"), raw.ctx)).toEqual({ handled: true, commit: "hello" });
  expect(raw.controller.snapshot()).toMatchObject({ composing: false, preedit: "", candidates: [] });
  const sentence = await realSimpController();
  sentence.type("womenyiqiqu");
  const commit = sentence.controller.feedKey(sentence.key(" "), sentence.ctx);
  expect(commit.handled).toBe(true);
  expect(commit.commit).toMatch(/^[\u4e00-\u9fff]+$/);
});

test("a PinyinLearningStore boost reorders bj on the real rime-pinyin-simp dictionary after two selections", async () => {
  const learning = new PinyinLearningStore({ dictionary: "rime-pinyin-simp" });
  const { controller, ctx, key, type } = await realSimpController(learning);
  const initial = type("bj").candidates;
  const slot = 1;
  const chosen = initial[slot]!;
  expect(initial[0]).not.toBe(chosen);
  expect(controller.snapshot().learning).toEqual({ enabled: true, size: 0 });
  for (let round = 0; round < 2; round += 1) {
    const candidates = round === 0 ? initial : type("bj").candidates;
    const index = candidates.indexOf(chosen);
    expect(controller.feedKey(key(String(index + 1)), ctx)).toEqual({ handled: true, commit: chosen });
  }
  expect(learning.size).toBeGreaterThan(0);
  expect(type("bj").candidates[0]).toBe(chosen);
  controller.reset();
  learning.clear();
  expect(type("bj").candidates).toEqual(initial);
});
