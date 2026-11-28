/** Frontend behavior against a simulated DOM and a recording stand-in for the host
 * context. This checks the plugin's own logic, not LearnHarness's real widgets. */
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { Window } from "happy-dom";
import type {
	PluginAction,
	PluginActionContext,
	PluginFrontendContext,
	PluginNotification,
	PluginSettingsSchema,
} from "learnharness-plugin-api";
import { FACT_CHECK } from "../src/config.ts";
import { defaultBoxes } from "../src/library.ts";
import { activate } from "../src/main.ts";
import type { GeneratedMeme, PluginState } from "../src/types.ts";

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const generated = (id: string, lines: string[]): GeneratedMeme => ({
	meme: {
		id,
		origin: "custom",
		name: `Name of ${id}`,
		source: "https://example.com/about",
		boxes: defaultBoxes(lines.length),
		hasImage: true,
	},
	concept: { prompt: "Who backed CUDA?" },
	originalCaption: lines,
	lines,
	fact: "Jensen Huang backed CUDA.",
});
const state: PluginState = {
	nextMode: "answer",
	settings: {
		model: null,
		captionModel: null,
		cooldownDays: 14,
		cooldownGrowth: 2,
		memeRepeats: "balanced",
		memeSources: "both",
		imageBaseUrl: "https://api.memegen.link",
		ownMemesShare: 100,
		rejectCooldownDays: 1,
		customFolder: "",
		webSearch: true,
		searchAgent: null,
		searchProvider: "none",
		mode: "answer",
		tone: "none",
		teacherMemes: "off",
		automaticMemes: "off",
		thinkingMemes: false,
	},
	pool: { memegen: 209, custom: 1, coolingDown: 3 },
	customFolder: "/plugins/meme-plugin/data",
	problems: ["custom-memes.json entry 2: bad"],
	searchKeyFound: false,
	automatic: { used: 0, perDay: 10 },
};

function fixture(
	t: TestContext,
	backend: (operation: string, input: unknown) => unknown,
) {
	const window = new Window();
	const globals = {
		document: window.document,
		navigator: {
			clipboard: {
				copied: "",
				async writeText(text: string) {
					this.copied = text;
				},
			},
		},
	};
	const previous = Object.fromEntries(
		Object.keys(globals).map((key) => [
			key,
			Object.getOwnPropertyDescriptor(globalThis, key),
		]),
	);
	for (const [key, value] of Object.entries(globals))
		Object.defineProperty(globalThis, key, {
			value,
			configurable: true,
			writable: true,
		});
	t.after(() => {
		for (const [key, descriptor] of Object.entries(previous))
			descriptor
				? Object.defineProperty(globalThis, key, descriptor)
				: delete (globalThis as Record<string, unknown>)[key];
	});

	const activation = new AbortController();
	const calls: { operation: string; input: unknown }[] = [];
	const requestIds: string[] = [];
	const listeners = new Set<(event: PluginNotification) => void>();
	const actions = new Map<string, PluginAction>();
	const placements: unknown[] = [];
	const surfaces: {
		container: HTMLElement;
		signal: AbortController;
		cleanup?: (() => void) | void;
		props: { title: string; onClose?: () => void };
	}[] = [];
	const widgets: {
		kind: string;
		props: Record<string, unknown>;
		container: HTMLElement;
	}[] = [];
	let settings:
		| ((container: HTMLElement, signal: AbortSignal) => unknown)
		| undefined;
	const widget =
		(kind: string) =>
		(
			container: HTMLElement,
			props: Record<string, unknown>,
			options: { signal: AbortSignal },
		) => {
			assert.ok(
				options.signal instanceof AbortSignal,
				`${kind} is scoped to a signal`,
			);
			const entry = { kind, props: { ...props }, container };
			widgets.push(entry);
			return {
				update(next: Record<string, unknown>) {
					Object.assign(entry.props, next);
				},
				dispose() {},
			};
		};
	const appEvents: ((event: { type: string }) => void)[] = [];
	let refreshes = 0;
	const ctx = {
		signal: activation.signal,
		onAppEvent(listener: (event: { type: string }) => void) {
			appEvents.push(listener);
			return () => {};
		},
		onResync() {
			return () => {};
		},
		refreshActions() {
			refreshes++;
		},
		registerAction(action: PluginAction) {
			actions.set(action.id, action);
			return () => {};
		},
		placeAction(placement: unknown) {
			assert.ok(
				actions.has((placement as { actionId: string }).actionId),
				"action registered before placement",
			);
			placements.push(placement);
			return () => {};
		},
		registerSettings(mount: typeof settings) {
			settings = mount;
			return () => {};
		},
		registerToolRenderer() {
			return () => {};
		},
		async call(operation: string, input?: unknown) {
			// Request ids are random; record them apart so call inputs stay comparable.
			if (input && typeof input === "object" && "requestId" in input) {
				const { requestId, ...rest } = input as Record<string, unknown>;
				requestIds.push(requestId as string);
				calls.push({ operation, input: rest });
			} else calls.push({ operation, input });
			return backend(operation, input);
		},
		onNotification(listener: (event: PluginNotification) => void) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		ui: {
			mountButton: widget("button"),
			mountComposer: widget("composer"),
			mountModelPicker: widget("model"),
			mountSettingsRows: widget("rows"),
			openSurface(...args: unknown[]) {
				// Bound to the page an action ran on, or (#19) opened from settings with no target.
				const bound = args.length === 3;
				if (bound)
					assert.equal(
						args[0],
						"surface-target",
						"the surface binds to the page the action ran on",
					);
				const [props, options] = (bound ? args.slice(1) : args) as [
					{
						title: string;
						content: (
							container: HTMLElement,
							signal: AbortSignal,
						) => (() => void) | void;
						onClose?: () => void;
					},
					{ signal: AbortSignal },
				];
				assert.equal(options.signal, activation.signal);
				const entry: (typeof surfaces)[number] = {
					container: window.document.createElement(
						"div",
					) as unknown as HTMLElement,
					signal: new AbortController(),
					props,
				};
				surfaces.push(entry);
				entry.cleanup = props.content(entry.container, entry.signal.signal);
				return {
					update() {},
					dispose() {
						if (!entry.signal.signal.aborted) {
							entry.signal.abort();
							entry.cleanup?.();
						}
					},
				};
			},
		},
	} as unknown as PluginFrontendContext;
	activate(ctx);
	const press = (
		input: unknown,
		placement: "top-bar" | "keyboard" = "top-bar",
	) =>
		actions.get("meme-this")!.run({
			placement,
			surface: "session",
			sessionId: "s",
			kind: "teaching",
			surfaceTarget: "surface-target",
			view: { transcript: [], input },
		} as unknown as PluginActionContext);
	const button = (label: string) =>
		widgets.findLast(
			(entry) => entry.kind === "button" && entry.props.label === label,
		)!;
	/** A top-bar render: the host evaluates the action's dynamic `disabled` predicate. */
	let reads = 0;
	const render = (view: Record<string, unknown>) => {
		const disabled = actions.get("meme-this")!.disabled as (
			context: PluginActionContext,
		) => boolean;
		return disabled({
			placement: "top-bar",
			surface: "session",
			sessionId: "s",
			kind: "teaching",
			surfaceTarget: "surface-target",
			get view() {
				reads++;
				return {
					sessionId: "s",
					transcript: [],
					messages: [],
					input: { type: "text" },
					...view,
				};
			},
		} as unknown as PluginActionContext);
	};
	return {
		render,
		reads: () => reads,
		refreshes: () => refreshes,
		appEvent: (type: string) => {
			for (const listener of appEvents) listener({ type });
		},
		calls,
		requestIds,
		notify: (topic: string, data: unknown) => {
			for (const listener of [...listeners])
				listener({ pluginId: "meme-plugin", topic, data });
		},
		listeners,
		actions,
		placements,
		surfaces,
		widgets,
		press,
		button,
		mountSettings: (container: HTMLElement) =>
			settings!(container, new AbortController().signal),
		document: window.document as unknown as Document,
		clipboard: globals.navigator.clipboard,
	};
}
const question = {
	type: "answer",
	revealed: true,
	question: { question: "Who backed CUDA?", options: [] },
};

