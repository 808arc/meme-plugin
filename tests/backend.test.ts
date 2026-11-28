import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { type TestContext, test } from "node:test";
import type {
	PluginBackendContext,
	PluginInferenceRequest,
} from "learnharness-plugin-api";
import { activate, type BackendOptions } from "../src/backend.ts";
import {
	BUTTONLESS,
	CHAT_MEMES,
	FACT_CHECK,
	TEACHER_TOOL,
} from "../src/config.ts";
import {
	defaultBoxes,
	imgflipMemes,
	loadCustomMemes,
	memegenMemes,
} from "../src/library.ts";
import {
	conceptKey,
	GENERATED_FILE,
	readRating,
	writeGenerated,
} from "../src/reuse.ts";
import { concreteAutomatic } from "../src/shuffle.ts";
import { captionRequest } from "../src/prompts.ts";
import type {
	AutomaticResult,
	GeneratedMeme,
	MemeExport,
	MemeImage,
	PluginState,
} from "../src/types.ts";

const cheap = { provider: "fixture", id: "cheap-model" };
const other = { provider: "fixture", id: "other-model" };
/** Plugin calls ask for thinking "off" when the model offers it (fixtures do). */
const quiet = (model: object) => ({ ...model, thinkingLevel: "off" });
const PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
	"base64",
);

const custom = [
	{
		id: "proud-speech",
		name: "Proud speech",
		image: "proud.png",
		caption: [
			"She fixed the printer is what she did. And on this floor, Dana is a legend!",
		],
	},
	{
		id: "two-panel",
		name: "Two panel",
		caption: ["manual backups", "automatic backups"],
	},
];
/** Default replies of the caption step, per meme: one line per box and the fact. */
const captions: Record<string, { lines: string[]; fact: string }> = {
	"Proud speech": {
		lines: ["Jensen Huang backed CUDA. Legend!"],
		fact: "Jensen Huang backed CUDA.",
	},
	"Two panel": {
		lines: ["CPU-only math", "CUDA"],
		fact: "CUDA moved math to GPUs.",
	},
};

type Reply = { text?: string; stopReason?: string; errorMessage?: string };
function fixture(
	t: TestContext,
	options: {
		memes?: unknown;
		cheapSlot?: boolean;
		/** Levels every catalogue model supports (default: "off" only). */
		levels?: string[];
		/** The host's thinking level for the cheap slot. */
		cheapThinking?: string;
		reply?: (
			request: PluginInferenceRequest,
			call: number,
		) => Reply | Promise<Reply>;
	} = {},
) {
	const dataDirectory = fs.mkdtempSync(
		path.join(os.tmpdir(), "meme-plugin-test-"),
	);
	t.after(() => fs.rmSync(dataDirectory, { recursive: true, force: true }));
	if (options.memes !== null) {
		fs.writeFileSync(
			path.join(dataDirectory, "custom-memes.json"),
			JSON.stringify(options.memes ?? custom),
		);
		fs.mkdirSync(path.join(dataDirectory, "custom-images"));
		fs.writeFileSync(
			path.join(dataDirectory, "custom-images", "proud.png"),
			PNG,
		);
	}
	const requests: PluginInferenceRequest[] = [];
	const emitted: { topic: string; data: unknown }[] = [];
	const memeOf = (request: PluginInferenceRequest) =>
		/^Meme: (.+)$/m.exec(String(request.context.messages[0]!.content))![1]!;
	const start = (backend: BackendOptions = {}) => {
		const controller = new AbortController();
		const handlers = new Map<string, (input: unknown) => unknown>();
		const registered: { create(context: unknown): unknown[] }[] = [];
		const ctx = {
			manifest: {
				apiVersion: 1,
				id: "meme-plugin",
				name: "Meme plugin",
				version: "0.1.0",
				minAppVersion: "0.6.0",
			},
			directory: dataDirectory,
			dataDirectory,
			signal: controller.signal,
			cleanup() {},
			events: {
				on: () => () => {},
				emit(topic: string, data?: unknown) {
					emitted.push({ topic, data });
				},
			},
			registerInstructions() {
				return () => {};
			},
			registerTools(contribution: { create(context: unknown): unknown[] }) {
				registered.push(contribution);
				return () => {
					registered.splice(registered.indexOf(contribution), 1);
				};
			},
			handle(name: string, handler: (input: unknown) => unknown) {
				handlers.set(name, handler);
				return () => {
					handlers.delete(name);
				};
			},
			inference: {
				async catalog() {
					return {
						models: [cheap, other].map((model) => ({
							...model,
							name: model.id,
							supportedLevels: options.levels ?? ["off"],
						})),
						slots: {
							strong: null,
							cheap:
								options.cheapSlot === false
									? null
									: { model: cheap, thinkingLevel: options.cheapThinking },
							vision: null,
						},
						defaults: null,
						rolePins: {},
						providers: [],
					};
				},
				async complete(request: PluginInferenceRequest) {
					requests.push(request);
					const scripted = options.reply
						? await options.reply(request, requests.length)
						: {};
					const system = request.context.systemPrompt!;
					const text =
						scripted.text ??
						JSON.stringify(
							system.startsWith("You choose which meme")
								? { choice: 1 }
								: system.startsWith("You check one study fact")
									? { agrees: true }
									: captions[memeOf(request)],
						);
					return {
						role: "assistant",
						content: [
							{ type: "thinking", thinking: "..." },
							{ type: "text", text },
						],
						stopReason: scripted.stopReason ?? "stop",
						...(scripted.errorMessage
							? { errorMessage: scripted.errorMessage }
							: {}),
					};
				},
			},
		} as unknown as PluginBackendContext;
		const dispose = activate(ctx, backend);
		const call = async <T>(name: string, input?: unknown): Promise<T> => {
			const handler = handlers.get(name);
			if (!handler) throw new Error(`No handler: ${name}`);
			return (await handler(input)) as T;
		};
		return { call, dispose, controller, registered };
	};
	return {
		dataDirectory,
		requests,
		emitted,
		start,
		memeOf,
		stored: () =>
			JSON.parse(
				fs.readFileSync(path.join(dataDirectory, "state.json"), "utf8"),
			),
	};
}
// Pins the Answer, no-tone, no-search settings these tests were written against.
const offline = {
	memeSources: "own",
	mode: "answer",
	tone: "none",
	searchProvider: "none",
};

test("generate picks a meme, writes one line per box and starts its cooldown", async (t) => {
	const f = fixture(t, { memes: [custom[0]] });
	const { call } = f.start();
	await call("save-settings", offline);
	const before = Date.now();
	const first = await call<GeneratedMeme>("generate", {
		prompt: "Who backed CUDA?",
		context: "GPU history",
	});
	assert.deepEqual(first.lines, ["Jensen Huang backed CUDA. Legend!"]);
	assert.equal("templateLines" in first, false, "no template step any more");
	assert.deepEqual(first.originalCaption, custom[0]!.caption);
	assert.equal(first.fact, "Jensen Huang backed CUDA.");
	assert.deepEqual(first.concept, {
		prompt: "Who backed CUDA?",
		context: "GPU history",
	});
	assert.deepEqual(
		{ ...first.meme, boxes: undefined },
		{
			id: "custom:proud-speech",
			origin: "custom",
			name: "Proud speech",
			hasImage: true,
			boxes: undefined,
		},
	);
	assert.deepEqual(first.meme.boxes, defaultBoxes(1));

	assert.equal(f.requests.length, 2, "one caption request, one fact check");
	for (const request of f.requests) {
		assert.deepEqual(
			request.model,
			quiet(cheap),
			"no explicit model: the configured cheap slot",
		);
		assert.equal(request.purpose, "user");
		assert.ok(request.signal);
	}
	assert.match(
		String(f.requests[0]!.context.messages[0]!.content),
		/Who backed CUDA\?[\s\S]*GPU history[\s\S]*Meme: Proud speech/,
	);

	const usage = f.stored().usage["custom:proud-speech"];
	assert.equal(usage.uses, 1);
	assert.ok(usage.dueAt >= before + 14 * 86_400_000);
	// Nothing to cache: the next meme costs the same two requests.
	await call<GeneratedMeme>("generate", { prompt: "Who backed CUDA?" });
	assert.equal(f.requests.length, 4);
	assert.equal(f.stored().usage["custom:proud-speech"].uses, 2);
	assert.equal((await call<PluginState>("get-state")).pool.coolingDown, 1);
});

test("memes rotate: a used meme is skipped while another is eligible", async (t) => {
	const f = fixture(t);
	const { call } = f.start();
	await call("save-settings", offline);
	const first = await call<GeneratedMeme>("generate", {
		prompt: "What is CUDA?",
	});
	const second = await call<GeneratedMeme>("generate", {
		prompt: "What is CUDA?",
	});
	assert.notEqual(first.meme.id, second.meme.id);
	assert.deepEqual(
		new Set([first.meme.id, second.meme.id]),
		new Set(["custom:proud-speech", "custom:two-panel"]),
	);
	// Both cooling down: the one due soonest (the first used) comes back, unless excluded.
	assert.equal(
		(
			await call<GeneratedMeme>("generate", {
				prompt: "What is CUDA?",
				excludeMemeId: first.meme.id,
			})
		).meme.id,
		second.meme.id,
	);
	await call("reset-usage");
	assert.deepEqual(f.stored().usage, {});
	assert.equal((await call<PluginState>("get-state")).pool.coolingDown, 0);
});

test("the model picks a fitting meme among those not cooling down, and the joke is asked for", async (t) => {
	const f = fixture(t, {
		reply: (request) => {
			if (!request.context.systemPrompt!.startsWith("You choose which meme"))
				return {};
			const listed = String(request.context.messages[0]!.content)
				.split("\n")
				.filter((line) => /^\d+\. /.test(line));
			const choice = listed.findIndex((line) => line.includes("Two panel")) + 1;
			return { text: JSON.stringify({ choice }) };
		},
	});
	const { call } = f.start();
	await call("save-settings", offline);
	const first = await call<GeneratedMeme>("generate", {
		prompt: "What is CUDA?",
	});
	assert.equal(first.meme.id, "custom:two-panel", "the model's choice is used");
	const pick = f.requests[0]!;
	assert.match(pick.context.systemPrompt!, /"choice"/);
	assert.match(
		String(pick.context.messages[0]!.content),
		/Proud speech: She fixed the printer/,
	);
	assert.match(pick.context.systemPrompt!, /joke structure/);
	assert.match(f.requests[1]!.context.systemPrompt!, /funny/);
	assert.match(f.requests[1]!.context.systemPrompt!, /Tight copy/);

	// The meme cooling down is filtered out before the model sees the list: nothing to pick.
	const second = await call<GeneratedMeme>("generate", {
		prompt: "What is CUDA?",
	});
	assert.equal(second.meme.id, "custom:proud-speech");
	assert.equal(
		f.requests.filter((r) => r.context.systemPrompt!.startsWith("You choose"))
			.length,
		1,
	);
});

test("an unusable pick falls back to a random meme that is not cooling down", async (t) => {
	const f = fixture(t, {
		reply: (request) =>
			request.context.systemPrompt!.startsWith("You choose")
				? { text: '{"choice": 9}' }
				: {},
	});
	const { call } = f.start();
	await call("save-settings", offline);
	const meme = await call<GeneratedMeme>("generate", {
		prompt: "What is CUDA?",
	});
	assert.ok(["custom:proud-speech", "custom:two-panel"].includes(meme.meme.id));
	assert.equal(
		f.requests.filter((r) => r.context.systemPrompt!.startsWith("You choose"))
			.length,
		2,
		"one correction, then the fallback",
	);
});

