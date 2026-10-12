// Vanilla-DOM port of Aerie's components/web-ime.tsx. The engine
// (@fly-family/ime-core) and the framework-free controller/adapter/helpers are
// bundled unmodified from the sibling Aerie checkout; see scripts/build-workbench-ime.ts.
import { parseImeIndex, PinyinBigram, PinyinDictionary, PinyinScheme, SmartPinyinScheme, WubiScheme } from "@fly-family/ime-core";
import { WebImeAdapter } from "../../../../../../aerie/aerie-desktop/webview/lib/ime/adapter";
import { caretRect } from "../../../../../../aerie/aerie-desktop/webview/lib/ime/caret-rect";
import { WebImeController, type WebImeSnapshot } from "../../../../../../aerie/aerie-desktop/webview/lib/ime/controller";
import { defaultTextInserter, type EditableTarget } from "../../../../../../aerie/aerie-desktop/webview/lib/ime/insert-text";
import { readPinyinBigramEnabled, subscribePinyinBigram } from "../../../../../../aerie/aerie-desktop/webview/lib/ime/bigram-storage";
import { resolvePinyinDictionary } from "../../../../../../aerie/aerie-desktop/webview/lib/ime/dictionary-storage";
import { resolvePinyinFuzzy, subscribePinyinFuzzy } from "../../../../../../aerie/aerie-desktop/webview/lib/ime/fuzzy-storage";
import {
	openPinyinLearning,
	readPinyinLearningEnabled,
	resolveLearningStorage,
	subscribePinyinLearning,
	type PinyinLearningBinding,
} from "../../../../../../aerie/aerie-desktop/webview/lib/ime/learning-storage";
import { readWebImeMode, writeWebImeMode } from "../../../../../../aerie/aerie-desktop/webview/lib/ime/mode-storage";
import { placePanel } from "../../../../../../aerie/aerie-desktop/webview/lib/ime/panel-position";
import { isSlashCommandContext } from "../../../../../../aerie/aerie-desktop/webview/lib/ime/slash-policy";
import {
	builtinImePlan,
	type AppConfig,
	type BuiltinImeSchemeConfig,
	type PinyinBigramConfig,
	type PinyinDictionaryConfig,
	type WebImeSchemeId,
} from "../../../../../../aerie/aerie-desktop/webview/lib/ime/types";

const INDEX_FORMAT: Record<WebImeSchemeId, { maxCodeLength: number; lastCodeCharCode: number }> = {
	wubi86: { maxCodeLength: 4, lastCodeCharCode: 121 },
	pinyin: { maxCodeLength: 24, lastCodeCharCode: 122 },
};
const MAX_INDEX_ATTEMPTS = 3;
const MAX_DICTIONARY_ATTEMPTS = 3;
const MAX_BIGRAM_ATTEMPTS = 2;

/** The Workbench `api()` helper: relative `/ime/...` paths resolve under /api/workbench/v1. */
export type WorkbenchApi = (path: string, options?: { stream?: boolean }) => Promise<unknown>;

function schemeFromIndex(id: WebImeSchemeId, text: string) {
	const index = parseImeIndex(text, INDEX_FORMAT[id]);
	return id === "pinyin" ? new PinyinScheme(index) : new WubiScheme(index);
}

function activeEditable(): EditableTarget | null {
	const element = document.activeElement;
	return element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement ? element : null;
}

/** The composer extends below the textarea to the send row, so the hint uses that box when present. */
function imeAnchor(target: HTMLElement): HTMLElement {
	const anchor = target.closest("[data-web-ime-anchor]");
	return anchor instanceof HTMLElement ? anchor : target;
}

function schemeName(id: WebImeSchemeId | null | undefined): string {
	return id === "pinyin" ? "拼音" : id === "wubi86" ? "五笔" : "英文";
}