test("a meme the image server rendered is shown as is, with its lines in the alt text", async (t) => {
	const f = fixture(t, (operation) =>
		operation === "generate"
			? generated("memegen:drake", ["CPU-only math", "CUDA"])
			: { mimeType: "image/png", data: "AAAA", rendered: true },
	);
	void f.press(question);
	await settle();
	const surface = f.surfaces[0]!;
	const image = surface.container.querySelector(
		"img.meme-plugin-image",
	) as HTMLImageElement;
	assert.equal(image.getAttribute("src"), "data:image/png;base64,AAAA");
	assert.equal(image.alt, "Name of memegen:drake meme: CPU-only math / CUDA");
	assert.equal(
		surface.container.querySelectorAll(".meme-plugin-box").length,
		0,
		"the server drew the text: no boxes on top",
	);
});

test("closing the window while a meme is being made cancels that request", async (t) => {
	let pendingGenerate!: (value: unknown) => void;
	const f = fixture(t, (operation) =>
		operation === "generate"
			? new Promise((resolve) => {
					pendingGenerate = resolve;
				})
			: null,
	);
	void f.press(question);
	await settle();
	f.surfaces[0]!.signal.abort();
	await settle();
	// The fixture records request ids apart: generate's, then cancel's, are the same.
	assert.deepEqual(
		f.calls.map((call) => call.operation),
		["generate", "cancel"],
	);
	assert.equal(f.requestIds.length, 2);
	assert.equal(f.requestIds[1], f.requestIds[0]);
	pendingGenerate(generated("custom:a", ["late"]));
	await settle();
	assert.deepEqual(
		f.calls.map((call) => call.operation),
		["generate", "cancel"],
		"no image is fetched for a closed window, and no second cancel",
	);
});

test("the action is registered for sessions, placed explicitly and opts into shortcuts", (t) => {
	const f = fixture(t, () => null);
	const action = f.actions.get("meme-this")!;
	assert.equal(action.name, "Meme this");
	assert.deepEqual(action.shortcut, {
		scope: { sessions: ["teaching", "practice"] },
	});
	assert.deepEqual(f.placements, [
		{
			id: "meme-this-top-bar",
			actionId: "meme-this",
			location: "top-bar",
			sessions: ["teaching", "practice"],
		},
	]);
	// Sidebar/graph/app invocations carry no session and do nothing.
	void action.run({ placement: "sidebar", surface: "sidebar" });
	void action.run({ placement: "keyboard", surface: "app", pathname: "/" });
	assert.equal(f.surfaces.length, 0);
});