test("a rejected reply gets one correction, then the meme is abandoned for another", async (t) => {
	// Two lines for a one-box meme: rejected with the reason, then corrected.
	const tooMany = JSON.stringify({ lines: ["a", "b"], fact: "f" });
	const corrected = fixture(t, {
		memes: [custom[0]],
		reply: (request, call) => (call === 1 ? { text: tooMany } : {}),
	});
	const first = corrected.start();
	await first.call("save-settings", offline);
	await first.call<GeneratedMeme>("generate", { prompt: "Who backed CUDA?" });
	assert.equal(corrected.requests.length, 3, "caption, correction, fact check");
	const retry = corrected.requests[1]!.context.messages;
	assert.equal(retry.length, 3, "the correction continues the same exchange");
	assert.match(String(retry[2]!.content), /exactly 1 entry, one per text box/);

	// "Proud speech" never yields a usable caption: the plugin moves on to the other meme.
	const stubborn = fixture(t, {
		reply: (request) =>
			request.context.systemPrompt!.startsWith("You write the text") &&
			stubborn.memeOf(request) === "Proud speech"
				? { text: "I cannot do that." }
				: {},
	});
	const second = stubborn.start();
	await second.call("save-settings", offline);
	for (let round = 0; round < 3; round++)
		assert.equal(
			(
				await second.call<GeneratedMeme>("generate", {
					prompt: "What is CUDA?",
				})
			).meme.id,
			"custom:two-panel",
		);
	assert.equal(
		stubborn.stored().usage["custom:proud-speech"],
		undefined,
		"a meme that was never shown does not cool down",
	);

	const hopeless = fixture(t, {
		memes: [custom[0]],
		reply: () => ({ text: "no json" }),
	});
	const third = hopeless.start();
	await third.call("save-settings", offline);
	await assert.rejects(
		third.call("generate", { prompt: "What is CUDA?" }),
		/did not produce a usable meme caption/,
	);
	assert.equal(hopeless.requests.length, 2);
});

test("a fact that disagrees with the question is regenerated, then shown", async (t) => {
	let checks = 0;
	const f = fixture(t, {
		memes: [custom[0]],
		reply: (request) => {
			if (!request.context.systemPrompt!.startsWith("You check one study fact"))
				return {};
			checks++;
			return { text: JSON.stringify({ agrees: checks > 1 }) };
		},
	});
	const { call } = f.start();
	await call("save-settings", offline);
	const meme = await call<GeneratedMeme>("generate", {
		prompt: "Who backed CUDA?",
	});
	assert.equal(meme.fact, "Jensen Huang backed CUDA.");
	const fills = f.requests.filter((request) =>
		request.context.systemPrompt!.startsWith("You write the text"),
	);
	assert.equal(fills.length, 2);
	assert.match(
		String(fills[1]!.context.messages[0]!.content),
		/does not agree/,
	);
});

test("the caption prompt asks for the correct option's text verbatim when the answer key is known", () => {
	const meme = { name: "Proud speech", caption: ["a"] };
	const keyed = captionRequest({
		meme,
		concept: {
			prompt: "Who backed CUDA?",
			answer: { correct: ["Jensen Huang"], others: ["Lisa Su"] },
		},
	});
	assert.match(keyed.user, /The correct answer is: Jensen Huang\./);
	assert.match(keyed.user, /verbatim, exactly as written here/);
	const bare = captionRequest({
		meme,
		concept: { prompt: "Who backed CUDA?" },
	});
	assert.doesNotMatch(bare.user, /verbatim/);
});

test("a fact check that runs past its time budget counts as disagreeing: no meme is shown", async (t) => {
	const f = fixture(t, {
		memes: [custom[0]],
		reply: async (request) => {
			if (!request.context.systemPrompt!.startsWith("You check one study fact"))
				return {};
			// Slow: answers only after its signal is aborted, and says "agrees".
			await new Promise((resolve) =>
				request.signal?.addEventListener("abort", resolve, { once: true }),
			);
			return { text: '{"agrees": true}' };
		},
	});
	const { call } = f.start({ checkTimeoutMs: 20 });
	await call("save-settings", offline);
	// No answer key, so the model check decides.
	await assert.rejects(call("generate", { prompt: "Who backed CUDA?" }), {
		message: FACT_CHECK.UNRELIABLE_MESSAGE,
	});
	const checks = f.requests.filter((request) =>
		request.context.systemPrompt!.startsWith("You check one study fact"),
	);
	assert.equal(checks.length, FACT_CHECK.MAX_FACT_ATTEMPTS);
	assert.deepEqual(f.stored().usage, {});
});

test("when no caption agrees, no meme is shown and nothing is used up", async (t) => {
	const f = fixture(t, {
		memes: [custom[0]],
		reply: (request) =>
			request.context.systemPrompt!.startsWith("You check one study fact")
				? { text: '{"agrees": false}' }
				: {},
	});
	const { call } = f.start();
	await call("save-settings", offline);
	await assert.rejects(call("generate", { prompt: "Who backed CUDA?" }), {
		message: FACT_CHECK.UNRELIABLE_MESSAGE,
	});
	const fills = f.requests.filter((request) =>
		request.context.systemPrompt!.startsWith("You write the text"),
	);
	assert.equal(fills.length, FACT_CHECK.MAX_FACT_ATTEMPTS);
	assert.deepEqual(f.stored().usage, {});
});

test("a question whose answer key is known is checked without a model call when the fact names it", async (t) => {
	const f = fixture(t, { memes: [custom[0]] });
	const { call } = f.start();
	await call("save-settings", offline);
	const meme = await call<GeneratedMeme>("generate", {
		prompt: "Who backed CUDA?",
		answer: { correct: ["Jensen Huang"], others: ["Lisa Su"] },
	});
	assert.equal(meme.concept.answer?.correct[0], "Jensen Huang");
	assert.equal(
		f.requests.filter((request) =>
			request.context.systemPrompt!.startsWith("You check one study fact"),
		).length,
		0,
	);
});

test("model selection is explicit and failures are reported, not hidden", async (t) => {
	const none = fixture(t, { cheapSlot: false });
	const a = none.start();
	await a.call("save-settings", offline);
	await assert.rejects(a.call("generate", { prompt: "x" }), /Choose a model/);
	await a.call("save-settings", { model: other });
	await a.call<GeneratedMeme>("generate", { prompt: "x" });
	assert.deepEqual(none.requests[0]!.model, quiet(other));
	await a.call("save-settings", { model: { provider: "fixture", id: "gone" } });
	const sent = none.requests.length;
	await assert.rejects(a.call("generate", { prompt: "x" }), /not available/);
	assert.equal(
		none.requests.length,
		sent,
		"no request is sent to an unavailable model",
	);

	const failing = fixture(t, {
		reply: () => ({ stopReason: "error", errorMessage: "quota exceeded" }),
	});
	const b = failing.start();
	await b.call("save-settings", offline);
	await assert.rejects(b.call("generate", { prompt: "x" }), /quota exceeded/);
	assert.deepEqual(failing.stored().usage, {});

	const empty = fixture(t, { memes: null });
	const c = empty.start();
	await c.call("save-settings", offline);
	// #70: "own" with no own memes falls back to the built-in catalogue, so the pool
	// is not empty while the catalogue is there.
	await assert.rejects(
		c.call("generate", { prompt: "x" }),
		(error: Error) => !/pool is empty/.test(error.message),
	);
	await assert.rejects(c.call("generate", { prompt: "  " }), /no question/);
	await assert.rejects(
		c.call("generate", { prompt: "x".repeat(5000) }),
		/too long/,
	);
	await assert.rejects(c.call("generate", "x"), /operation input object/);
});

test("the learner's request cancels a running meme; automatic memes give way", async (t) => {
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	// A slow model that stops as soon as its request is cancelled.
	const f = fixture(t, {
		memes: [custom[0]],
		reply: (request) =>
			new Promise<Reply>((resolve) => {
				if (request.signal?.aborted) return resolve({ stopReason: "aborted" });
				request.signal?.addEventListener("abort", () =>
					resolve({ stopReason: "aborted" }),
				);
				gate.then(() => resolve({}));
			}),
	});
	const { call } = f.start();
	await call("save-settings", { ...offline, automaticMemes: "every" });
	const first = call<GeneratedMeme>("generate", {
		prompt: "x",
		requestId: "a",
	});
	await new Promise((resolve) => setImmediate(resolve));
	// An automatic meme never interrupts: it is refused while one is made.
	await assert.rejects(
		call("auto-meme", { key: "k", prompt: "x" }),
		/already being made/,
	);
	// "Another meme" or "Try again": the running meme is cancelled, this one runs.
	const second = call<GeneratedMeme>("generate", {
		prompt: "y",
		requestId: "b",
	});
	await assert.rejects(first, /cancelled/);
	release();
	assert.equal((await second).meme.id, "custom:proud-speech");

	// Closing the window cancels its own request only.
	let hold!: () => void;
	const stuck = new Promise<void>((resolve) => {
		hold = resolve;
	});
	t.after(() => hold());
	const g = fixture(t, {
		memes: [custom[0]],
		reply: (request) =>
			new Promise<Reply>((resolve) => {
				request.signal?.addEventListener("abort", () =>
					resolve({ stopReason: "aborted" }),
				);
				stuck.then(() => resolve({}));
			}),
	});
	const other = g.start();
	await other.call("save-settings", offline);
	const closing = other.call("generate", { prompt: "x", requestId: "c" });
	await new Promise((resolve) => setImmediate(resolve));
	await other.call("cancel", { requestId: "someone-else" });
	await other.call("cancel", { requestId: "c" });
	await assert.rejects(closing, /cancelled/);
	assert.deepEqual(g.stored().usage, {}, "a cancelled meme uses nothing up");
});

test("settings are validated, persisted and survive a restart", async (t) => {
	const f = fixture(t);
	const first = f.start();
	const initial = await first.call<PluginState>("get-state");
	assert.deepEqual(initial.settings, {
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
		searchProvider: "system",
		mode: "shuffle",
		tone: "shuffle",
		teacherMemes: "shuffle",
		automaticMemes: "shuffle",
		thinkingMemes: true,
	});
	assert.equal(initial.customFolder, f.dataDirectory);
	for (const [patch, error] of [
		[{ ownMemesShare: 101 }, /ownMemesShare/],
		[{ rejectCooldownDays: -1 }, /rejectCooldownDays/],
		[{ customFolder: "relative/memes" }, /absolute path/],
		[{ customFolder: 3 }, /customFolder must be text/],
	] as const)
		await assert.rejects(first.call("save-settings", patch), error);
	assert.equal(
		initial.pool.memegen,
		memegenMemes("").length + imgflipMemes().length,
	);
	assert.equal(initial.pool.custom, 2);
	await assert.rejects(
		first.call("save-settings", { cooldownDays: -1 }),
		/cooldownDays/,
	);
	await assert.rejects(
		first.call("save-settings", { cooldownGrowth: 0.5 }),
		/cooldownGrowth/,
	);
	await assert.rejects(
		first.call("save-settings", { imageBaseUrl: "ftp://x" }),
		/http/,
	);
	await assert.rejects(
		first.call("save-settings", { mode: "reflect" }),
		/mode must be one of answer, hint, think/,
	);
	await assert.rejects(
		first.call("save-settings", { surprise: true }),
		/Unknown setting/,
	);
	await assert.rejects(
		first.call("save-settings", { webSearch: false, model: "x" }),
		/model/,
	);
	assert.equal(
		(await first.call<PluginState>("get-state")).settings.webSearch,
		true,
		"a rejected patch changes nothing",
	);
	const saved = await first.call<PluginState>("save-settings", {
		cooldownDays: 3,
		imageBaseUrl: " http://localhost:5000/ ",
		memeSources: "own",
	});
	assert.equal(saved.settings.imageBaseUrl, "http://localhost:5000");
	assert.ok(saved.pool.memegen > 150, "the built-in count ignores the choice");
	first.dispose();
	await assert.rejects(first.call("get-state"), /No handler/);

	const second = f.start();
	assert.deepEqual(
		(await second.call<PluginState>("get-state")).settings,
		saved.settings,
	);
	second.controller.abort();
	await assert.rejects(second.call("get-state"), /disabled/);

	// A newer data format is refused rather than rewritten.
	fs.writeFileSync(
		path.join(f.dataDirectory, "state.json"),
		JSON.stringify({ version: 2, settings: {} }),
	);
	assert.throws(() => f.start(), /format 2/);
	assert.equal(f.stored().version, 2);
});

test("images are served from plugin data and checked by content", async (t) => {
	const f = fixture(t, {
		memes: [
			...custom,
			{ id: "fake", name: "Fake", image: "fake.png", caption: ["x"] },
		],
	});
	fs.writeFileSync(
		path.join(f.dataDirectory, "custom-images", "fake.png"),
		"<svg onload=alert(1)>",
	);
	const { call } = f.start();
	assert.deepEqual(
		await call<MemeImage>("get-image", { id: "custom:proud-speech" }),
		{ mimeType: "image/png", data: PNG.toString("base64") },
	);
	assert.equal(
		await call("get-image", { id: "custom:two-panel" }),
		null,
		"a meme without an image is text only",
	);
	await assert.rejects(
		call("get-image", { id: "custom:fake" }),
		/not a PNG, JPEG, GIF or WebP/,
	);
	await assert.rejects(
		call("get-image", { id: "custom:../state" }),
		/Unknown meme/,
	);
	await call("save-settings", { imageBaseUrl: "" });
	assert.equal(
		await call("get-image", { id: "memegen:drake" }),
		null,
		"no image server: nothing is fetched",
	);
});

