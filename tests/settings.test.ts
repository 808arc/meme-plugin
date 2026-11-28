import assert from "node:assert/strict";
import { test } from "node:test";
import {
	applySettingsPatch,
	DEFAULT_SETTINGS,
	readSettings,
	REPEAT_PRESETS,
	repeatsFor,
} from "../src/settings.ts";

const numbers = (s: {
	cooldownDays: number;
	cooldownGrowth: number;
	rejectCooldownDays: number;
}) => [s.cooldownDays, s.cooldownGrowth, s.rejectCooldownDays];

test("defaults: automatic memes Shuffle, Balanced repeats 14 / 2 / 1", () => {
	assert.equal(DEFAULT_SETTINGS.automaticMemes, "shuffle");
	assert.equal(DEFAULT_SETTINGS.memeRepeats, "balanced");
	assert.deepEqual(numbers(DEFAULT_SETTINGS), [14, 2, 1]);
	assert.deepEqual(REPEAT_PRESETS.often, {
		cooldownDays: 3,
		cooldownGrowth: 1.5,
		rejectCooldownDays: 1,
	});
	assert.deepEqual(REPEAT_PRESETS.rarely, {
		cooldownDays: 30,
		cooldownGrowth: 3,
		rejectCooldownDays: 7,
	});
});

test("a preset writes its three numbers", () => {
	const often = applySettingsPatch(DEFAULT_SETTINGS, { memeRepeats: "often" });
	assert.equal(often.memeRepeats, "often");
	assert.deepEqual(numbers(often), [3, 1.5, 1]);
	const rarely = applySettingsPatch(often, { memeRepeats: "rarely" });
	assert.deepEqual(numbers(rarely), [30, 3, 7]);
	const balanced = applySettingsPatch(rarely, { memeRepeats: "balanced" });
	assert.deepEqual(numbers(balanced), [14, 2, 1]);
});

test("custom keeps the numbers as they are", () => {
	const often = applySettingsPatch(DEFAULT_SETTINGS, { memeRepeats: "often" });
	const custom = applySettingsPatch(often, { memeRepeats: "custom" });
	assert.equal(custom.memeRepeats, "custom");
	assert.deepEqual(numbers(custom), [3, 1.5, 1]);
});

test("a number saved directly keeps the preset while it still matches, else custom", () => {
	const kept = applySettingsPatch(DEFAULT_SETTINGS, { rejectCooldownDays: 1 });
	assert.equal(kept.memeRepeats, "balanced");
	const changed = applySettingsPatch(DEFAULT_SETTINGS, { cooldownDays: 5 });
	assert.equal(changed.memeRepeats, "custom");
	const back = applySettingsPatch(changed, { cooldownDays: 14 });
	assert.equal(back.memeRepeats, "balanced");
});

test("invalid memeRepeats and out-of-range numbers reject the whole patch", () => {
	assert.throws(
		() => applySettingsPatch(DEFAULT_SETTINGS, { memeRepeats: "weekly" }),
		/memeRepeats must be one of/,
	);
	assert.throws(
		() =>
			applySettingsPatch(DEFAULT_SETTINGS, {
				memeRepeats: "often",
				cooldownDays: 999,
			}),
		/cooldownDays/,
	);
});

test("old files without memeRepeats derive it from their numbers", () => {
	const old = readSettings({ cooldownDays: 30, cooldownGrowth: 3 });
	assert.equal(old.memeRepeats, "custom");
	assert.equal(old.rejectCooldownDays, 1);
	assert.equal(
		readSettings({ cooldownDays: 3, cooldownGrowth: 1.5 }).memeRepeats,
		"often",
		"a missing reject value takes its default of 1",
	);
	assert.equal(
		readSettings({ cooldownDays: 3, cooldownGrowth: 2 }).memeRepeats,
		"custom",
	);
	assert.equal(
		readSettings({
			cooldownDays: 3,
			cooldownGrowth: 1.5,
			rejectCooldownDays: 1,
		}).memeRepeats,
		"often",
	);
	assert.equal(
		readSettings({ rejectCooldownDays: 7, cooldownDays: 30, cooldownGrowth: 3 })
			.memeRepeats,
		"rarely",
	);
	assert.equal(readSettings({}).memeRepeats, "balanced");
	assert.equal(readSettings(undefined).automaticMemes, "shuffle");
});

test("a stored memeRepeats wins over what its numbers would derive", () => {
	const custom = readSettings({
		memeRepeats: "custom",
		cooldownDays: 14,
		cooldownGrowth: 2,
		rejectCooldownDays: 1,
	});
	assert.equal(custom.memeRepeats, "custom");
	const often = readSettings({ memeRepeats: "often", cooldownDays: 14 });
	assert.equal(often.memeRepeats, "often");
	assert.deepEqual(numbers(often), [3, 1.5, 1]);
	const junk = readSettings({
		memeRepeats: "weekly",
		cooldownDays: 30,
		cooldownGrowth: 3,
		rejectCooldownDays: 7,
	});
	assert.equal(junk.memeRepeats, "rarely");
});

test("repeatsFor matches exact presets only", () => {
	assert.equal(
		repeatsFor({ cooldownDays: 14, cooldownGrowth: 2, rejectCooldownDays: 1 }),
		"balanced",
	);
	assert.equal(
		repeatsFor({ cooldownDays: 14, cooldownGrowth: 2, rejectCooldownDays: 2 }),
		"custom",
	);
});

test("#70: memeSources defaults to both and accepts the three choices", () => {
	assert.equal(DEFAULT_SETTINGS.memeSources, "both");
	for (const value of ["builtin", "own", "both"] as const)
		assert.equal(
			applySettingsPatch(DEFAULT_SETTINGS, { memeSources: value }).memeSources,
			value,
		);
	assert.throws(
		() => applySettingsPatch(DEFAULT_SETTINGS, { memeSources: "all" }),
		/memeSources must be one of both, builtin, own/,
	);
	assert.throws(
		() => applySettingsPatch(DEFAULT_SETTINGS, { useMemegen: false }),
		/Unknown setting: useMemegen/,
	);
});

test("#70: an old useMemegen false migrates to own, true to both, and is then ignored", () => {
	assert.equal(readSettings({ useMemegen: false }).memeSources, "own");
	assert.equal(readSettings({ useMemegen: true }).memeSources, "both");
	assert.equal(readSettings({}).memeSources, "both");
	const migrated = readSettings({ useMemegen: false, memeRepeats: "often" });
	assert.equal("useMemegen" in migrated, false);
	assert.equal(
		readSettings({ useMemegen: false, memeSources: "builtin" }).memeSources,
		"builtin",
	);
	assert.equal(
		readSettings({ useMemegen: false, memeSources: "weekly" }).memeSources,
		"own",
	);
});