test("a question becomes a meme drawn over its image, with text inserted safely", async (t) => {
	const hostile = '<img src=x onerror="alert(1)"> wins';
	const f = fixture(t, (operation) =>
		operation === "generate"
			? generated("custom:a", ["he backed cuda", hostile])
			: { mimeType: "image/png", data: "AAAA" },
	);
	void f.press(question);
	const surface = f.surfaces[0]!;
	assert.equal(surface.props.title, "Meme");
	assert.match(
		surface.container.querySelector(".meme-plugin-status")!.textContent!,
		/Finding a fitting meme/,
	);
	assert.ok(surface.container.querySelector("[data-plugin-initial-focus]"));
	await settle();

	assert.deepEqual(f.calls, [
		{ operation: "generate", input: { prompt: "Who backed CUDA?" } },
		{
			operation: "get-image",
			input: { id: "custom:a", lines: ["he backed cuda", hostile] },
		},
	]);
	const image = surface.container.querySelector(
		"img.meme-plugin-image",
	) as HTMLImageElement;
	assert.equal(image.getAttribute("src"), "data:image/png;base64,AAAA");
	assert.equal(image.alt, "Name of custom:a meme");
	const texts = [...surface.container.querySelectorAll(".meme-plugin-text")];
	assert.deepEqual(
		texts.map((node) => node.textContent),
		["HE BACKED CUDA", hostile.toUpperCase()],
		"upper-style boxes shout; markup stays text",
	);
	assert.equal(
		surface.container.querySelectorAll("img").length,
		1,
		"model text never becomes an element",
	);
	const boxes = [
		...surface.container.querySelectorAll(".meme-plugin-box"),
	] as HTMLElement[];
	assert.deepEqual(
		boxes.map((box) => [
			box.style.left,
			box.style.top,
			box.style.width,
			box.style.height,
		]),
		[
			["0%", "0%", "100%", "20%"],
			["0%", "80%", "100%", "20%"],
		],
	);
	assert.equal(
		surface.container.querySelector(".meme-plugin-concept")!.textContent,
		"Who backed CUDA?",
	);
	assert.equal(
		surface.container.querySelector(".meme-plugin-fact")!.textContent,
		"Jensen Huang backed CUDA.",
	);
	assert.equal(f.button("Another meme").props.disabled, false);
	await (f.button("Copy caption").props.onClick as () => Promise<void>)();
	assert.equal(f.clipboard.copied, `he backed cuda\n${hostile}`);
	// Asking again steers away from the meme on screen.
	await (f.button("Another meme").props.onClick as () => Promise<void>)();
	assert.deepEqual(f.calls[2], {
		operation: "generate",
		input: { prompt: "Who backed CUDA?", excludeMemeId: "custom:a" },
	});
	// Rejecting it also asks for another, and tells the backend to cool it down longer.
	assert.equal(f.button("Not this one").props.disabled, false);
	await (f.button("Not this one").props.onClick as () => Promise<void>)();
	assert.deepEqual(f.calls[4], {
		operation: "generate",
		input: { prompt: "Who backed CUDA?", rejectMemeId: "custom:a" },
	});
	assert.equal(f.button("Not this one").props.disabled, false);
});

test("pressing the action again closes its surface, and a closed surface reopens", async (t) => {
	const f = fixture(t, (operation) =>
		operation === "generate" ? generated("custom:a", ["x"]) : null,
	);
	void f.press(question);
	await settle();
	assert.equal(
		f.surfaces[0]!.container.querySelector(".meme-plugin-line")!.textContent,
		"x",
		"no image: the caption shows as text",
	);
	void f.press(question, "keyboard");
	assert.equal(f.surfaces.length, 1);
	assert.equal(f.surfaces[0]!.signal.signal.aborted, true);
	assert.equal(
		f.surfaces[0]!.container.children.length,
		0,
		"cleanup removes the plugin's nodes",
	);
	void f.press(question);
	assert.equal(f.surfaces.length, 2);
	// The host closing it (user X, navigation) is noticed too: the next press opens, not closes.
	f.surfaces[1]!.signal.abort();
	f.surfaces[1]!.cleanup?.();
	void f.press(question);
	assert.equal(f.surfaces.length, 3);
});

test("results that arrive after the surface closed are dropped", async (t) => {
	let finish!: (value: GeneratedMeme) => void;
	const f = fixture(t, (operation) =>
		operation === "generate"
			? new Promise<GeneratedMeme>((resolve) => {
					finish = resolve;
				})
			: null,
	);
	void f.press(question);
	void f.press(question);
	finish(generated("custom:late", ["late"]));
	await settle();
	assert.equal(f.surfaces[0]!.container.textContent, "");
	assert.deepEqual(
		f.calls.map((call) => call.operation),
		["generate", "cancel"],
		"closing cancels the request; no image is requested for a dropped meme",
	);
});

test("failures are shown with a retry; an image failure falls back to text", async (t) => {
	let attempt = 0;
	const f = fixture(t, (operation) => {
		if (operation === "get-image") throw new Error("offline");
		if (++attempt === 1)
			throw new Error("Choose a model in the Meme plugin settings.");
		return generated("custom:a", ["first", "second"]);
	});
	void f.press(question);
	await settle();
	const surface = f.surfaces[0]!.container;
	assert.equal(
		surface.querySelector(".meme-plugin-error")!.textContent,
		"Choose a model in the Meme plugin settings.",
	);
	const retry = f.button("Try again");
	assert.equal(retry.props.disabled, false);
	await (retry.props.onClick as () => Promise<void>)();
	assert.equal(surface.querySelector(".meme-plugin-error"), null);
	assert.deepEqual(
		[...surface.querySelectorAll(".meme-plugin-line")].map(
			(node) => node.textContent,
		),
		["first", "second"],
	);
	assert.equal(surface.querySelector("img"), null);
});

test("an unrevealed question is not read; with no question the learner types a concept", async (t) => {
	const f = fixture(t, (operation) =>
		operation === "generate" ? generated("custom:a", ["x"]) : null,
	);
	void f.press({ ...question, revealed: false });
	await settle();
	assert.match(
		f.surfaces[0]!.container.querySelector(".meme-plugin-status")!.textContent!,
		/Reveal the question first/,
	);
	// #17: the mode is looked up; the question itself is not sent anywhere.
	assert.deepEqual(f.calls, [{ operation: "get-state", input: undefined }]);
	f.calls.length = 0;
	void f.press(question);

	void f.press({ type: "text" });
	await settle();
	assert.match(
		f.surfaces[1]!.container.querySelector(".meme-plugin-status")!.textContent!,
		/Type the concept/,
	);
	const composer = f.widgets.find((entry) => entry.kind === "composer")!;
	assert.equal(composer.props.canSend, false);
	await (composer.props.onSend as () => unknown)();
	assert.equal(f.calls.length, 0, "an empty concept is not sent");
	(composer.props.onChange as (value: string) => void)("  transformers  ");
	assert.deepEqual(
		[composer.props.value, composer.props.canSend],
		["  transformers  ", true],
	);
	await (composer.props.onSend as () => Promise<void>)();
	assert.deepEqual(f.calls[0], {
		operation: "generate",
		input: { prompt: "transformers" },
	});
});