function shortcutText(snapshot: WebImeSnapshot | null, schemes: readonly BuiltinImeSchemeConfig[]): string {
	const active = Boolean(snapshot?.active && !snapshot.latin && snapshot.scheme);
	const current = active ? schemeName(snapshot?.scheme) : "英文";
	if (schemes.length < 2) return `${current} · Ctrl+Shift+Space 切换 · Shift 中/英`;
	const ids = schemes.map((scheme) => scheme.id);
	const index = active && snapshot?.scheme ? ids.indexOf(snapshot.scheme) : -1;
	const next = ids[index + 1];
	return `${current} · Ctrl+Shift+Space ${next ? schemeName(next) : "英文"} · Shift 中/英`;
}

async function sha256Hex(text: string): Promise<string | null> {
	const subtle = globalThis.crypto?.subtle;
	if (!subtle) return null; // insecure origins have no SubtleCrypto; the server digest header still binds the payload
	const digest = await subtle.digest("SHA-256", new TextEncoder().encode(text));
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function hex(buffer: ArrayBuffer): string {
	return Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	node.className = className;
	return node;
}

class WorkbenchIme {
	private snapshot: WebImeSnapshot | null = null;
	private schemes: readonly BuiltinImeSchemeConfig[] = [];
	private attempt = 0;
	private lastScheme: WebImeSchemeId | null | undefined;
	private loading: WebImeSchemeId | null = null;
	private dictionary: PinyinDictionaryConfig | null = null;
	private dictionaryAttempt = 0;
	private decoded: PinyinDictionary | null = null;
	private fuzzyDefault: readonly string[] = [];
	// Sentence language model: fetched in the background once the scheme is usable, kept decoded
	// so toggling the shared flag never downloads again. Any failure means unigram ranking.
	private bigramSpec: PinyinBigramConfig | null = null;
	private bigram: PinyinBigram | null = null;
	private bigramLoading = false;
	private bigramFailures = 0;
	private smart: SmartPinyinScheme | null = null;
	// User learning (browser-local IndexedDB; no UI here, the shared flag and clear event are honoured).
	private learning: PinyinLearningBinding | null = null;
	private learningGeneration = 0;
	private armed = false;
	private savedMode = "";
	private frame = 0;
	private panel: HTMLDivElement | null = null;
	private hint: HTMLDivElement | null = null;
	private readonly controller: WebImeController;
	private readonly adapter: WebImeAdapter;

	constructor(private readonly api: WorkbenchApi) {
		this.controller = new WebImeController({
			onChange: (next) => this.onChange(next),
			shouldStartComposition: (text, caret) => !isSlashCommandContext(text, caret),
		});
		this.adapter = new WebImeAdapter(document, this.controller, defaultTextInserter);
	}

	async start(): Promise<boolean> {
		const config = await this.api("/ime/config") as AppConfig;
		const plan = builtinImePlan(config);
		if (plan.schemes.length === 0) return false; // mode off: nothing is attached or shown
		this.adapter.attach();
		this.schemes = plan.schemes;
		// Chosen once at boot (the stored choice applies at the next launch).
		this.dictionary = resolvePinyinDictionary(plan);
		// Unlike the dictionary, fuzzy rules apply immediately when the stored choice changes.
		this.fuzzyDefault = plan.pinyinFuzzyDefault;
		this.bigramSpec = plan.pinyinBigram;
		subscribePinyinBigram(() => {
			if (!this.decoded || !this.smart || !this.controller.hasScheme) return;
			// Cached model: rebuild right away. Otherwise the first enable starts the download.
			if (!readPinyinBigramEnabled() || this.bigram) void this.installSmart(this.decoded);
			else void this.ensureBigram();
		});
		subscribePinyinFuzzy(() => {
			if (!this.smart) return;
			this.smart.setFuzzyRules(resolvePinyinFuzzy({ pinyinFuzzyDefault: this.fuzzyDefault }).join(","));
			this.controller.refresh();
		});
		subscribePinyinLearning((event) => {
			if (event.type === "enabled") {
				if (this.decoded && this.smart && this.controller.hasScheme) void this.installSmart(this.decoded);
				return;
			}
			void (async () => {
				await this.learning?.clear();
				const storage = resolveLearningStorage();
				if (storage) for (const entry of plan.pinyinDictionaries) await storage.clear(entry.id).catch(() => {});
				this.controller.refresh();
			})();
		});
		window.addEventListener("pagehide", () => void this.learning?.dispose());
		this.controller.arm(plan.schemes.map((scheme) => scheme.id), plan.startActive, readWebImeMode());
		this.armed = true;
		this.savedMode = JSON.stringify(this.controller.mode);
		document.addEventListener("focusin", this.placeHint);
		window.addEventListener("resize", this.placeHint);
		window.addEventListener("scroll", this.placeHint, true);
		this.placeHint();
		return true;
	}

	private onChange(next: WebImeSnapshot): void {
		this.snapshot = next;
		if (this.armed) {
			// Composition emits on every key; only a mode change is written.
			const mode = JSON.stringify(this.controller.mode);
			if (mode !== this.savedMode) {
				this.savedMode = mode;
				writeWebImeMode(this.controller.mode);
			}
		}
		if (next.scheme !== this.lastScheme) {
			this.lastScheme = next.scheme;
			this.attempt = 0;
		}
		this.loadIndex();
		this.renderPanel();
		this.renderHint();
	}

	/** Builds the smart scheme for the current learning choice and makes it the controller's scheme. */
	private async installSmart(decoded: PinyinDictionary): Promise<void> {
		const generation = ++this.learningGeneration;
		const previous = this.learning;
		this.learning = null;
		await previous?.dispose();
		let binding: PinyinLearningBinding | null = null;
		if (readPinyinLearningEnabled() && this.dictionary) {
			binding = await openPinyinLearning(this.dictionary.id, resolveLearningStorage());
			if (generation !== this.learningGeneration || this.snapshot?.scheme !== "pinyin") {
				await binding.dispose();
				return;
			}
		} else if (generation !== this.learningGeneration || this.snapshot?.scheme !== "pinyin") {
			return;
		}
		this.learning = binding;
		this.smart = new SmartPinyinScheme(decoded, {
			fuzzy: resolvePinyinFuzzy({ pinyinFuzzyDefault: this.fuzzyDefault }).join(","),
			...(binding ? { learning: binding.store } : {}),
			...(readPinyinBigramEnabled() && this.bigram ? { bigram: this.bigram } : {}),
		});
		this.controller.setScheme(this.smart);
		void this.ensureBigram();
	}

	/** Downloads the model (two attempts in all) and rebuilds the scheme with it; failure keeps unigram ranking. */
	private async ensureBigram(): Promise<void> {
		const spec = this.bigramSpec;
		if (!spec || !readPinyinBigramEnabled() || this.bigram || this.bigramLoading) return;
		if (this.bigramFailures >= MAX_BIGRAM_ATTEMPTS) return;
		this.bigramLoading = true;
		try {
			while (this.bigramFailures < MAX_BIGRAM_ATTEMPTS) {
				try {
					this.bigram = await this.fetchBigram(spec);
					break;
				} catch {
					this.bigramFailures += 1;
				}
			}
		} finally {
			this.bigramLoading = false;
		}
		if (this.bigram && readPinyinBigramEnabled() && this.decoded && this.smart && this.controller.hasScheme) {
			await this.installSmart(this.decoded);
		}
	}

	// The dictionary loads when a scheme is active so boot stays cheap while the
	// adapter is off. A failed fetch schedules another attempt; after a few
	// failures while that scheme stays selected it stops, and the next
	// activation starts over.
	private loadIndex(): void {
		const schemeId = this.snapshot?.scheme;
		const spec = this.schemes.find((scheme) => scheme.id === schemeId);
		if (!schemeId || !spec || this.controller.hasScheme) return;
		if (this.loading === schemeId) return;
		// Smart pinyin over the v2 dictionary; three failures fall back to the v1 text index.
		if (schemeId === "pinyin" && this.dictionary && this.dictionaryAttempt < MAX_DICTIONARY_ATTEMPTS) {
			const cached = this.decoded;
			if (cached) {
				void this.installSmart(cached).then(() => {
					this.loading = null;
				});
				this.loading = schemeId;
				return;
			}
			this.loading = schemeId;
			void this.fetchDictionary(this.dictionary).then(async (decoded) => {
				this.decoded = decoded;
				if (this.snapshot?.scheme === schemeId && !this.controller.hasScheme) await this.installSmart(decoded);
				this.loading = null;
			}).catch(() => {
				this.loading = null;
				this.dictionaryAttempt += 1;
				if (this.snapshot?.scheme !== schemeId) return;
				this.loadIndex();
			});
			return;
		}
		if (this.attempt >= MAX_INDEX_ATTEMPTS) return;
		this.loading = schemeId;
		void this.fetchIndex(schemeId, spec.index_sha256).then((text) => {
			this.loading = null;
			// The person may have switched scheme while the index loaded.
			if (this.snapshot?.scheme !== schemeId || this.controller.hasScheme) return;
			this.controller.setScheme(schemeFromIndex(schemeId, text));
		}).catch(() => {
			this.loading = null;
			if (this.snapshot?.scheme !== schemeId) return;
			this.attempt += 1;
			this.loadIndex();
		});
	}

	/** The digest header is always required; the bytes are re-hashed whenever SubtleCrypto exists. */
	private async fetchVerified(url: string, expected: string, what: string): Promise<Uint8Array> {
		// Not through api(): that helper fetches with cache "no-store", which would re-download
		// the large binary on every page load. The URL carries ?sha256=, so the default
		// cache mode is safe; auth mirrors api() (same-origin cookie, or the operator bearer token).
		const headers: Record<string, string> = {};
		try {
			const token = window.localStorage.getItem("voxloom.workbench.token");
			if (token) headers.Authorization = `Bearer ${token}`;
		} catch {
			// No storage: the cookie session still authenticates an account.
		}
		const response = await fetch(url, { credentials: "same-origin", cache: "default", headers });
		if (!response.ok) throw new Error(`${what} unavailable`);
		if (response.headers.get("x-voxloom-ime-sha256") !== expected) throw new Error(`${what} digest mismatch`);
		const bytes = new Uint8Array(await response.arrayBuffer());
		const subtle = globalThis.crypto?.subtle;
		if (subtle && hex(await subtle.digest("SHA-256", bytes)) !== expected) throw new Error(`${what} digest mismatch`);
		return bytes;
	}

	private async fetchDictionary(spec: PinyinDictionaryConfig): Promise<PinyinDictionary> {
		return PinyinDictionary.decode(await this.fetchVerified(`/api/workbench/v1/ime/dictionary/${spec.id}?sha256=${spec.sha256}`, spec.sha256, "dictionary"));
	}

	private async fetchBigram(spec: PinyinBigramConfig): Promise<PinyinBigram> {
		return PinyinBigram.decode(await this.fetchVerified(`/api/workbench/v1/ime/bigram?sha256=${spec.sha256}`, spec.sha256, "bigram"));
	}

	private async fetchIndex(schemeId: WebImeSchemeId, expected: string): Promise<string> {
		const response = await this.api(`/ime/index/${schemeId}?sha256=${expected}`, { stream: true }) as Response;
		if (!response.ok) throw new Error("index unavailable");
		const text = await response.text();
		if (response.headers.get("x-voxloom-ime-sha256") !== expected) throw new Error("index digest mismatch");
		const actual = await sha256Hex(text);
		if (actual !== null && actual !== expected) throw new Error("index digest mismatch");
		return text;
	}

	private renderPanel(): void {
		const snapshot = this.snapshot;
		window.removeEventListener("resize", this.schedule);
		window.removeEventListener("scroll", this.schedule, true);
		window.visualViewport?.removeEventListener("resize", this.schedule);
		window.visualViewport?.removeEventListener("scroll", this.schedule);
		cancelAnimationFrame(this.frame);
		if (!snapshot?.active || snapshot.latin || !snapshot.composing) {
			this.panel?.remove();
			this.panel = null;
			return;
		}
		if (!this.panel) {
			this.panel = el("div", "wb-ime-panel");
			this.panel.setAttribute("data-web-wubi-panel", "");
			this.panel.style.visibility = "hidden";
			document.body.append(this.panel);
		}
		const label = el("span", "wb-ime-muted");
		label.textContent = `${snapshot.scheme === "pinyin" ? "拼音" : "五笔"} ${snapshot.segmentedPreedit || snapshot.preedit}`;
		const list = el("ol", "wb-ime-list");
		snapshot.candidates.forEach((candidate, index) => {
			const item = document.createElement("li");
			if (index === snapshot.activeIndex) item.className = "is-active";
			item.textContent = `${index + 1}. ${candidate}`;
			list.append(item);
		});
		this.panel.replaceChildren(label, list);
		if (snapshot.hasPreviousPage || snapshot.hasNextPage) {
			const pages = el("span", "wb-ime-muted wb-ime-pages");
			pages.textContent = `${snapshot.hasPreviousPage ? "↑" : ""}${snapshot.hasNextPage ? "↓" : ""}`;
			this.panel.append(pages);
		}
		window.addEventListener("resize", this.schedule);
		window.addEventListener("scroll", this.schedule, true);
		window.visualViewport?.addEventListener("resize", this.schedule);
		window.visualViewport?.addEventListener("scroll", this.schedule);
		this.schedule();
	}

	private schedule = (): void => {
		cancelAnimationFrame(this.frame);
		this.frame = requestAnimationFrame(this.reposition);
	};

	private reposition = (): void => {
		const panel = this.panel;
		const target = activeEditable();
		if (!panel || !target || panel.offsetWidth < 1 || panel.offsetHeight < 1) return;
		const viewport = {
			width: window.visualViewport?.width ?? window.innerWidth,
			height: window.visualViewport?.height ?? window.innerHeight,
		};
		const next = placePanel(caretRect(target), { width: panel.offsetWidth, height: panel.offsetHeight }, viewport);
		panel.style.left = `${next.left}px`;
		panel.style.top = next.above ? "auto" : `${next.top}px`;
		panel.style.bottom = next.above ? `${next.bottom}px` : "auto";
		panel.style.maxHeight = `${next.maxHeight}px`;
		panel.style.visibility = "visible";
	};

	private placeHint = (): void => {
		this.renderHint();
	};

	private renderHint(): void {
		const target = this.schemes.length > 0 ? activeEditable() : null;
		if (!target) {
			this.hint?.remove();
			this.hint = null;
			return;
		}
		if (!this.hint) {
			this.hint = el("div", "wb-ime-hint");
			this.hint.setAttribute("data-web-ime-hint", "");
			this.hint.setAttribute("aria-hidden", "true");
			document.body.append(this.hint);
		}
		const text = shortcutText(this.snapshot, this.schemes);
		if (this.hint.textContent !== text) this.hint.textContent = text;
		const rect = imeAnchor(target).getBoundingClientRect();
		const height = this.hint.offsetHeight || 16;
		const viewportHeight = window.visualViewport?.height ?? window.innerHeight;
		// The Workbench composer sits flush with the bottom edge, so the hint flips
		// above the control when there is no room under it.
		const below = rect.bottom + 4;
		this.hint.style.left = `${rect.left}px`;
		this.hint.style.top = `${below + height > viewportHeight ? Math.max(0, rect.top - height - 4) : below}px`;
	}
}

let started: Promise<void> | null = null;

/** Idempotent; a failed config fetch (for example a 401) lets the next login retry. */
function start(api: WorkbenchApi): Promise<void> {
	if (started) return started;
	const ime = new WorkbenchIme(api);
	started = ime.start().then(() => {}, (error) => {
		started = null;
		throw error;
	});
	return started;
}

(globalThis as unknown as { voxloomWorkbenchIme: { start: typeof start } }).voxloomWorkbenchIme = { start };
