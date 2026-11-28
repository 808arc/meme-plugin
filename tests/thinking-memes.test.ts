import assert from "node:assert/strict";
import { test } from "node:test";
import { MEME_MODES } from "../src/config.ts";
import {
	type CachedMeme,
	conceptKey,
	type GeneratedStore,
	pickThinkingMeme,
	type Rating,
	type StoredMeme,
} from "../src/reuse.ts";
import { applySettingsPatch, DEFAULT_SETTINGS } from "../src/settings.ts";

const mode = MEME_MODES.defaultMode;
const meme = (id: string): StoredMeme => ({
	meme: { id, origin: "custom", name: id, boxes: [], hasImage: false },
	originalCaption: [],
	lines: [id],
	fact: "",
});
const entry = (id: string, rating: Rating | null = null): CachedMeme => ({
	id: `g-${id}`,
	createdAt: 0,
	rating,
	meme: meme(id),
});
const store = (
	concepts: Record<string, CachedMeme[]>,
	prefix: string = mode,
): GeneratedStore => ({
	version: 1,
	concepts: Object.fromEntries(
		Object.entries(concepts).map(([prompt, memes]) => [
			`${prefix}:${conceptKey(prompt)}`,
			{ fresh: 1, reused: 0, memes },
		]),
	),
});

test("a thinking meme prefers liked memes and never the pending question's concept", () => {
	const s = store({
		"Who backed CUDA?": [entry("cuda", "up")],
		"What is a GPU?": [entry("gpu"), entry("gpu-liked", "up")],
		"What is RAM?": [entry("ram")],
	});
	// Liked first: the only liked meme is for another concept.
	assert.equal(
		pickThinkingMeme(s, mode, "Why is RAM slow?", () => 0)?.id,
		"g-cuda",
	);
	// The pending concept's own memes are never shown, even when liked.
	assert.equal(
		pickThinkingMeme(s, mode, "who backed CUDA", () => 0)?.id,
		"g-gpu-liked",
	);
	// Without a pending question, any stored meme may be shown, liked first.
	assert.equal(pickThinkingMeme(s, mode, undefined, () => 0)?.id, "g-cuda");
});

test("a thinking meme comes from the current mode and skips down-rated memes", () => {
	const down = store({ "What is a GPU?": [entry("gpu", "down")] });
	assert.equal(
		pickThinkingMeme(down, mode, undefined, () => 0),
		undefined,
	);
	const other = store({ "What is a GPU?": [entry("gpu")] }, "hint");
	assert.equal(
		pickThinkingMeme(other, mode, undefined, () => 0),
		undefined,
	);
});

test("an empty store gives no thinking meme", () => {
	const empty: GeneratedStore = { version: 1, concepts: {} };
	assert.equal(
		pickThinkingMeme(empty, mode, "anything", () => 0),
		undefined,
	);
});

test("thinkingMemes is a boolean setting, off by default", () => {
	assert.equal(DEFAULT_SETTINGS.thinkingMemes, false);
	assert.equal(
		applySettingsPatch(DEFAULT_SETTINGS, { thinkingMemes: true }).thinkingMemes,
		true,
	);
	assert.throws(
		() => applySettingsPatch(DEFAULT_SETTINGS, { thinkingMemes: "yes" }),
		/thinkingMemes must be true or false/,
	);
	assert.throws(
		() => applySettingsPatch(DEFAULT_SETTINGS, { thinkingMemes: 1 }),
		/thinkingMemes/,
	);
});