test("#19 liked memes: listed, opened in the surface, removed to unlike", async (t) => {
	let liked: unknown[] = [
		{
			id: "custom:a",
			createdAt: Date.UTC(2026, 10, 1),
			meme: {
				...generated("custom:a", ["first", "second"]),
				generatedId: "custom:a",
				rating: "up",
			},
		},
	];
	const f = fixture(t, (operation, input) => {
		if (operation === "liked") return liked;
		if (operation === "rate") {
			assert.deepEqual(input, { id: "custom:a", rating: null });
			liked = [];
			return null;
		}
		if (operation === "get-image") return null;
		return state;
	});
	const container = f.document.createElement("div");
	f.mountSettings(container);
	await settle();
	assert.match(container.textContent!, /Liked memes/);
	assert.match(container.textContent!, /first \/ second/);
	assert.match(container.textContent!, /Who backed CUDA\?/);
	assert.match(container.textContent!, /Jensen Huang backed CUDA\./);

	await (f.button("Open").props.onClick as () => Promise<void>)();
	await settle();
	const surface = f.surfaces.at(-1)!;
	assert.equal(surface.props.title, "Meme");
	assert.match(
		surface.container.querySelector(".meme-plugin-fact")!.textContent!,
		/Jensen Huang backed CUDA/,
	);

	await (f.button("Remove").props.onClick as () => Promise<void>)();
	await settle();
	assert.match(
		container.textContent!,
		/No liked memes yet\. Press 👍 on a meme to keep it here\./,
	);
});

test("settings publish only what the backend accepted", async (t) => {
	let current = state;
	let exportFails = false;
	const f = fixture(t, (operation, input) => {
		if (operation === "export-memes") {
			if (exportFails) throw new Error("There are no custom memes to export.");
			return { path: "/data/exports/memes-1", images: 2 };
		}
		if (operation === "save-settings") {
			if ((input as { cooldownDays?: number }).cooldownDays === 999)
				throw new Error("cooldownDays must be a number from 0 to 365");
			current = {
				...current,
				settings: { ...current.settings, ...(input as object) },
			};
		}
		if (operation === "reset-usage")
			current = { ...current, pool: { ...current.pool, coolingDown: 0 } };
		return current;
	});
	const container = f.document.createElement("div");
	f.mountSettings(container);
	assert.equal(container.textContent, "Loading…");
	await settle();

	const rows = () =>
		(
			f.widgets.find((entry) => entry.kind === "rows")!
				.props as unknown as PluginSettingsSchema
		).rows;
	assert.deepEqual(
		rows().map((row) => [row.key, row.type, row.value]),
		[
			["mode", "dropdown", "answer"],
			["tone", "dropdown", "none"],
			["memeRepeats", "dropdown", "balanced"],
			["thinkingMemes", "toggle", false],
			["webSearch", "toggle", true],
			["searchProvider", "dropdown", "none"],
			["teacherMemes", "dropdown", "off"],
			["automaticMemes", "dropdown", "off"],
			["memeSources", "dropdown", "both"],
			["ownMemesShare", "slider", 100],
			["customFolder", "text", ""],
			["imageBaseUrl", "text", "https://api.memegen.link"],
		],
	);
	assert.match(
		container.textContent!,
		/Custom memes are read from \/plugins\/meme-plugin\/data\./,
	);
	const folder = rows().find((row) => row.key === "customFolder")!;
	assert.equal(
		folder.type === "text" && folder.validate!("/Users/me/memes"),
		undefined,
	);
	assert.match(
		(folder.type === "text" && folder.validate!("memes")) || "",
		/absolute path/,
	);
	assert.match(
		container.textContent!,
		/Pool: 209 bundled and 1 custom memes, 3 cooling down\./,
	);
	assert.equal(
		container.querySelector(".meme-plugin-settings-problems li")!.textContent,
		"custom-memes.json entry 2: bad",
	);
	const url = rows().find((row) => row.key === "imageBaseUrl")!;
	assert.equal(
		url.type === "text" && url.validate!("https://memes.example/"),
		undefined,
	);
	assert.match((url.type === "text" && url.validate!("ftp://x")) || "", /http/);

	const repeats = rows().find((row) => row.key === "memeRepeats")!;
	await (repeats.onChange as (value: string) => Promise<void>)("custom");
	const days = rows().find((row) => row.key === "cooldownDays")!;
	await (days.onChange as (value: number) => Promise<void>)(30);
	assert.equal(rows().find((row) => row.key === "cooldownDays")!.value, 30);
	await assert.rejects(
		(days.onChange as (value: number) => Promise<void>)(999),
		/0 to 365/,
	);
	assert.equal(
		rows().find((row) => row.key === "cooldownDays")!.value,
		30,
		"a rejected save is not published",
	);

	const picker = f.widgets.find((entry) => entry.kind === "model")!;
	assert.equal(picker.props.value, undefined);
	assert.equal(f.button("Use cheap slot").props.disabled, true);
	await (picker.props.onChange as (value: unknown) => Promise<void>)({
		provider: "p",
		id: "m",
		extra: "ignored",
	});
	assert.deepEqual(f.calls.at(-1), {
		operation: "save-settings",
		input: { model: { provider: "p", id: "m" } },
	});
	assert.deepEqual(picker.props.value, { provider: "p", id: "m" });
	assert.equal(f.button("Use cheap slot").props.disabled, false);
	await (f.button("Use cheap slot").props.onClick as () => Promise<void>)();
	assert.equal(picker.props.value, undefined);
	await (f.button("Reset cooldowns").props.onClick as () => Promise<void>)();
	assert.match(container.textContent!, /0 cooling down/);
	await (f.button("Export my memes").props.onClick as () => Promise<void>)();
	assert.match(
		container.textContent!,
		/Exported custom-memes.json and 2 images to \/data\/exports\/memes-1/,
	);
	exportFails = true;
	await (f.button("Export my memes").props.onClick as () => Promise<void>)();
	assert.match(container.textContent!, /no custom memes to export/);
});