test("catalogue memes are drawn by the image server; failures fall back to the blank image", async (t) => {
	const paths: string[] = [];
	const RENDERED = Buffer.concat([PNG, Buffer.from("rendered")]);
	let renderFails = false;
	const server = http.createServer((request, response) => {
		paths.push(request.url!);
		if (
			request.url === "/images/drake/CPU--only_math/CUDA~q.png" &&
			!renderFails
		) {
			response.writeHead(200, { "content-type": "image/png" });
			response.end(RENDERED);
		} else if (request.url === "/images/drake.jpg") {
			response.writeHead(200, { "content-type": "image/png" });
			response.end(PNG);
		} else {
			response.writeHead(404);
			response.end();
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => server.close());
	const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	const f = fixture(t);
	const { call } = f.start();
	await call("save-settings", { imageBaseUrl: base });
	const rendered = await call<MemeImage>("get-image", {
		id: "memegen:drake",
		lines: ["CPU-only math", "CUDA?"],
	});
	assert.deepEqual(rendered, {
		mimeType: "image/png",
		data: RENDERED.toString("base64"),
		rendered: true,
	});
	assert.deepEqual(paths, ["/images/drake/CPU--only_math/CUDA~q.png"]);

	// No lines, a wrong line count, or a custom meme: the blank image, nothing drawn remotely.
	paths.length = 0;
	const blank = { mimeType: "image/png", data: PNG.toString("base64") };
	assert.deepEqual(
		await call<MemeImage>("get-image", { id: "memegen:drake" }),
		blank,
	);
	assert.deepEqual(
		await call<MemeImage>("get-image", { id: "memegen:drake", lines: ["one"] }),
		blank,
	);
	assert.deepEqual(
		await call<MemeImage>("get-image", { id: "memegen:drake", lines: "x" }),
		blank,
	);
	assert.deepEqual(paths, ["/images/drake.jpg"], "the blank image is cached");
	const own = await call<MemeImage>("get-image", {
		id: "custom:proud-speech",
		lines: ["a"],
	});
	assert.equal(own?.rendered, undefined);
	assert.deepEqual(paths, ["/images/drake.jpg"], "custom memes stay local");

	// The server cannot draw it: the blank image comes back, for the page to caption.
	renderFails = true;
	assert.deepEqual(
		await call<MemeImage>("get-image", {
			id: "memegen:drake",
			lines: ["CPU-only math", "CUDA?"],
		}),
		rendered,
		"a rendered meme already fetched is served from the cache",
	);
	assert.deepEqual(
		await call<MemeImage>("get-image", {
			id: "memegen:drake",
			lines: ["something", "new"],
		}),
		blank,
	);
});

test("the image server starts drawing during generation; get-image reuses that download", async (t) => {
	const paths: string[] = [];
	const server = http.createServer((request, response) => {
		paths.push(request.url!);
		response.writeHead(200, { "content-type": "image/png" });
		response.end(PNG);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => server.close());
	const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	const f = fixture(t, {
		memes: [],
		reply: (request) => {
			const system = request.context.systemPrompt!;
			if (!system.startsWith("You write the text")) return {};
			const boxes = Number(/Write exactly (\d+) line/.exec(system)![1]);
			return {
				text: JSON.stringify({
					lines: Array.from({ length: boxes }, (_, index) => `line ${index}`),
					fact: "A fact.",
				}),
			};
		},
	});
	const { call } = f.start();
	await call("save-settings", { imageBaseUrl: base });
	const meme = await call<GeneratedMeme>("generate", {
		prompt: "What is CUDA?",
	});
	// The pool is random: a memegen or an Imgflip template, both drawn by the image server.
	assert.ok(["memegen", "imgflip"].includes(meme.meme.origin));
	const rendered = (path: string) => path.split("/").length > 3;
	for (let tick = 0; tick < 50 && !paths.some(rendered); tick++)
		await new Promise((resolve) => setTimeout(resolve, 5));
	assert.equal(paths.filter(rendered).length, 1, "drawn during generation");
	const image = await call<MemeImage>("get-image", {
		id: meme.meme.id,
		lines: meme.lines,
	});
	assert.equal(image.rendered, true);
	assert.equal(paths.filter(rendered).length, 1, "not drawn a second time");
});

test("remote images are downloaded once, then served from the cache", async (t) => {
	const paths: string[] = [];
	const server = http.createServer((request, response) => {
		paths.push(request.url!);
		if (request.url === "/images/ok.png") {
			response.writeHead(200, { "content-type": "image/png" });
			response.end(PNG);
		} else if (request.url === "/images/page.png") {
			response.writeHead(200, { "content-type": "image/png" });
			response.end("<html>not an image</html>");
		} else {
			response.writeHead(404);
			response.end();
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => server.close());
	const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/images`;
	const f = fixture(t, {
		memes: ["ok", "page", "missing"].map((id) => ({
			id,
			name: id,
			image: `${base}/${id}.png`,
			caption: ["x"],
		})),
	});
	const { call } = f.start();
	const expected = { mimeType: "image/png", data: PNG.toString("base64") };
	assert.deepEqual(
		await call<MemeImage>("get-image", { id: "custom:ok" }),
		expected,
	);
	assert.deepEqual(
		await call<MemeImage>("get-image", { id: "custom:ok" }),
		expected,
	);
	assert.deepEqual(
		paths,
		["/images/ok.png"],
		"the second read never touches the network",
	);
	assert.equal(
		fs.readdirSync(path.join(f.dataDirectory, "image-cache")).length,
		1,
	);
	// A response that only claims to be an image is neither returned nor cached.
	await assert.rejects(
		call("get-image", { id: "custom:page" }),
		/not a PNG, JPEG, GIF or WebP/,
	);
	await assert.rejects(
		call("get-image", { id: "custom:missing" }),
		/Image request failed \(404\)/,
	);
	assert.equal(
		fs.readdirSync(path.join(f.dataDirectory, "image-cache")).length,
		1,
	);
});

test("the custom library skips bad entries and says why", (t) => {
	const f = fixture(t, {
		memes: [
			custom[0],
			{ id: "Bad Id", name: "x", caption: ["x"] },
			{ id: "escape", name: "x", image: "../state.json", caption: ["x"] },
			{ id: "proud-speech", name: "again", caption: ["x"] },
			{ id: "empty", name: "x", caption: [""] },
			{ id: "boxes", name: "x", caption: ["a", "b"], boxes: [{}] },
			{
				id: "placed",
				name: "Placed",
				image: "https://example.com/a.png",
				source: "https://example.com/about",
				caption: ["a", ""],
				boxes: [
					{
						x: 0.1,
						y: 0.2,
						w: 0.5,
						h: 0.3,
						color: "red; background: url(x)",
						font: "comic",
					},
					{},
				],
			},
		],
	});
	const { memes, problems } = loadCustomMemes(f.dataDirectory);
	assert.deepEqual(
		memes.map((meme) => meme.id),
		["custom:proud-speech", "custom:placed"],
	);
	assert.equal(problems.length, 5);
	assert.match(
		problems.join("\n"),
		/entry 2: "id"[\s\S]*entry 3: "image"[\s\S]*entry 4: duplicate id[\s\S]*entry 5: "caption"[\s\S]*entry 6: "boxes"/,
	);
	const placed = memes[1]!;
	assert.deepEqual(
		{
			x: placed.boxes[0]!.x,
			y: placed.boxes[0]!.y,
			w: placed.boxes[0]!.w,
			h: placed.boxes[0]!.h,
			font: placed.boxes[0]!.font,
			color: placed.boxes[0]!.color,
		},
		{ x: 0.1, y: 0.2, w: 0.5, h: 0.3, font: "comic", color: "white" },
	);

	fs.writeFileSync(
		path.join(f.dataDirectory, "custom-memes.json"),
		"{not json",
	);
	assert.match(loadCustomMemes(f.dataDirectory).problems[0]!, /not valid JSON/);
});

// README "Your own memes", step by step: the documented file, an image beside it.
test("own memes: the README steps work end to end and come before the catalogue", async (t) => {
	const readme = fs.readFileSync(
		new URL("../README.md", import.meta.url),
		"utf8",
	);
	const documented = JSON.parse(
		/### Your own memes[\s\S]*?```json\n([\s\S]*?)```/.exec(readme)![1]!,
	) as Record<string, unknown>[];
	assert.equal(documented.length, 1);
	const entry: Record<string, unknown> = {
		...documented[0],
		caption: [
			"He discovered America is what he did. He was a brave Italian explorer. And in this house, Christopher Columbus is a hero!",
		],
	};
	const name = entry.name as string;
	const f = fixture(t, {
		memes: [entry, { id: "Not OK", name: "x", caption: ["x"] }],
		reply: (request) => {
			// Pick (#4) and fact check (#7) requests name no single meme: fixture defaults.
			if (
				/^You (choose which meme|check one study fact)/.test(
					request.context.systemPrompt!,
				)
			)
				return {};
			const meme = f.memeOf(request);
			if (meme in captions) return {};
			if (meme !== name)
				return { stopReason: "error", errorMessage: `asked about ${meme}` };
			return {
				text: JSON.stringify({
					lines: ["Jensen Huang backed CUDA. Hero!"],
					fact: "Jensen Huang backed CUDA.",
				}),
			};
		},
	});
	const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);
	fs.writeFileSync(
		path.join(f.dataDirectory, "custom-images", entry.image as string),
		jpeg,
	);
	const { call } = f.start();
	await call("save-settings", { mode: "answer" });
	// Settings: built-in and own memes, the bad entry is skipped and listed.
	const state = await call<PluginState>("get-state");
	assert.equal(state.settings.memeSources, "both");
	assert.equal(state.pool.custom, 1);
	assert.ok(state.pool.memegen > 150);
	assert.deepEqual(state.problems.length, 1);
	assert.match(state.problems[0]!, /entry 2: "id"/);

	// About 200 catalogue memes, yet the own meme is picked first.
	const meme = await call<GeneratedMeme>("generate", {
		prompt: "Who backed CUDA?",
	});
	assert.equal(meme.meme.id, "custom:brave-explorer");
	assert.deepEqual(meme.lines, ["Jensen Huang backed CUDA. Hero!"]);
	assert.deepEqual(await call<MemeImage>("get-image", { id: meme.meme.id }), {
		mimeType: "image/jpeg",
		data: jpeg.toString("base64"),
	});

	// A preference, not a filter: while it cools down, the catalogue takes over.
	await assert.rejects(
		call("generate", { prompt: "Who backed CUDA?" }),
		/asked about/,
	);
	assert.notEqual(f.memeOf(f.requests.at(-1)!), name);

	// Edits apply to the next meme, without a restart; a new own meme goes first again.
	fs.writeFileSync(
		path.join(f.dataDirectory, "custom-memes.json"),
		JSON.stringify([entry, custom[1]]),
	);
	const fixed = await call<PluginState>("get-state");
	assert.deepEqual([fixed.pool.custom, fixed.problems], [2, []]);
	assert.equal(
		(await call<GeneratedMeme>("generate", { prompt: "What is CUDA?" })).meme
			.id,
		"custom:two-panel",
	);
});

test("not this one: the rejected meme cools down one step longer and another is shown", async (t) => {
	const f = fixture(t);
	const { call } = f.start();
	await call("save-settings", offline);
	const first = await call<GeneratedMeme>("generate", { prompt: "x" });
	const shown = f.stored().usage[first.meme.id];
	const before = Date.now();
	const next = await call<GeneratedMeme>("generate", {
		prompt: "x",
		rejectMemeId: first.meme.id,
	});
	assert.notEqual(next.meme.id, first.meme.id);
	const rejected = f.stored().usage[first.meme.id];
	assert.equal(rejected.uses, shown.uses + 1, "a rejection counts as a use");
	assert.ok(rejected.dueAt >= before + 28 * 86_400_000);
	assert.equal(f.stored().usage[next.meme.id].uses, 1);
	// Still in the pool: not deleted, back after its cooldown.
	assert.equal((await call<PluginState>("get-state")).pool.custom, 2);

	// Cooldown off: a rejected meme still sits out the minimum after rejecting.
	await call("save-settings", { cooldownDays: 0 });
	const now = Date.now();
	await call<GeneratedMeme>("generate", {
		prompt: "x",
		rejectMemeId: next.meme.id,
	});
	const minimum = f.stored().usage[next.meme.id];
	assert.ok(minimum.dueAt >= now + 86_400_000);
	assert.ok(minimum.dueAt < now + 2 * 86_400_000);

	// An id that is not in the pool records nothing.
	await call("reset-usage");
	await call<GeneratedMeme>("generate", {
		prompt: "x",
		rejectMemeId: "custom:gone",
	});
	assert.equal(f.stored().usage["custom:gone"], undefined);
});

test("own memes can live outside data/: only read, and exported into data/", async (t) => {
	const f = fixture(t, { memes: null });
	const outside = fs.mkdtempSync(path.join(os.tmpdir(), "meme-plugin-own-"));
	t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
	fs.writeFileSync(
		path.join(outside, "custom-memes.json"),
		JSON.stringify(custom),
	);
	fs.mkdirSync(path.join(outside, "custom-images"));
	fs.writeFileSync(path.join(outside, "custom-images", "proud.png"), PNG);
	fs.writeFileSync(path.join(outside, "custom-images", "notes.txt"), "x");
	const listing = () => fs.readdirSync(outside, { recursive: true }).sort();
	const before = listing();

	const { call } = f.start();
	await assert.rejects(call("export-memes"), /no custom memes to export/);
	const missing = await call<PluginState>("save-settings", {
		...offline,
		customFolder: path.join(outside, "nowhere"),
	});
	assert.match(missing.problems[0]!, /Custom memes folder not found/);
	const state = await call<PluginState>("save-settings", {
		customFolder: outside,
	});
	assert.deepEqual(
		[state.pool.custom, state.customFolder, state.problems],
		[2, outside, []],
	);
	assert.deepEqual(
		await call<MemeImage>("get-image", { id: "custom:proud-speech" }),
		{ mimeType: "image/png", data: PNG.toString("base64") },
	);
	await call<GeneratedMeme>("generate", { prompt: "x" });

	const result = await call<MemeExport>("export-memes");
	assert.equal(result.images, 1, "only image files are copied");
	assert.equal(
		path.dirname(result.path),
		path.join(f.dataDirectory, "exports"),
	);
	assert.equal(
		fs.readFileSync(path.join(result.path, "custom-memes.json"), "utf8"),
		JSON.stringify(custom),
	);
	assert.deepEqual(
		fs.readFileSync(path.join(result.path, "custom-images", "proud.png")),
		PNG,
	);
	assert.deepEqual(listing(), before, "the outside folder is never written");
});

test("the bundled catalogue is well formed", () => {
	const memes = memegenMemes("https://api.memegen.link", {
		includeHidden: true,
	});
	assert.ok(memes.length > 150);
	assert.equal(new Set(memes.map((meme) => meme.id)).size, memes.length);
	for (const meme of memes) {
		assert.match(meme.id, /^memegen:[a-z0-9]+(?:-[a-z0-9]+)*$/);
		assert.equal(
			meme.image,
			`https://api.memegen.link/images/${meme.id.slice(8)}.jpg`,
		);
		assert.equal(meme.boxes.length, meme.caption.length);
		assert.ok(meme.caption.some(Boolean));
		for (const box of meme.boxes)
			for (const value of [box.x, box.y, box.w, box.h])
				assert.ok(value >= 0 && value <= 1);
	}
	assert.ok(memegenMemes("").every((meme) => meme.image === ""));
});

test("a repeated concept reuses an earlier meme once the reuse share allows it", async (t) => {
	const f = fixture(t, { memes: [custom[0]] });
	const { call } = f.start();
	await call("save-settings", { ...offline, cooldownDays: 0 });
	const asked = { prompt: "Who   backed CUDA?!" };
	const fresh: GeneratedMeme[] = [];
	for (let index = 0; index < 4; index++)
		fresh.push(await call<GeneratedMeme>("generate", asked));
	assert.ok(fresh.every((meme) => meme.reused === undefined));
	assert.equal(new Set(fresh.map((meme) => meme.generatedId)).size, 4);
	const requestsBefore = f.requests.length;
	const usesBefore = f.stored().usage["custom:proud-speech"].uses;
	// Reuse needs no model: pin one the host does not offer.
	await call("save-settings", {
		model: { provider: "fixture", id: "missing-model" },
	});
	const reused = await call<GeneratedMeme>("generate", {
		prompt: "who backed cuda",
	});
	assert.equal(reused.reused, true);
	assert.equal(f.requests.length, requestsBefore, "no model call for a reuse");
	assert.ok(fresh.some((meme) => meme.generatedId === reused.generatedId));
	assert.deepEqual(reused.lines, fresh[0]!.lines);
	assert.deepEqual(reused.concept, { prompt: "who backed cuda" });
	assert.equal(
		f.stored().usage["custom:proud-speech"].uses,
		usesBefore + 1,
		"a reuse counts as a use",
	);
	// The share is per concept: another question has no history, so it needs the model.
	await assert.rejects(
		call("generate", { prompt: "What is OpenCL?" }),
		/not available/,
	);
	await call("save-settings", { model: null });
	// Asked to replace the meme on screen: a new generation, not the same one.
	const replaced = await call<GeneratedMeme>("generate", {
		...asked,
		excludeMemeId: reused.meme.id,
	});
	assert.equal(replaced.reused, undefined);
	assert.ok(f.requests.length > requestsBefore);
	const store = JSON.parse(
		fs.readFileSync(path.join(f.dataDirectory, "generated-memes.json"), "utf8"),
	);
	const records = Object.values(store.concepts) as {
		fresh: number;
		reused: number;
		memes: unknown[];
	}[];
	assert.equal(records.length, 1);
	assert.equal(records[0]!.reused, 1);
	assert.equal(records[0]!.fresh, 5);
	assert.equal(records[0]!.memes.length, 5);
});

test("generate reports its stages to the requesting window", async (t) => {
	const f = fixture(t, { memes: [custom[0]] });
	const { call } = f.start();
	await call("save-settings", offline);
	const meme = await call<GeneratedMeme>("generate", {
		prompt: "Who backed CUDA?",
		requestId: "r1",
	});
	const stages = () =>
		f.emitted.map((event) => (event.data as { stage: string }).stage);
	assert.deepEqual(stages(), ["reuse", "selecting", "writing", "checking"]);
	assert.equal(meme.rating, null, "a fresh meme is unrated");
	f.emitted.length = 0;
	await call<GeneratedMeme>("generate", { prompt: "Who backed CUDA?" });
	assert.deepEqual(f.emitted, [], "no request id, no stage events");
});

test("rate stores the rating on the generated meme and rejects unknown ids", async (t) => {
	const f = fixture(t, { memes: [custom[0]] });
	const { call } = f.start();
	await call("save-settings", offline);
	const meme = await call<GeneratedMeme>("generate", {
		prompt: "Who backed CUDA?",
	});
	await call("rate", { id: meme.generatedId, rating: "up" });
	assert.equal(readRating(f.dataDirectory, meme.generatedId!), "up");
	await call("rate", { id: meme.generatedId, rating: null });
	assert.equal(readRating(f.dataDirectory, meme.generatedId!), null);
	await assert.rejects(
		call("rate", { id: "nope", rating: "up" }),
		/Unknown meme/,
	);
	await assert.rejects(
		call("rate", { id: meme.generatedId, rating: "meh" }),
		/"up", "down" or null/,
	);
	assert.equal(f.stored().ratings, undefined, "ratings stay out of state.json");
});

type Judge = { safe?: boolean; relevant?: boolean; accurate?: boolean | null };
/** How long the generation's model calls take in webFixture: longer than the search
 * (a judge reply and a local image load), as a real model call is longer than those. */
const GENERATION_LAG_MS = 200;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Waits longer than a generation's model calls, to see what it does after it lost. */
const settle = () => sleep(GENERATION_LAG_MS * 2);
async function webFixture(
	t: TestContext,
	hits: Record<string, unknown>[],
	judge: (user: string) => Judge | "error" = () => ({}),
	options: { generationFails?: boolean; judgeLagMs?: number } = {},
) {
	const server = http.createServer((request, response) => {
		if (request.url === "/ok.png") {
			response.writeHead(200, { "content-type": "image/png" });
			response.end(PNG);
		} else {
			response.writeHead(404);
			response.end();
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => server.close());
	const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	const searches: unknown[] = [];
	const f = fixture(t, {
		memes: [custom[0]],
		reply: async (request) => {
			if (request.context.systemPrompt!.startsWith("You judge"))
				await sleep(options.judgeLagMs ?? 0);
			else if (options.generationFails)
				return { stopReason: "error", errorMessage: "The model is down." };
			else await sleep(GENERATION_LAG_MS);
			// Hint and Think captions (#17) for the single meme the web fixture offers.
			if (
				/gives a hint|makes the learner think/.test(
					request.context.systemPrompt!,
				)
			)
				return {
					text: JSON.stringify({
						lines: ["The boss led a platform"],
						answer: "Jensen Huang",
						fact: "Think of the company's founder.",
					}),
				};
			if (request.context.systemPrompt!.startsWith("You check one study fact"))
				return { text: '{"agrees": true}' };
			if (!request.context.systemPrompt!.startsWith("You judge")) return {};
			const answer = judge(String(request.context.messages[0]!.content));
			if (answer === "error")
				return { stopReason: "error", errorMessage: "judge down" };
			return {
				text: JSON.stringify({
					safe: true,
					relevant: true,
					accurate: null,
					...answer,
				}),
			};
		},
	});
	const web = f.start({
		createSearchAgent: () => ({
			find: async (request) => {
				searches.push(request);
				return hits.map((hit) => ({
					...hit,
					image: String(hit.image).replace("BASE", base),
				})) as never;
			},
		}),
	});
	await web.call("save-settings", { memeSources: "own", searchAgent: other });
	const judged = () =>
		f.requests.filter((request) =>
			request.context.systemPrompt!.startsWith("You judge"),
		).length;
	return { ...f, ...web, searches, judged };
}
const hit = {
	image: "BASE/ok.png",
	name: "Drake approving",
	terms: ["cuda"],
	source: "https://memes.example.test/drake",
	credit: "Example Archive",
};
const ask = { prompt: "Who backed CUDA?" };

test("web search: a judged hit with source text is shown as the answer, with credit", async (t) => {
	const w = await webFixture(
		t,
		[{ ...hit, title: "NVIDIA backed CUDA" }],
		() => ({
			accurate: true,
		}),
	);
	const found = await w.call<GeneratedMeme>("generate", ask);
	assert.equal(found.meme.origin, "web");
	assert.equal(found.webMatch, "answer");
	assert.equal(found.meme.credit, "Example Archive");
	assert.equal(found.meme.source, "https://memes.example.test/drake");
	assert.deepEqual(found.lines, []);
	assert.equal((w.searches[0] as { safeSearch: boolean }).safeSearch, true);
	assert.equal(w.judged(), 1, "one judge call");
	// The generation ran alongside the search and lost: nothing of it is kept.
	await settle();
	assert.equal(w.stored().usage?.["custom:proud-speech"], undefined);
	assert.equal(
		fs.existsSync(path.join(w.dataDirectory, GENERATED_FILE)),
		false,
	);
	assert.deepEqual(
		await w.call<MemeImage>("get-image", { id: found.meme.id }),
		{
			mimeType: "image/png",
			data: PNG.toString("base64"),
		},
	);
});

test("web search: without source text the meme is labelled related", async (t) => {
	const w = await webFixture(t, [hit]);
	const found = await w.call<GeneratedMeme>("generate", ask);
	assert.equal(found.webMatch, "related");
});

test("web search: a broken image falls back to the next hit, then to generation", async (t) => {
	const broken = { ...hit, image: "BASE/missing.png", name: "Broken" };
	const next = await webFixture(t, [broken, hit]);
	assert.equal(
		(await next.call<GeneratedMeme>("generate", ask)).meme.name,
		"Drake approving",
	);
	const none = await webFixture(t, [broken]);
	assert.equal(
		(await none.call<GeneratedMeme>("generate", ask)).meme.origin,
		"custom",
	);
});

test("web search: unsafe, irrelevant, inaccurate or failed judgements reject the hit", async (t) => {
	for (const judge of [
		() => ({ safe: false }),
		() => ({ relevant: false }),
		() => ({ accurate: false }),
		() => "error" as const,
	]) {
		const w = await webFixture(t, [{ ...hit, text: "CUDA" }], judge);
		const result = await w.call<GeneratedMeme>("generate", ask);
		assert.equal(result.meme.origin, "custom");
		assert.ok(w.judged() >= 1);
	}
});

test("web search: off, unconfigured or no term match skip the judge", async (t) => {
	const off = await webFixture(t, [hit]);
	await off.call("save-settings", { webSearch: false });
	assert.equal(
		(await off.call<GeneratedMeme>("generate", ask)).meme.origin,
		"custom",
	);
	assert.equal(off.searches.length, 0);

	const unset = await webFixture(t, [hit]);
	await unset.call("save-settings", {
		searchAgent: null,
		searchProvider: "none",
	});
	assert.equal(
		(await unset.call<GeneratedMeme>("generate", ask)).meme.origin,
		"custom",
	);
	assert.equal(unset.searches.length, 0);

	const filtered = await webFixture(t, [{ ...hit, terms: ["weather"] }]);
	assert.equal(
		(await filtered.call<GeneratedMeme>("generate", ask)).meme.origin,
		"custom",
	);
	assert.equal(filtered.judged(), 0);
});

test("web search: an unlicensed or NC-licensed hit reaches the judge (#67)", async (t) => {
	const w = await webFixture(
		t,
		[{ ...hit, license: undefined, title: "NVIDIA backed CUDA" }],
		() => ({ accurate: true }),
	);
	assert.equal(
		(await w.call<GeneratedMeme>("generate", ask)).webMatch,
		"answer",
	);
	assert.equal(w.judged(), 1);
});

// #36 comic effect
test("caption model: null uses the other steps' model; a set one writes the caption only", async (t) => {
	const isFill = (request: PluginInferenceRequest) =>
		request.context.systemPrompt!.startsWith("You write the text");
	const plain = fixture(t, { memes: [custom[0]] });
	const a = plain.start();
	await a.call("save-settings", offline);
	await a.call<GeneratedMeme>("generate", { prompt: "Who backed CUDA?" });
	assert.ok(plain.requests.some(isFill));
	for (const request of plain.requests)
		assert.deepEqual(
			request.model,
			quiet(cheap),
			"null: the cheap slot for every step",
		);

	const split = fixture(t, { memes: [custom[0]] });
	const b = split.start();
	await b.call("save-settings", { ...offline, captionModel: other });
	assert.deepEqual(
		(await b.call<PluginState>("get-state")).settings.captionModel,
		other,
	);
	await b.call<GeneratedMeme>("generate", { prompt: "Who backed CUDA?" });
	const fills = split.requests.filter(isFill);
	assert.equal(fills.length, 1);
	assert.deepEqual(
		fills[0]!.model,
		quiet(other),
		"the caption step uses the set model",
	);
	const rest = split.requests.filter((request) => !isFill(request));
	assert.ok(rest.length >= 1, "the fact check still ran");
	for (const request of rest)
		assert.deepEqual(
			request.model,
			quiet(cheap),
			"the other steps keep the cheap slot",
		);

	await b.call("save-settings", { captionModel: null });
	assert.equal(
		(await b.call<PluginState>("get-state")).settings.captionModel,
		null,
	);
	await assert.rejects(
		b.call("save-settings", { captionModel: { provider: "", id: "x" } }),
		/captionModel must be/,
	);
});

test("web search settings: the agent is configured by the learner, not hardcoded", async (t) => {
	const f = fixture(t, { memes: [custom[0]] });
	const { call } = f.start();
	const state = await call<PluginState>("save-settings", {
		searchAgent: other,
	});
	assert.deepEqual(state.settings.searchAgent, other);
	assert.equal(state.settings.webSearch, true, "on by default");
	await assert.rejects(
		call("save-settings", { searchAgent: { provider: "", id: "x" } }),
		/searchAgent must be/,
	);
});

// #17 meme modes

test("Answer mode: the caption request, the result shape, early reads refused", async (t) => {
	const f = fixture(t, { memes: [custom[0]] });
	const { call } = f.start();
	await call("save-settings", offline);
	assert.equal((await call<PluginState>("get-state")).settings.mode, "answer");
	const concept = { prompt: "Who backed CUDA?", context: "GPU history" };
	// Options are ignored in Answer mode.
	const meme = await call<GeneratedMeme>("generate", {
		...concept,
		options: ["Jensen Huang", "Lisa Su"],
	});
	const expected = captionRequest({
		meme: { ...custom[0]!, id: "custom:proud-speech" },
		concept,
		tone: "none",
	});
	assert.equal(f.requests[0]!.context.systemPrompt, expected.systemPrompt);
	assert.equal(f.requests[0]!.context.messages[0]!.content, expected.user);
	assert.equal("mode" in meme, false);
	assert.equal(meme.fact, "Jensen Huang backed CUDA.");
	assert.deepEqual(meme.lines, ["Jensen Huang backed CUDA. Legend!"]);

	// The caption and the #7 fact check.
	assert.equal(f.requests.length, 2);
	await assert.rejects(
		call("generate", { ...concept, early: true }),
		/Reveal the question first/,
	);
	assert.equal(f.requests.length, 2, "no model call for a refused early read");
});

const hintReply = (request: PluginInferenceRequest): Reply =>
	request.context.systemPrompt!.startsWith("You choose which meme")
		? {}
		: {
				text: JSON.stringify({
					lines: ["The GeForce maker's boss launched a GPU platform"],
					answer: "Jensen Huang",
					fact: "Think of who runs the company behind GeForce.",
				}),
			};

test("Hint mode reads early questions and hides its answer", async (t) => {
	const f = fixture(t, { memes: [custom[0]], reply: hintReply });
	const { call } = f.start();
	await call("save-settings", { ...offline, mode: "hint" });
	const meme = await call<GeneratedMeme>("generate", {
		prompt: "Who backed CUDA?",
		options: ["Jensen Huang", "Lisa Su"],
		early: true,
	});
	assert.equal(meme.mode, "hint");
	assert.deepEqual(meme.lines, [
		"The GeForce maker's boss launched a GPU platform",
	]);
	assert.equal(meme.fact, "Think of who runs the company behind GeForce.");
	assert.ok(
		!JSON.stringify(meme).includes("Jensen"),
		"the model's answer is never returned",
	);
	assert.ok(!JSON.stringify(f.stored()).includes("Jensen"), "nor stored");
	assert.match(f.requests[0]!.context.systemPrompt!, /gives a hint/);
	assert.match(
		String(f.requests[0]!.context.messages[0]!.content),
		/have not seen it yet/,
	);
	await assert.rejects(
		call("generate", { prompt: "x", options: "Jensen Huang | Lisa Su" }),
		/answer options could not be read/,
	);
});

test("a Think caption that gives the answer away is corrected once, then another meme is tried", async (t) => {
	const leaking: Record<string, string[]> = {
		"Proud speech": ["Jensen Huang beat Lisa Su"],
		"Two panel": ["Lisa Su", "Jensen Huang"],
	};
	const f = fixture(t, {
		reply: (request) =>
			/^You choose which meme/.test(request.context.systemPrompt!)
				? {}
				: {
						text: JSON.stringify({
							lines: leaking[f.memeOf(request)],
							answer: "Jensen Huang",
							fact: "Which one backed CUDA?",
						}),
					},
	});
	const { call } = f.start();
	await call("save-settings", { ...offline, mode: "think" });
	await assert.rejects(
		call("generate", {
			prompt: "Who backed CUDA?",
			options: ["Jensen Huang", "Lisa Su"],
		}),
		(error: Error) =>
			/give the answer away/.test(error.message) &&
			!error.message.includes("Jensen"),
	);
	// The #4 pick step runs once (two candidates); fills exclude it.
	const fills = f.requests.filter(
		(request) => !/^You choose which meme/.test(request.context.systemPrompt!),
	);
	assert.equal(fills.length, 4, "two memes, one correction each");
	assert.match(fills[0]!.context.systemPrompt!, /only one is true/);
	assert.deepEqual(f.stored().usage, {}, "no cooldown for a rejected meme");
});

type Tool = {
	name: string;
	parameters: {
		properties: Record<string, unknown>;
		additionalProperties: boolean;
	};
	execute(
		id: string,
		input: unknown,
	): Promise<{ content: { text: string }[]; details: GeneratedMeme }>;
};

test("the teacher meme tool exists only while a mode is on", async (t) => {
	const f = fixture(t, { memes: [custom[0]] });
	const { call, registered } = f.start();
	// #72: Shuffle is the default, so the off state is pinned here.
	await call("save-settings", { teacherMemes: "off" });
	assert.equal(registered.length, 0, "off");
	await assert.rejects(call("save-settings", { teacherMemes: "always" }));
	for (const mode of ["teacher", "wrong"]) {
		await call("save-settings", { teacherMemes: mode });
		assert.equal(registered.length, 1);
	}
	const [tool] = registered[0]!.create({
		chatId: "c",
		agent: "teacher",
	}) as Tool[];
	assert.equal(tool!.name, "meme_teach");
	// No answer field: the tool only ever receives a concept.
	assert.deepEqual(Object.keys(tool!.parameters.properties).sort(), [
		"context",
		"prompt",
	]);
	assert.equal(tool!.parameters.additionalProperties, false);
	await call("save-settings", { teacherMemes: "off" });
	assert.equal(registered.length, 0, "turning it off removes the tool");
});

test("teacher memes are background work, capped per turns and by the daily budget", async (t) => {
	const f = fixture(t, { memes: [custom[0]] });
	const first = f.start();
	await first.call("save-settings", { ...offline, teacherMemes: "teacher" });
	const create = (chatId = "c") =>
		first.registered[0]!.create({ chatId, agent: "teacher" }) as Tool[];
	const [tool] = create();
	const result = await tool!.execute("call-1", { prompt: "Who backed CUDA?" });
	assert.equal(result.details.fact, "Jensen Huang backed CUDA.");
	assert.match(result.content[0]!.text, /Jensen Huang backed CUDA/);
	assert.ok(f.requests.every((request) => request.purpose === "background"));
	await assert.rejects(
		tool!.execute("call-2", { prompt: "Again?" }),
		/limit/,
		"a second meme in the same turn is refused",
	);
	// Turns 2 to 5 after the meme: not offered. Turn 6: offered again.
	for (let turn = 2; turn <= 5; turn++) assert.equal(create().length, 0);
	assert.equal(create().length, 1);
	assert.equal(create("other").length, 1, "the cap is per chat");
	assert.equal(f.stored().automatic.count, 1);
	first.dispose();

	// The shared daily budget, once spent, hides the tool everywhere.
	const stored = f.stored();
	stored.automatic = {
		day: new Date().toLocaleDateString("en-CA"),
		count: TEACHER_TOOL.automaticMemesPerDay,
	};
	fs.writeFileSync(
		path.join(f.dataDirectory, "state.json"),
		JSON.stringify(stored),
	);
	const second = f.start();
	assert.equal(
		second.registered[0]!.create({ chatId: "new", agent: "teacher" }).length,
		0,
	);
});

// #18 buttonless mode
const answer = (key: string, wrong = false) => ({
	key,
	prompt: "Who backed CUDA?",
	wrong,
});

test("automatic memes set to off cost nothing", async (t) => {
	const f = fixture(t, { memes: [custom[0]] });
	const { call } = f.start();
	await call("save-settings", { ...offline, automaticMemes: "off" });
	const result = await call<AutomaticResult>("auto-meme", answer("s:q1"));
	assert.deepEqual(result, { status: "off" });
	assert.equal(f.requests.length, 0);
	await assert.rejects(call("save-settings", { automaticMemes: "always" }));
	await assert.rejects(call("auto-meme", { prompt: "x" }), /question key/);
});

test("every Nth answered question gets an automatic meme, each question once, as background work", async (t) => {
	const f = fixture(t, { memes: [custom[0]] });
	const first = f.start();
	await first.call("save-settings", { ...offline, automaticMemes: "nth" });
	const statuses: string[] = [];
	for (let index = 1; index <= BUTTONLESS.everyNth * 2; index++)
		statuses.push(
			(await first.call<AutomaticResult>("auto-meme", answer(`s:q${index}`)))
				.status,
		);
	const expected = Array.from(
		{ length: BUTTONLESS.everyNth * 2 },
		(_, index) =>
			(index + 1) % BUTTONLESS.everyNth === 0 ? "meme" : "skipped",
	);
	assert.deepEqual(statuses, expected);
	assert.ok(f.requests.length > 0);
	assert.ok(f.requests.every((request) => request.purpose === "background"));
	assert.equal(
		f.stored().automatic.count,
		2,
		"each meme spends the shared budget",
	);
	assert.equal((await first.call<PluginState>("get-state")).automatic.used, 2);
	const requests = f.requests.length;
	assert.deepEqual(
		await first.call("auto-meme", answer(`s:q${BUTTONLESS.everyNth}`)),
		{ status: "seen" },
	);
	first.dispose();
	// Remembered across restarts: still never twice.
	const second = f.start();
	assert.deepEqual(await second.call("auto-meme", answer("s:q1")), {
		status: "seen",
	});
	assert.equal(f.requests.length, requests);
});

test("only after wrong answers, and nothing once the shared daily budget is spent", async (t) => {
	const f = fixture(t, { memes: [custom[0]] });
	const first = f.start();
	await first.call("save-settings", { ...offline, automaticMemes: "wrong" });
	assert.deepEqual(await first.call("auto-meme", answer("s:right")), {
		status: "skipped",
	});
	const made = await first.call<AutomaticResult>(
		"auto-meme",
		answer("s:wrong", true),
	);
	assert.equal(made.status, "meme");
	assert.equal(
		made.status === "meme" && made.meme.fact,
		"Jensen Huang backed CUDA.",
	);
	first.dispose();

	const stored = f.stored();
	stored.automatic = {
		day: new Date().toLocaleDateString("en-CA"),
		count: TEACHER_TOOL.automaticMemesPerDay,
	};
	fs.writeFileSync(
		path.join(f.dataDirectory, "state.json"),
		JSON.stringify(stored),
	);
	const second = f.start();
	const requests = f.requests.length;
	assert.deepEqual(await second.call("auto-meme", answer("s:late", true)), {
		status: "budget",
	});
	assert.equal(f.requests.length, requests, "no model request over budget");
	const state = await second.call<PluginState>("get-state");
	assert.deepEqual(state.automatic, {
		used: TEACHER_TOOL.automaticMemesPerDay,
		perDay: TEACHER_TOOL.automaticMemesPerDay,
	});
	// Meme this is not automatic and still works.
	const manual = await second.call<GeneratedMeme>("generate", {
		prompt: "Who backed CUDA?",
	});
	assert.equal(manual.fact, "Jensen Huang backed CUDA.");
});

// Integration fixes (see docs/ and the commit messages).
test("state from the template version loads: cached templates and emphasis are dropped", async (t) => {
	const f = fixture(t, { memes: [custom[0]] });
	const first = f.start();
	await first.call("save-settings", offline);
	first.dispose();
	const stored = f.stored();
	stored.settings.emphasis = false;
	stored.templates = {
		"custom:proud-speech": {
			lines: ["{x}"],
			slots: [{ name: "x", hint: "", original: "y" }],
			voice: "",
			captionHash: "h",
			promptVersion: 4,
		},
	};
	fs.writeFileSync(
		path.join(f.dataDirectory, "state.json"),
		JSON.stringify(stored),
	);
	const second = f.start();
	const meme = await second.call<GeneratedMeme>("generate", {
		prompt: "Who backed CUDA?",
	});
	assert.deepEqual(meme.lines, ["Jensen Huang backed CUDA. Legend!"]);
	const after = f.stored();
	assert.equal("templates" in after, false);
	assert.equal("emphasis" in after.settings, false);
	assert.equal(after.settings.memeSources, "own", "other settings are kept");
});

test("fix(C): a meme made in one mode is never reused in another", async (t) => {
	const hintJson = JSON.stringify({
		lines: ["The GeForce maker's boss launched a GPU platform"],
		answer: "Jensen Huang",
		fact: "Think of who runs the company behind GeForce.",
	});
	const f = fixture(t, {
		memes: [custom[0]],
		reply: (request) => {
			const system = request.context.systemPrompt!;
			if (system.startsWith("You check one study fact"))
				return { text: '{"agrees": true}' };
			if (system.includes("gives a hint")) return { text: hintJson };
			return {};
		},
	});
	const { call } = f.start();
	await call("save-settings", { ...offline, cooldownDays: 0 });
	for (let index = 0; index < 4; index++)
		await call<GeneratedMeme>("generate", { prompt: "Who backed CUDA?" });
	await call("save-settings", { mode: "hint" });
	const before = f.requests.length;
	const hint = await call<GeneratedMeme>("generate", {
		prompt: "who backed cuda",
	});
	assert.equal(hint.reused, undefined, "the Answer memes are not reused");
	assert.equal(hint.mode, "hint");
	assert.ok(f.requests.length > before, "a fresh hint is written");
});

test("fix(B): the fact check runs only in Answer mode", async (t) => {
	const hintJson = JSON.stringify({
		lines: ["The GeForce maker's boss launched a GPU platform"],
		answer: "Jensen Huang",
		fact: "Think of who runs the company behind GeForce.",
	});
	const f = fixture(t, {
		memes: [custom[0]],
		reply: (request) => {
			const system = request.context.systemPrompt!;
			if (system.includes("gives a hint")) return { text: hintJson };
			return {};
		},
	});
	const { call } = f.start();
	await call("save-settings", { ...offline, mode: "hint" });
	await call<GeneratedMeme>("generate", { prompt: "Who backed CUDA?" });
	const checks = f.requests.filter((request) =>
		request.context.systemPrompt!.startsWith("You check one study fact"),
	);
	assert.equal(checks.length, 0, "a hint is never rejected by the fact check");
	await call("save-settings", { mode: "answer" });
	const answer = await call<GeneratedMeme>("generate", {
		prompt: "Who backed CUDA?",
	});
	assert.equal(answer.mode, undefined);
	assert.equal(
		f.requests.filter((request) =>
			request.context.systemPrompt!.startsWith("You check one study fact"),
		).length,
		1,
		"Answer mode runs the check",
	);
});

test("fix(D): web search is skipped in Hint and Think modes", async (t) => {
	const w = await webFixture(
		t,
		[{ ...hit, title: "NVIDIA backed CUDA" }],
		() => ({
			accurate: true,
		}),
	);
	await w.call("save-settings", { mode: "hint" });
	const hinted = await w.call<GeneratedMeme>("generate", ask);
	assert.notEqual(hinted.meme.origin, "web");
	await w.call("save-settings", { mode: "think" });
	const thought = await w.call<GeneratedMeme>("generate", ask);
	assert.notEqual(thought.meme.origin, "web");
	assert.equal(w.searches.length, 0, "no search agent is asked");
	assert.equal(w.judged(), 0, "no judge call");
	await w.call("save-settings", { mode: "answer" });
	const answered = await w.call<GeneratedMeme>("generate", ask);
	assert.equal(answered.meme.origin, "web", "Answer mode still searches");
	assert.equal(w.searches.length, 1);
});

test("fix(E): the teacher tool always makes Answer memes, whatever the mode", async (t) => {
	const hintJson = JSON.stringify({
		lines: ["The boss launched a GPU platform"],
		answer: "Jensen Huang",
		fact: "Think of the company's founder.",
	});
	const f = fixture(t, {
		memes: [custom[0]],
		reply: (request) => {
			const system = request.context.systemPrompt!;
			if (system.startsWith("You check one study fact"))
				return { text: '{"agrees": true}' };
			if (system.includes("gives a hint")) return { text: hintJson };
			return {};
		},
	});
	const { call, registered } = f.start();
	await call("save-settings", {
		...offline,
		mode: "hint",
		teacherMemes: "teacher",
	});
	const [tool] = registered[0]!.create({
		chatId: "c",
		agent: "teacher",
	}) as Tool[];
	const result = await tool!.execute("call-1", { prompt: "Who backed CUDA?" });
	assert.equal(result.details.mode, undefined, "an Answer meme");
	assert.equal(result.details.fact, "Jensen Huang backed CUDA.");
	assert.ok(
		f.requests.some((request) =>
			request.context.systemPrompt!.startsWith("You check one study fact"),
		),
		"Answer mode runs the fact check",
	);
	// The learner's own request in Hint mode is still a hint.
	const hint = await call<GeneratedMeme>("generate", {
		prompt: "Who backed CUDA?",
		options: ["Jensen Huang", "Lisa Su"],
	});
	assert.equal(hint.mode, "hint");
});

test("fix(F): the search stage is reported only when a search runs", async (t) => {
	const w = await webFixture(
		t,
		[{ ...hit, title: "NVIDIA backed CUDA" }],
		() => ({
			accurate: true,
		}),
	);
	await w.call<GeneratedMeme>("generate", { ...ask, requestId: "w1" });
	const stages = w.emitted.map(
		(event) => (event.data as { stage: string }).stage,
	);
	// The generation runs beside the search, so its stages may follow the search's.
	assert.deepEqual(stages.slice(0, 2), ["reuse", "search"]);
	assert.equal(stages.filter((stage) => stage === "search").length, 1);
	assert.ok(
		w.emitted.every(
			(event) =>
				typeof (event.data as { elapsedMs?: unknown }).elapsedMs === "number",
		),
		"each stage says how long the request has run",
	);
	await w.call("save-settings", { mode: "hint" });
	w.emitted.length = 0;
	await w.call<GeneratedMeme>("generate", { ...ask, requestId: "w2" });
	assert.ok(
		!w.emitted.some(
			(event) => (event.data as { stage: string }).stage === "search",
		),
		"no search stage in Hint",
	);
});

test("a web search that takes too long is skipped: the meme is generated instead", async (t) => {
	const f = fixture(t, { memes: [custom[0]] });
	const web = f.start({
		searchTimeoutMs: 50,
		// Never answers on its own; stops only when its signal is aborted.
		createSearchAgent: () => ({
			find: ({ signal }) =>
				new Promise((_, reject) =>
					signal?.addEventListener("abort", () => reject(signal.reason)),
				),
		}),
	});
	await web.call("save-settings", { ...offline, searchAgent: other });
	const meme = await web.call<GeneratedMeme>("generate", {
		prompt: "Who backed CUDA?",
	});
	assert.equal(meme.meme.id, "custom:proud-speech");
	assert.deepEqual(meme.lines, ["Jensen Huang backed CUDA. Legend!"]);
});

test("race: a web meme ready before the generated one wins, and the generation stops", async (t) => {
	const w = await webFixture(
		t,
		[{ ...hit, title: "NVIDIA backed CUDA" }],
		() => ({ accurate: true }),
	);
	await w.call("save-settings", { cooldownDays: 0 });
	const found = await w.call<GeneratedMeme>("generate", ask);
	assert.equal(found.meme.origin, "web");
	const calls = w.requests.length;
	await settle();
	assert.equal(
		w.requests.length,
		calls,
		"no model call after the web meme won",
	);
	const generation = w.requests.filter(
		(request) => !request.context.systemPrompt!.startsWith("You judge"),
	);
	assert.ok(generation.length >= 1, "the generation had started");
	assert.ok(
		generation.every((request) => request.signal?.aborted),
		"the generation's in-flight request was aborted",
	);
	assert.equal(w.stored().usage?.["custom:proud-speech"], undefined);
	assert.equal(
		fs.existsSync(path.join(w.dataDirectory, GENERATED_FILE)),
		false,
	);
});

test("race: a generated meme ready first ends the search: no judge call, no wait for the budget", async (t) => {
	const f = fixture(t, { memes: [custom[0]] });
	let searchStopped = false;
	const web = f.start({
		searchTimeoutMs: 10_000,
		// Never answers; stops only when the race aborts it.
		createSearchAgent: () => ({
			find: ({ signal }) =>
				new Promise((_, reject) =>
					signal?.addEventListener("abort", () => {
						searchStopped = true;
						reject(signal.reason);
					}),
				),
		}),
	});
	await web.call("save-settings", { ...offline, searchAgent: other });
	const started = Date.now();
	const meme = await web.call<GeneratedMeme>("generate", {
		prompt: "Who backed CUDA?",
	});
	const elapsed = Date.now() - started;
	assert.equal(meme.meme.id, "custom:proud-speech");
	assert.ok(
		elapsed < 5_000,
		`answered in ${elapsed} ms, not after the 10 s budget`,
	);
	assert.equal(searchStopped, true, "the search was aborted");
	assert.equal(
		f.requests.some((request) =>
			request.context.systemPrompt!.startsWith("You judge"),
		),
		false,
		"no judge call",
	);
});

test("race: a failed generation still takes a web meme that arrives; without one, its failure is thrown", async (t) => {
	// The generation fails at once; the judged hit comes 100 ms later.
	const w = await webFixture(
		t,
		[{ ...hit, title: "NVIDIA backed CUDA" }],
		() => ({ accurate: true }),
		{ generationFails: true, judgeLagMs: 100 },
	);
	const found = await w.call<GeneratedMeme>("generate", ask);
	assert.equal(found.meme.origin, "web");

	const none = await webFixture(t, [], () => ({}), { generationFails: true });
	await assert.rejects(none.call("generate", ask), /The model is down\./);
});

test("thinking: a model that does not offer off gets the cheap slot's host level", async (t) => {
	const f = fixture(t, {
		memes: [custom[0]],
		levels: ["low", "high"],
		cheapThinking: "low",
	});
	const { call } = f.start();
	await call("save-settings", offline);
	await call<GeneratedMeme>("generate", { prompt: "Who backed CUDA?" });
	assert.equal(f.requests.length, 2, "one caption request, one fact check");
	for (const request of f.requests)
		assert.deepEqual(request.model, { ...cheap, thinkingLevel: "low" });
});

test("fix(A): an earlier meme is reused before any web search", async (t) => {
	const w = await webFixture(t, []);
	await w.call("save-settings", { cooldownDays: 0, mode: "answer" });
	for (let index = 0; index < 4; index++)
		await w.call<GeneratedMeme>("generate", ask);
	assert.equal(w.searches.length, 4, "each fresh generation searched first");
	const reused = await w.call<GeneratedMeme>("generate", ask);
	assert.equal(reused.reused, true);
	assert.equal(w.searches.length, 4, "the reuse made no search");
});

// #32 shuffle mode

const shuffleReply = (request: PluginInferenceRequest): Reply => {
	const system = request.context.systemPrompt!;
	const caption = (fact: string) => ({
		text: JSON.stringify({
			lines: ["The GeForce maker's boss launched a GPU platform"],
			answer: "Jensen Huang",
			fact,
		}),
	});
	if (system.includes("gives a hint"))
		return caption("Think of who sells GeForce.");
	if (system.includes("makes the learner think"))
		return caption("Which panel is true?");
	return {};
};
const choices = ["Jensen Huang", "Lisa Su"];

test("#32 shuffle: the modes run in order, one per question, then repeat", async (t) => {
	const f = fixture(t, { memes: [custom[0]], reply: shuffleReply });
	const { call } = f.start();
	await call("save-settings", { ...offline, cooldownDays: 0, mode: "shuffle" });
	assert.equal((await call<PluginState>("get-state")).nextMode, "answer");
	const made: (string | undefined)[] = [];
	for (let index = 0; index < 6; index++) {
		const meme = await call<GeneratedMeme>("generate", {
			prompt: `Question ${index}`,
			options: choices,
		});
		made.push(meme.mode);
	}
	assert.deepEqual(made, [
		"answer",
		"hint",
		"think",
		"answer",
		"hint",
		"think",
	]);
});

test("#32 shuffle: the sequence position is kept per chat", async (t) => {
	const f = fixture(t, { memes: [custom[0]], reply: shuffleReply });
	const { call } = f.start();
	await call("save-settings", { ...offline, cooldownDays: 0, mode: "shuffle" });
	const first = await call<GeneratedMeme>("generate", {
		prompt: "Chat A, one",
		sessionId: "chat-a",
	});
	const other = await call<GeneratedMeme>("generate", {
		prompt: "Chat B, one",
		sessionId: "chat-b",
	});
	const second = await call<GeneratedMeme>("generate", {
		prompt: "Chat A, two",
		sessionId: "chat-a",
	});
	assert.equal(first.mode, "answer");
	assert.equal(other.mode, "answer", "another chat starts at Answer");
	assert.equal(second.mode, "hint");
	assert.equal(
		(await call<PluginState>("get-state", { sessionId: "chat-b" })).nextMode,
		"hint",
	);
});

test("#32 shuffle: saving the mode setting starts the sequence again", async (t) => {
	const f = fixture(t, { memes: [custom[0]], reply: shuffleReply });
	const { call } = f.start();
	await call("save-settings", { ...offline, cooldownDays: 0, mode: "shuffle" });
	await call("generate", { prompt: "Reset one" });
	await call("generate", { prompt: "Reset two" });
	const before = await call<GeneratedMeme>("generate", { prompt: "Reset 3" });
	assert.equal(before.mode, "think");
	await call("save-settings", { mode: "shuffle" });
	const after = await call<GeneratedMeme>("generate", { prompt: "Reset 4" });
	assert.equal(after.mode, "answer", "back to Answer after the save");
});

test("#32 shuffle: the reveal rule holds at each step; a refused read does not advance", async (t) => {
	const f = fixture(t, { memes: [custom[0]], reply: shuffleReply });
	const { call } = f.start();
	await call("save-settings", { ...offline, cooldownDays: 0, mode: "shuffle" });
	// Position 0 is Answer: an early read is refused and the sequence stays put.
	const requests = f.requests.length;
	await assert.rejects(
		call("generate", { prompt: "Early", options: choices, early: true }),
		/Reveal the question first/,
	);
	assert.equal(f.requests.length, requests, "no model call for a refused read");
	assert.equal((await call<PluginState>("get-state")).nextMode, "answer");
	// Answer step after reveal.
	const answer = await call<GeneratedMeme>("generate", { prompt: "Early" });
	assert.equal(answer.mode, "answer");
	// Hint and Think may read early; each step reads and hides the answer.
	const hint = await call<GeneratedMeme>("generate", {
		prompt: "Early two",
		options: choices,
		early: true,
	});
	assert.equal(hint.mode, "hint");
	assert.ok(!JSON.stringify(hint).includes("Jensen"), "hint hides the answer");
	const think = await call<GeneratedMeme>("generate", {
		prompt: "Early three",
		options: choices,
		early: true,
	});
	assert.equal(think.mode, "think");
	assert.ok(
		!JSON.stringify(think).includes("Jensen"),
		"think hides the answer",
	);
	// The next step is Answer again: an early read is refused once more.
	await assert.rejects(
		call("generate", { prompt: "Early four", early: true }),
		/Reveal the question first/,
	);
});

test("#32 shuffle: the fact check and web search run only on the Answer step", async (t) => {
	const w = await webFixture(
		t,
		[{ ...hit, title: "NVIDIA backed CUDA" }],
		() => ({ accurate: true }),
	);
	await w.call("save-settings", { cooldownDays: 0, mode: "shuffle" });
	const answer = await w.call<GeneratedMeme>("generate", ask);
	assert.equal(answer.meme.origin, "web", "the Answer step searches");
	const hint = await w.call<GeneratedMeme>("generate", ask);
	const think = await w.call<GeneratedMeme>("generate", ask);
	assert.equal(hint.mode, "hint");
	assert.equal(think.mode, "think");
	assert.notEqual(hint.meme.origin, "web", "no search for Hint");
	assert.notEqual(think.meme.origin, "web", "no search for Think");
	assert.equal(w.searches.length, 1, "one search, on the Answer step only");
});

test("#32 shuffle: the fact check runs once per cycle, on the Answer step", async (t) => {
	const f = fixture(t, { memes: [custom[0]], reply: shuffleReply });
	const { call } = f.start();
	await call("save-settings", { ...offline, cooldownDays: 0, mode: "shuffle" });
	for (let index = 0; index < 3; index++)
		await call<GeneratedMeme>("generate", {
			prompt: `Checked ${index}`,
			options: choices,
		});
	const checks = f.requests.filter((request) =>
		request.context.systemPrompt!.startsWith("You check one study fact"),
	);
	assert.equal(checks.length, 1, "only the Answer meme is checked");
});

test("#32 shuffle: the reuse key uses the concrete mode of each step", async (t) => {
	const f = fixture(t, { memes: [custom[0]], reply: shuffleReply });
	const { call } = f.start();
	await call("save-settings", { ...offline, cooldownDays: 0, mode: "shuffle" });
	const steps: GeneratedMeme[] = [];
	for (let index = 0; index < 3; index++)
		steps.push(
			await call<GeneratedMeme>("generate", {
				prompt: "Who backed CUDA?",
				options: choices,
			}),
		);
	assert.deepEqual(
		steps.map((step) => step.mode),
		["answer", "hint", "think"],
	);
	assert.ok(
		steps.every((step) => step.reused !== true),
		"the same question in another mode is not reused",
	);
	const store = JSON.parse(
		fs.readFileSync(path.join(f.dataDirectory, GENERATED_FILE), "utf8"),
	) as { concepts: Record<string, unknown> };
	const keys = Object.keys(store.concepts);
	assert.deepEqual(
		keys.map((key) => key.split(":")[0]).sort(),
		["answer", "hint", "think"].sort(),
		"one stored key per concrete mode",
	);
});

test("#32 shuffle: teacher and automatic memes stay Answer-only", async (t) => {
	const f = fixture(t, { memes: [custom[0]], reply: shuffleReply });
	const { call, registered } = f.start();
	await call("save-settings", {
		...offline,
		cooldownDays: 0,
		mode: "shuffle",
		teacherMemes: "teacher",
		automaticMemes: "every",
	});
	const [tool] = registered[0]!.create({
		chatId: "c",
		agent: "teacher",
	}) as Tool[];
	const made = await tool!.execute("call-1", { prompt: "Teacher question" });
	assert.equal(
		made.details.mode,
		undefined,
		"the teacher tool makes Answer memes",
	);
	assert.match(made.details.fact, /Jensen Huang backed CUDA/);
	const automatic = await call<{ status: string }>("auto-meme", {
		key: "chat:1",
		prompt: "Automatic question",
	});
	assert.equal(
		automatic.status,
		"off",
		"no automatic meme while Shuffle is on",
	);
	// The teacher tool does not move the learner's Shuffle sequence.
	const next = await call<GeneratedMeme>("generate", {
		prompt: "Still answer",
	});
	assert.equal(next.mode, "answer");
});

// #31 tavily search

test("tavily: the key never appears in settings output, and an error means no web meme", async (t) => {
	const key = "tvly-backend-key-do-not-leak";
	const calls: string[] = [];
	const w = fixture(t, { memes: [custom[0]] });
	const { call } = w.start({
		env: { TAVILY_API_KEY: key },
		fetch: (async (url: string | URL, init?: RequestInit) => {
			calls.push(
				String(
					init?.headers &&
						(init.headers as Record<string, string>).authorization,
				),
			);
			return new Response("{}", { status: 503 });
		}) as typeof fetch,
	});
	const saved = await call<PluginState>("save-settings", {
		searchProvider: "tavily",
	});
	const shown = await call<PluginState>("get-state");
	assert.equal(saved.searchKeyFound, true);
	assert.equal(saved.settings.searchProvider, "tavily");
	assert.equal(JSON.stringify(saved).includes(key), false);
	assert.equal(JSON.stringify(shown).includes(key), false);
	const found = await call<GeneratedMeme>("generate", ask);
	assert.equal(found.meme.origin, "custom", "HTTP 503 is no hit");
	assert.equal(calls.length, 1);
	assert.equal(calls[0], `Bearer ${key}`);
});

// #38 chat-triggered memes: asked when the question appears, Hint or Think only.
const asked = (key: string, extra: Record<string, unknown> = {}) => ({
	key,
	asked: true,
	prompt: "Who backed CUDA?",
	options: ["Lisa Su", "Sundar Pichai"],
	...extra,
});
const hintOrThink = (mode: "hint" | "think") => ({
	...offline,
	automaticMemes: "asked",
	mode,
});

test("#38 asked trigger is off when set to off and never runs on a reveal request", async (t) => {
	const f = fixture(t, { memes: [custom[0]], reply: shuffleReply });
	const { call } = f.start();
	await call("save-settings", { ...offline, automaticMemes: "off" });
	assert.deepEqual(await call("auto-meme", asked("s:a1")), { status: "off" });
	await call("save-settings", { automaticMemes: "every" });
	assert.deepEqual(await call("auto-meme", asked("s:a2")), { status: "off" });
	assert.equal(f.requests.length, 0, "no model call while off");
});

test("#38 asked trigger: Hint or Think only, and never the stored answer", async (t) => {
	const f = fixture(t, { memes: [custom[0]], reply: shuffleReply });
	const { call } = f.start();
	await call("save-settings", hintOrThink("hint"));
	// The frontend never sends an answer key; a stray one must not reach the meme.
	const hint = await call<AutomaticResult>(
		"auto-meme",
		asked("s:a1", { answer: { correct: ["Lisa Su"] } }),
	);
	assert.equal(hint.status, "meme");
	assert.equal(hint.status === "meme" && hint.meme.mode, "hint");
	assert.ok(hint.status === "meme" && !("answer" in hint.meme.concept));
	// Answer mode runs the asked trigger in Hint; Think mode runs it in Think.
	await call("save-settings", hintOrThink("think"));
	const made = await call<AutomaticResult>("auto-meme", asked("s:a2"));
	assert.equal(made.status === "meme" && made.meme.mode, "think");
});

test("#38 asked trigger: the reveal rule and the no-answer check still hold", async (t) => {
	const f = fixture(t, { memes: [custom[0]], reply: shuffleReply });
	const { call } = f.start();
	await call("save-settings", hintOrThink("hint"));
	const made = await call<AutomaticResult>("auto-meme", asked("s:a3"));
	assert.equal(made.status, "meme");
	assert.ok(
		made.status === "meme" && !made.meme.fact.includes("Jensen"),
		"the fact never names the answer",
	);
});

test("#38 asked trigger and reveal trigger never cross", async (t) => {
	const f = fixture(t, { memes: [custom[0]], reply: shuffleReply });
	const { call } = f.start();
	await call("save-settings", { ...offline, automaticMemes: "every" });
	assert.deepEqual(await call("auto-meme", asked("s:x1")), { status: "off" });
	await call("save-settings", hintOrThink("hint"));
	assert.deepEqual(await call("auto-meme", answer("s:x2")), { status: "off" });
	assert.equal(f.stored().buttonless.revealed, 0, "reveal counter untouched");
});

test("#38 asked-nth: every Nth asked question, counted apart from reveals", async (t) => {
	const f = fixture(t, { memes: [custom[0]], reply: shuffleReply });
	const { call } = f.start();
	await call("save-settings", {
		...offline,
		automaticMemes: "asked-nth",
		mode: "hint",
	});
	const statuses: string[] = [];
	for (let index = 1; index <= CHAT_MEMES.askedNth * 2; index++)
		statuses.push(
			(await call<AutomaticResult>("auto-meme", asked(`s:n${index}`))).status,
		);
	assert.deepEqual(
		statuses,
		Array.from({ length: CHAT_MEMES.askedNth * 2 }, (_, index) =>
			(index + 1) % CHAT_MEMES.askedNth === 0 ? "meme" : "skipped",
		),
	);
	assert.equal(f.stored().buttonless.asked, CHAT_MEMES.askedNth * 2);
	assert.equal(f.stored().buttonless.revealed, 0);
});

test("#38 asked trigger shares the daily budget with teacher memes and reveal memes", async (t) => {
	const f = fixture(t, { memes: [custom[0]], reply: shuffleReply });
	const first = f.start();
	await first.call("save-settings", hintOrThink("hint"));
	assert.equal(
		(await first.call<AutomaticResult>("auto-meme", asked("s:b1"))).status,
		"meme",
	);
	assert.equal(
		f.stored().automatic.count,
		1,
		"an asked meme spends the budget",
	);
	first.dispose();

	const stored = f.stored();
	stored.automatic = {
		day: new Date().toLocaleDateString("en-CA"),
		count: TEACHER_TOOL.automaticMemesPerDay,
	};
	fs.writeFileSync(
		path.join(f.dataDirectory, "state.json"),
		JSON.stringify(stored),
	);
	const second = f.start();
	const requests = f.requests.length;
	assert.deepEqual(await second.call("auto-meme", asked("s:b2")), {
		status: "budget",
	});
	assert.equal(f.requests.length, requests, "no model request over budget");
	// Teacher memes read the same spent budget.
	await second.call("save-settings", { ...offline, teacherMemes: "teacher" });
	const registered = (
		second as unknown as {
			registered: { create(context: unknown): unknown[] }[];
		}
	).registered;
	assert.equal(
		registered[0]!.create({ chatId: "c", agent: "teacher" }).length,
		0,
		"teacher memes see the spent budget",
	);
});

test("#38 no repeat per question: one automatic meme, asked or revealed, persisted", async (t) => {
	const f = fixture(t, { memes: [custom[0]], reply: shuffleReply });
	const first = f.start();
	await first.call("save-settings", hintOrThink("hint"));
	assert.equal(
		(await first.call<AutomaticResult>("auto-meme", asked("s:q9"))).status,
		"meme",
	);
	const requests = f.requests.length;
	assert.deepEqual(await first.call("auto-meme", asked("s:q9")), {
		status: "seen",
	});
	first.dispose();
	// Same question, after a restart and after switching to the reveal trigger.
	const second = f.start();
	await second.call("save-settings", {
		...offline,
		automaticMemes: "every",
		mode: "answer",
	});
	assert.deepEqual(await second.call("auto-meme", answer("s:q9")), {
		status: "seen",
	});
	assert.equal(f.requests.length, requests, "no second meme for the question");
});

// Shuffle for Tone, Teacher memes and Automatic memes

test("tone Shuffle: each meme gets one drawn tone, kept across fact-check rewrites", async (t) => {
	let checks = 0;
	const f = fixture(t, {
		memes: [custom[0]],
		reply: (request) => {
			if (!request.context.systemPrompt!.startsWith("You check one study fact"))
				return {};
			checks++;
			return { text: JSON.stringify({ agrees: checks > 1 }) };
		},
	});
	let draws = 0;
	const { call } = f.start({
		random: () => {
			draws++;
			return 0.5;
		},
	});
	await call("save-settings", { ...offline, tone: "shuffle" });
	assert.equal((await call<PluginState>("get-state")).settings.tone, "shuffle");
	await call<GeneratedMeme>("generate", { prompt: "Who backed CUDA?" });
	const captions = f.requests.filter((request) =>
		request.context.systemPrompt!.startsWith("You write the text"),
	);
	assert.equal(captions.length, 2, "rewritten once after the fact check");
	for (const request of captions)
		assert.match(request.context.systemPrompt!, /- Tone: Write sarcastic/);
	assert.equal(draws, 1, "one draw per meme");
});

test("teacher Shuffle: each teacher turn states its own rule in the tool", async (t) => {
	const f = fixture(t, { memes: [custom[0]] });
	const draws = [0, 0.9];
	const { call, registered } = f.start({ random: () => draws.shift() ?? 0 });
	await call("save-settings", { ...offline, teacherMemes: "shuffle" });
	const turn = () =>
		(
			registered[0]!.create({ chatId: "c", agent: "teacher" }) as {
				description: string;
			}[]
		)[0]!.description;
	assert.match(turn(), /This turn: you may call it, without being asked/);
	assert.match(
		turn(),
		/This turn: call it only right after the learner answered a question incorrectly/,
	);
	await call("save-settings", { teacherMemes: "teacher" });
	assert.doesNotMatch(turn(), /This turn/);
});

test("automatic Shuffle: each question counts only on its own trigger, once", async (t) => {
	const keyFor = (trigger: string) => {
		for (let index = 0; ; index++)
			if (concreteAutomatic("shuffle", `s:q${index}`) === trigger)
				return `s:q${index}`;
	};
	const f = fixture(t, { memes: [custom[0]], reply: shuffleReply });
	const { call } = f.start();
	await call("save-settings", { ...offline, automaticMemes: "shuffle" });
	const reveal = keyFor("every");
	assert.deepEqual(
		await call<AutomaticResult>("auto-meme", asked(reveal)),
		{ status: "off" },
		"a reveal question ignores its asked check",
	);
	const shown = await call<AutomaticResult>("auto-meme", {
		key: reveal,
		prompt: "Who backed CUDA?",
	});
	assert.equal(shown.status, "meme");
	assert.deepEqual(
		await call<AutomaticResult>("auto-meme", { key: reveal, prompt: "x" }),
		{ status: "seen" },
	);
	const early = keyFor("asked");
	assert.deepEqual(
		await call<AutomaticResult>("auto-meme", { key: early, prompt: "x" }),
		{ status: "off" },
		"an asked question ignores its reveal check",
	);
	const hint = await call<AutomaticResult>("auto-meme", asked(early));
	assert.equal(hint.status, "meme");
	assert.equal(
		hint.status === "meme" ? hint.meme.mode : undefined,
		"hint",
		"asked memes never state the answer",
	);
});

test("thinking-meme: off when switched off, liked first, never the pending concept, empty gives null", async (t) => {
	const f = fixture(t, { memes: [custom[0]] });
	const { call } = f.start();
	// #72: on by default now; this test pins the setting off for its own state.
	await call("save-settings", { thinkingMemes: false });
	const stored = (id: string, rating: "up" | null = null) => ({
		id: `g-${id}`,
		createdAt: 0,
		rating,
		meme: {
			meme: {
				id,
				origin: "custom" as const,
				name: id,
				boxes: [],
				hasImage: false,
			},
			originalCaption: [] as string[],
			lines: [id],
			fact: "",
		},
	});
	writeGenerated(f.dataDirectory, {
		version: 1,
		concepts: {
			[`answer:${conceptKey("Who backed CUDA?")}`]: {
				fresh: 1,
				reused: 0,
				memes: [stored("cuda", "up")],
			},
			[`answer:${conceptKey("What is a GPU?")}`]: {
				fresh: 1,
				reused: 0,
				memes: [stored("gpu")],
			},
		},
	});
	// Off: nothing is shown, whatever is stored.
	assert.equal(
		await call("thinking-meme", { prompt: "Why is RAM slow?" }),
		null,
	);
	await call("save-settings", { thinkingMemes: true });
	const liked = await call<GeneratedMeme>("thinking-meme", {
		prompt: "Why is RAM slow?",
	});
	assert.equal(liked.generatedId, "g-cuda", "a liked meme comes first");
	assert.equal(liked.reused, true);
	// The pending question's own concept is never shown, even though it is liked.
	const other = await call<GeneratedMeme>("thinking-meme", {
		prompt: "who backed cuda",
	});
	assert.equal(other.generatedId, "g-gpu");
	await assert.rejects(call("thinking-meme", { prompt: 3 }), /must be text/);
	writeGenerated(f.dataDirectory, { version: 1, concepts: {} });
	assert.equal(await call("thinking-meme", {}), null, "empty store: nothing");
});

test("#19 liked memes: up-rated only, newest first, unlike clears the like", async (t) => {
	const f = fixture(t);
	const { call } = f.start();
	await call("save-settings", offline);
	assert.deepEqual(await call("liked"), []);
	const first = await call<GeneratedMeme>("generate", {
		prompt: "Who backed CUDA?",
	});
	await new Promise((resolve) => setTimeout(resolve, 5));
	const second = await call<GeneratedMeme>("generate", {
		prompt: "What is CUDA?",
	});
	await call("rate", { id: first.generatedId, rating: "up" });
	await call("rate", { id: second.generatedId, rating: "up" });
	await call("rate", { id: second.generatedId, rating: "down" });
	await call("rate", { id: second.generatedId, rating: "up" });

	type Liked = { id: string; createdAt: number; meme: GeneratedMeme };
	const liked = await call<Liked[]>("liked");
	assert.deepEqual(
		liked.map((item) => item.id),
		[second.generatedId, first.generatedId],
		"newest first",
	);
	assert.equal(liked[0]!.meme.concept.prompt, "What is CUDA?");
	assert.equal(liked[0]!.meme.rating, "up");
	assert.equal(liked[0]!.meme.fact, second.fact);
	assert.deepEqual(liked[0]!.meme.lines, second.lines);
	assert.equal(liked[0]!.meme.meme.hasImage, second.meme.hasImage);

	await call("rate", { id: second.generatedId, rating: null });
	assert.deepEqual(
		(await call<Liked[]>("liked")).map((item) => item.id),
		[first.generatedId],
	);
	assert.equal(readRating(f.dataDirectory, second.generatedId!), null);
});

test("#70 pool: the built-in count is shown whatever the choice, and own memes are counted", async (t) => {
	const f = fixture(t, { memes: [custom[0]] });
	const { call } = f.start();
	for (const memeSources of ["builtin", "own", "both"]) {
		const state = await call<PluginState>("save-settings", { memeSources });
		assert.equal(state.pool.custom, 1, memeSources);
		assert.ok(state.pool.memegen > 150, memeSources);
	}
	// No own memes: the counts still show, so the page can say so.
	const none = fixture(t, { memes: null });
	const empty = none.start();
	const state = await empty.call<PluginState>("save-settings", {
		memeSources: "own",
	});
	assert.equal(state.pool.custom, 0);
	assert.ok(state.pool.memegen > 150);
});