test("an unreliable fact shows a short message and the button still makes another meme", async (t) => {
	let attempt = 0;
	const f = fixture(t, (operation) => {
		if (operation === "get-image") return null;
		if (++attempt === 1) throw new Error(FACT_CHECK.UNRELIABLE_MESSAGE);
		return generated("custom:a", ["first", "second"]);
	});
	void f.press(question);
	await settle();
	const surface = f.surfaces[0]!.container;
	assert.equal(
		surface.querySelector(".meme-plugin-error")!.textContent,
		"Couldn't make a reliable meme for this question.",
	);
	const retry = f.button("Try again");
	assert.equal(retry.props.disabled, false);
	await (retry.props.onClick as () => Promise<void>)();
	assert.equal(surface.querySelector(".meme-plugin-error"), null);
	assert.equal(f.button("Another meme").props.disabled, false);
});

test("progress follows the backend's stage events for this request only", async (t) => {
	let finish: (meme: GeneratedMeme) => void = () => {};
	const f = fixture(t, (operation) =>
		operation === "generate"
			? new Promise<GeneratedMeme>((resolve) => {
					finish = resolve;
				})
			: null,
	);
	void f.press(question);
	await settle();
	const surface = f.surfaces[0]!;
	const label = () =>
		surface.container.querySelector(".meme-plugin-status")!.textContent;
	assert.equal(label(), "Finding a fitting meme…");
	const [requestId] = f.requestIds;
	assert.ok(requestId, "generate carries a request id");
	f.notify("meme-stage", { requestId: "other-window", stage: "writing" });
	assert.equal(
		label(),
		"Finding a fitting meme…",
		"another request is ignored",
	);
	f.notify("meme-stage", { requestId, stage: "not-a-stage" });
	assert.equal(
		label(),
		"Finding a fitting meme…",
		"unknown stages are ignored",
	);
	f.notify("meme-stage", { requestId, stage: "writing" });
	assert.equal(label(), "Writing the caption…");
	finish(generated("custom:a", ["x"]));
	await settle();
	assert.equal(f.listeners.size, 0, "the stage listener ends with the request");
});

test("ratings go to the generated meme, show when reopened and roll back on failure", async (t) => {
	let fail = false;
	const f = fixture(t, (operation) => {
		if (operation === "generate")
			return {
				...generated("custom:a", ["x"]),
				generatedId: "g1",
				rating: "down",
			};
		if (operation === "rate" && fail) throw new Error("disk full");
		return null;
	});
	void f.press(question);
	await settle();
	const up = f.widgets.find(
		(entry) => entry.kind === "button" && entry.props.label === "👍",
	)!;
	const down = f.widgets.find((entry) =>
		String(entry.props.label).startsWith("👎"),
	)!;
	assert.equal(down.props.label, "👎 Not for me", "the stored rating shows");
	assert.equal(up.props.disabled, false);
	await (up.props.onClick as () => Promise<void>)();
	assert.deepEqual(f.calls.at(-1), {
		operation: "rate",
		input: { id: "g1", rating: "up" },
	});
	assert.equal(up.props.label, "👍 Liked");
	assert.equal(down.props.label, "👎");
	fail = true;
	await (up.props.onClick as () => Promise<void>)();
	assert.equal(up.props.label, "👍 Liked", "a failed save rolls back");
	assert.match(
		f.surfaces[0]!.container.querySelector(".meme-plugin-notice")!.textContent!,
		/Rating not saved\. disk full/,
	);
});

// #55 swipe and arrow keys rate like the buttons, then close like Dismiss

async function swipeFixture(t: TestContext) {
	const f = fixture(t, (operation) =>
		operation === "generate"
			? { ...generated("custom:a", ["x"]), generatedId: "g1" }
			: null,
	);
	void f.press(question);
	await settle();
	const { PointerEvent, KeyboardEvent } = f.document.defaultView!;
	const container = f.surfaces[0]!.container;
	const body = container.querySelector(".meme-plugin-body") as HTMLElement;
	const pointer = (type: string, clientX: number) =>
		body.dispatchEvent(
			new PointerEvent(type, { clientX, pointerId: 1, bubbles: true }),
		);
	const drag = (distance: number) => {
		pointer("pointerdown", 100);
		pointer("pointermove", 100 + distance);
		pointer("pointerup", 100 + distance);
	};
	// The surface closes once its exit animation has run.
	const closed = async () => {
		await new Promise((resolve) => setTimeout(resolve, 250));
		return f.surfaces[0]!.signal.signal.aborted;
	};
	return { f, body, container, drag, closed, KeyboardEvent };
}

test("a swipe right rates up and closes the surface; a swipe left rates down", async (t) => {
	const right = await swipeFixture(t);
	right.drag(200);
	assert.deepEqual(right.f.calls.at(-1), {
		operation: "rate",
		input: { id: "g1", rating: "up" },
	});
	assert.equal(
		await right.closed(),
		true,
		"the card leaves, then the surface closes",
	);

	const left = await swipeFixture(t);
	left.drag(-200);
	assert.deepEqual(left.f.calls.at(-1), {
		operation: "rate",
		input: { id: "g1", rating: "down" },
	});
	assert.equal(await left.closed(), true);
});

test("a drag under the threshold snaps back and rates nothing", async (t) => {
	const s = await swipeFixture(t);
	const before = s.f.calls.length;
	s.drag(40);
	assert.equal(s.f.calls.length, before, "no rating is sent");
	assert.equal(s.body.style.transform, "translateX(0px) rotate(0deg)");
	assert.equal(await s.closed(), false, "the surface stays open");
});

test("the arrow keys rate like a swipe while the surface has focus", async (t) => {
	const s = await swipeFixture(t);
	const heading = s.container.querySelector(".meme-plugin-heading")!;
	heading.dispatchEvent(
		new s.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }),
	);
	assert.deepEqual(s.f.calls.at(-1), {
		operation: "rate",
		input: { id: "g1", rating: "down" },
	});
	assert.equal(await s.closed(), true);

	const again = await swipeFixture(t);
	again.container
		.querySelector(".meme-plugin-heading")!
		.dispatchEvent(
			new again.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
		);
	assert.deepEqual(again.f.calls.at(-1), {
		operation: "rate",
		input: { id: "g1", rating: "up" },
	});
});

// #17 meme modes

test("Hint mode reads an unrevealed question through the whitelist and keeps it off screen", async (t) => {
	const hinted: GeneratedMeme = {
		...generated("custom:a", ["a GPU maker's boss"]),
		mode: "hint",
		fact: "Think of who sells GeForce.",
	};
	const f = fixture(t, (operation) =>
		operation === "get-state"
			? {
					...state,
					nextMode: "hint",
					settings: { ...state.settings, mode: "hint" },
				}
			: operation === "generate"
				? hinted
				: null,
	);
	void f.press({
		type: "answer",
		revealed: false,
		question: {
			question: "Who backed CUDA?",
			options: [{ label: "Jensen Huang", value: "a" }],
			correctIndices: [0],
			explanation: "secret",
		},
		draft: { values: ["a"], text: "secret" },
	});
	await settle();
	assert.deepEqual(f.calls.slice(0, 2), [
		{ operation: "get-state", input: undefined },
		{
			operation: "generate",
			input: {
				prompt: "Who backed CUDA?",
				context: "Answer options the learner will see: Jensen Huang",
				options: ["Jensen Huang"],
				early: true,
			},
		},
	]);
	const surface = f.surfaces[0]!.container;
	assert.equal(
		surface.querySelector(".meme-plugin-concept")!.textContent,
		"Before you reveal the question",
	);
	assert.equal(
		surface.querySelector(".meme-plugin-fact")!.textContent,
		"Hint: Think of who sells GeForce.",
	);
	assert.ok(!surface.textContent!.includes("Who backed CUDA?"));
	// Another meme keeps the early flag.
	await (f.button("Another meme").props.onClick as () => Promise<void>)();
	assert.equal((f.calls.at(-2)!.input as { early?: boolean }).early, true);
});

test("#32 shuffle: each meme's label shows the mode it was made in", async (t) => {
	const made = [
		{ mode: "answer", fact: "Jensen Huang backed CUDA." },
		{ mode: "hint", fact: "Think of who sells GeForce." },
	] as const;
	let next = 0;
	const f = fixture(t, (operation) =>
		operation === "get-state"
			? {
					...state,
					nextMode: "answer",
					settings: { ...state.settings, mode: "shuffle" },
				}
			: operation === "generate"
				? { ...generated("custom:a", ["x"]), ...made[next++] }
				: null,
	);
	void f.press(question);
	await settle();
	const fact = () =>
		f.surfaces[0]!.container.querySelector(".meme-plugin-fact")!.textContent;
	assert.equal(fact(), "Answer: Jensen Huang backed CUDA.");
	await (f.button("Another meme").props.onClick as () => Promise<void>)();
	assert.equal(fact(), "Hint: Think of who sells GeForce.");
});

test("Answer mode still refuses an unrevealed question; revealed options travel for the check", async (t) => {
	const f = fixture(t, (operation) =>
		operation === "get-state"
			? state
			: operation === "generate"
				? generated("custom:a", ["x"])
				: null,
	);
	void f.press({ ...question, revealed: false });
	await settle();
	assert.deepEqual(f.calls, [{ operation: "get-state", input: undefined }]);
	assert.match(
		f.surfaces[0]!.container.querySelector(".meme-plugin-status")!.textContent!,
		/Reveal the question first/,
	);
	void f.press(question);
	void f.press({
		...question,
		question: {
			question: "Who backed CUDA?",
			options: [{ label: "Jensen Huang", value: "a" }],
		},
	});
	await settle();
	assert.deepEqual((f.calls.at(-2) ?? f.calls.at(-1))!.input, {
		prompt: "Who backed CUDA?",
		context: "Answer options shown to the learner: Jensen Huang",
		options: ["Jensen Huang"],
	});
});

// #18 buttonless mode
const answered = (
	toolCallId: string,
	extra: Record<string, unknown> = {},
	answeredAt = new Date(Date.now() + 1000).toISOString(),
) => ({
	role: "toolResult",
	toolCallId,
	toolName: "quiz",
	content: [],
	isError: false,
	details: {
		kind: "quiz",
		questionText: "Who backed CUDA?",
		options: [
			{ index: 0, label: "Jensen Huang" },
			{ index: 1, label: "Lisa Su" },
		],
		dontKnow: false,
		answers: [],
		correct: true,
		answeredAt,
		...extra,
	},
});
const automaticBackend =
	(mode: string, log: unknown[] = []) =>
	(operation: string, input: unknown) => {
		if (operation === "get-state")
			return {
				...state,
				settings: { ...state.settings, automaticMemes: mode },
			};
		if (operation === "auto-meme") {
			log.push(input);
			return { status: "meme", meme: generated("custom:auto", ["auto"]) };
		}
		return null;
	};

test("automatic memes are off by default: no view read, no request, action stays enabled", async (t) => {
	const f = fixture(t, automaticBackend("off"));
	assert.equal(f.render({ messages: [answered("q1")] }), false);
	await settle();
	assert.deepEqual(
		f.calls.map((call) => call.operation),
		["get-state"],
	);
	assert.equal(
		f.refreshes(),
		1,
		"the predicate is re-run once settings are known",
	);
	assert.equal(f.render({ messages: [answered("q1")] }), false);
	await settle();
	assert.equal(f.reads(), 0, "off: the session view is never read");
	assert.equal(f.surfaces.length, 0);
	assert.ok(
		!f.calls.some((call) => call.operation === "auto-meme"),
		"off: nothing is sent",
	);
});

test("an automatic meme appears only after an answer, folded and dismissible", async (t) => {
	const sent: unknown[] = [];
	const f = fixture(t, automaticBackend("every", sent));
	f.render({ input: { type: "text" } });
	await settle();

	// A pending question, even revealed, has no answer yet: nothing.
	f.render({ input: question });
	// An unrevealed next question on screen: the reveal rule holds nothing back early.
	f.render({
		input: { ...question, revealed: false },
		messages: [answered("q1")],
	});
	await settle();
	assert.deepEqual(sent, []);
	assert.equal(f.surfaces.length, 0);

	f.render({ input: { type: "text" }, messages: [answered("q1")] });
	await settle();
	assert.deepEqual(sent, [
		{
			key: "s:q1",
			prompt: "Who backed CUDA?",
			context: "Answer options shown to the learner: Jensen Huang | Lisa Su",
			wrong: false,
		},
	]);
	const surface = f.surfaces[0]!;
	assert.equal(
		surface.container.querySelector("[data-plugin-initial-focus]"),
		null,
		"an automatic meme takes no focus",
	);
	const fold = surface.container.querySelector(
		".meme-plugin-fold",
	) as HTMLElement;
	assert.equal(fold.hidden, true, "collapsed by default");
	assert.equal(
		fold.querySelector(".meme-plugin-line")!.textContent,
		"auto",
		"the meme is ready behind the fold",
	);
	(f.button("Show meme").props.onClick as () => void)();
	assert.equal(fold.hidden, false);
	assert.equal(f.button("Hide meme").props.label, "Hide meme");
	(f.button("Dismiss").props.onClick as () => void)();
	assert.equal(surface.signal.signal.aborted, true);
	assert.equal(surface.container.children.length, 0);

	// Same question again (later renders): never a second automatic meme.
	f.render({ input: { type: "text" }, messages: [answered("q1")] });
	f.appEvent("turn-settled");
	await settle();
	f.render({ input: { type: "text" }, messages: [answered("q1")] });
	await settle();
	assert.equal(sent.length, 1);
	assert.equal(f.surfaces.length, 1);
});

test("automatic memes skip old answers, dismissed questions and an open meme", async (t) => {
	const sent: unknown[] = [];
	const f = fixture(t, automaticBackend("wrong", sent));
	f.render({});
	await settle();
	// Answered before this window started: history, not a fresh answer.
	f.render({ messages: [answered("old", {}, "2020-01-01T00:00:00.000Z")] });
	f.render({ messages: [answered("gone", { dismissed: true })] });
	await settle();
	assert.deepEqual(sent, []);

	void f.press(question);
	f.render({ messages: [answered("q2", { correct: false })] });
	await settle();
	assert.deepEqual(sent, [], "the learner already has a meme open");

	f.surfaces[0]!.signal.abort();
	f.surfaces[0]!.cleanup?.();
	f.render({ messages: [answered("q3", { correct: false })] });
	await settle();
	assert.deepEqual(
		(sent as { key: string; wrong: boolean }[]).map((entry) => [
			entry.key,
			entry.wrong,
		]),
		[["s:q3", true]],
		"the graded verdict travels; the backend applies the frequency",
	);
});

test("settings say when today's automatic budget is used up", async (t) => {
	const f = fixture(t, () => ({
		...state,
		automatic: { used: 10, perDay: 10 },
	}));
	const container = f.document.createElement("div");
	f.mountSettings(container);
	await settle();
	assert.match(
		container.textContent!,
		/automatic memes are used up.*Meme this still works/,
	);
});

// #38 chat-triggered memes: asked when the question appears, never the answer key.
const pending = {
	type: "answer",
	revealed: false,
	question: {
		question: "Who backed CUDA?",
		options: [
			{ label: "Jensen Huang", value: "a" },
			{ label: "Lisa Su", value: "b" },
		],
		correctIndices: [0],
		occurrence: {
			messageId: "m1",
			contentIndex: 0,
			toolCallId: "q1",
			toolName: "quiz",
		},
	},
};

test("#38 asked trigger: a pending question sends Hint/Think input only, never the answer key", async (t) => {
	const sent: unknown[] = [];
	const f = fixture(t, automaticBackend("asked", sent));
	f.render({});
	await settle();
	f.render({ input: pending });
	await settle();
	assert.deepEqual(sent, [
		{
			key: "s:q1",
			asked: true,
			prompt: "Who backed CUDA?",
			context: "Answer options the learner will see: Jensen Huang | Lisa Su",
			options: ["Jensen Huang", "Lisa Su"],
		},
	]);
	assert.ok(
		!JSON.stringify(sent).includes("correct"),
		"the answer key never leaves the page",
	);
	assert.equal(f.surfaces.length, 1);
	const fold = f.surfaces[0]!.container.querySelector(
		".meme-plugin-fold",
	) as HTMLElement;
	assert.equal(fold.hidden, true, "folded, as for every automatic meme");
});

test("#38 asked trigger: one automatic meme per question, and never once revealed", async (t) => {
	const sent: unknown[] = [];
	const f = fixture(t, automaticBackend("asked", sent));
	f.render({});
	await settle();
	f.render({ input: pending });
	f.render({ input: pending });
	await settle();
	assert.equal(
		sent.length,
		1,
		"repeat renders of the same question: one request",
	);
	// Once the learner answers, the reveal trigger is off: no asked request either.
	f.render({
		input: { ...pending, revealed: true },
		messages: [answered("q1")],
	});
	f.render({ input: { type: "text" } });
	await settle();
	assert.equal(sent.length, 1);
});

test("automatic Shuffle watches both moments: the asked check, then the reveal of the same question", async (t) => {
	const sent: { key: string; asked?: boolean }[] = [];
	const base = automaticBackend("shuffle", sent);
	// The backend says this question's trigger is the reveal: the asked check gets "off".
	const f = fixture(t, (operation, input) =>
		operation === "auto-meme" && (input as { asked?: boolean }).asked
			? (sent.push(input as { key: string }), { status: "off" })
			: base(operation, input),
	);
	f.render({});
	await settle();
	f.render({ input: pending });
	f.render({ input: pending });
	await settle();
	f.render({
		input: { ...pending, revealed: true },
		messages: [answered("q1")],
	});
	await settle();
	assert.deepEqual(
		sent.map((entry) => [entry.key, entry.asked === true]),
		[
			["s:q1", true],
			["s:q1", false],
		],
		"one asked check and one reveal check for the same question",
	);
	assert.equal(f.surfaces.length, 1, "the reveal meme opens");
});

test("#38 asked trigger: only the setting's own trigger, and only on a pending question", async (t) => {
	const sent: unknown[] = [];
	const reveal = fixture(t, automaticBackend("every", sent));
	reveal.render({});
	await settle();
	reveal.render({ input: pending });
	await settle();
	assert.deepEqual(sent, [], "reveal trigger ignores a pending question");

	const asking = fixture(t, automaticBackend("asked", sent));
	asking.render({});
	await settle();
	asking.render({ input: { type: "text" } });
	asking.render({ input: { ...pending, revealed: true } });
	await settle();
	assert.deepEqual(sent, [], "no pending question, no request");
});

test("#38 settings: Automatic memes lists the reveal and asked triggers, off by default", async (t) => {
	const f = fixture(t, () => state);
	const container = f.document.createElement("div");
	f.mountSettings(container);
	await settle();
	const rows = (
		f.widgets.find((entry) => entry.kind === "rows")!
			.props as unknown as PluginSettingsSchema
	).rows;
	const row = rows.find((entry) => entry.key === "automaticMemes")!;
	assert.equal(row.type, "dropdown");
	assert.equal(row.value, "off");
	assert.deepEqual(
		row.type === "dropdown" ? row.options.map((option) => option.value) : [],
		["off", "every", "nth", "wrong", "asked", "asked-nth", "shuffle"],
	);
	const options = (key: string) => {
		const found = rows.find((entry) => entry.key === key)!;
		return found.type === "dropdown"
			? found.options.map((option) => option.value)
			: [];
	};
	assert.deepEqual(options("teacherMemes"), [
		"off",
		"teacher",
		"wrong",
		"shuffle",
	]);
	assert.deepEqual(options("tone"), [
		"none",
		"deadpan",
		"absurd",
		"sarcastic",
		"self-deprecating",
		"playful",
		"shuffle",
	]);
});

// #58: the surface never navigates the learner away. No links, new tabs or window
// opens in the plugin's own frontend code (images are never wrapped in a link).
test("surface code has no links, new tabs or window opens (#58)", async () => {
	const { readFileSync } = await import("node:fs");
	for (const file of ["../src/main.ts", "../src/render.ts"]) {
		const source = readFileSync(new URL(file, import.meta.url), "utf8");
		assert.doesNotMatch(source, /createElement\(\s*["']a["']/, file);
		assert.doesNotMatch(source, /\bhref\b/, file);
		assert.doesNotMatch(
			source,
			/window\.open|openExternal|target\s*=\s*["']_blank/,
			file,
		);
	}
});

test("#70 settings: Meme sources rows, the own-memes slider only with both and own memes", async (t) => {
	let current = state;
	const f = fixture(t, (operation, input) => {
		if (operation === "save-settings")
			current = {
				...current,
				settings: { ...current.settings, ...(input as object) },
			};
		return current;
	});
	const container = f.document.createElement("div");
	f.mountSettings(container);
	await settle();
	const rows = () =>
		(
			f.widgets.find((entry) => entry.kind === "rows")!
				.props as unknown as PluginSettingsSchema
		).rows;
	const keys = () => rows().map((row) => row.key);
	const sources = () => rows().find((row) => row.key === "memeSources")!;

	assert.deepEqual(
		(sources() as { options: { label: string }[] }).options.map(
			(option) => option.label,
		),
		["Built-in and my own", "Only built-in", "Only my own"],
	);
	assert.deepEqual(keys().slice(-4), [
		"memeSources",
		"ownMemesShare",
		"customFolder",
		"imageBaseUrl",
	]);
	assert.match(
		(sources() as { description: string }).description,
		/Built-in: 209 memes, .* Your own: 1, in \/plugins\/meme-plugin\/data\./,
	);

	await (
		sources() as unknown as { onChange: (value: string) => Promise<void> }
	).onChange("builtin");
	assert.equal(keys().includes("ownMemesShare"), false);
	assert.match(
		(sources() as { description: string }).description,
		/Your own memes are not used\./,
	);

	await (
		sources() as unknown as { onChange: (value: string) => Promise<void> }
	).onChange("both");
	assert.equal(keys().includes("ownMemesShare"), true);

	current = { ...current, pool: { ...current.pool, custom: 0 } };
	await (
		sources() as unknown as { onChange: (value: string) => Promise<void> }
	).onChange("both");
	assert.equal(keys().includes("ownMemesShare"), false);
	assert.match(
		(sources() as { description: string }).description,
		/No own memes found yet\. Add them to \/plugins\/meme-plugin\/data \(see README\)\./,
	);

	await (
		sources() as unknown as { onChange: (value: string) => Promise<void> }
	).onChange("own");
	assert.match(
		(sources() as { description: string }).description,
		/With no own memes, the built-in memes are used\./,
	);
});

test("#72 settings: the search provider lists System default's engine only in its label", async (t) => {
	const labels = async (current: PluginState) => {
		const f = fixture(t, () => current);
		const container = f.document.createElement("div");
		f.mountSettings(container);
		await settle();
		const rows = (
			f.widgets.find((entry) => entry.kind === "rows")!
				.props as unknown as PluginSettingsSchema
		).rows;
		const row = rows.find((entry) => entry.key === "searchProvider")!;
		return row.type === "dropdown"
			? row.options.map((option) => option.label)
			: [];
	};
	const withKey = { ...state, searchKeyFound: true };
	assert.deepEqual(
		await labels({
			...withKey,
			settings: { ...state.settings, searchProvider: "system" },
		}),
		["System default (Tavily)", "None"],
	);
	const noKey = { ...state, searchKeyFound: false };
	assert.deepEqual(
		await labels({
			...noKey,
			settings: { ...state.settings, searchProvider: "system" },
		}),
		["System default (no search engine set up)", "Tavily"],
	);
	// A stored hidden option stays listed, so the dropdown shows the real value.
	assert.deepEqual(
		await labels({
			...withKey,
			settings: { ...state.settings, searchProvider: "tavily" },
		}),
		["System default (Tavily)", "None", "Tavily"],
	);
	assert.deepEqual(
		await labels({
			...noKey,
			settings: { ...state.settings, searchProvider: "none" },
		}),
		["System default (no search engine set up)", "Tavily", "None"],
	);
});
