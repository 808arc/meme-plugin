import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type ImgflipTemplate,
	dedupe,
	normalizeName,
} from "../src/imgflip-catalogue.ts";
import { defaultBoxes, imgflipMemes, memegenMemes } from "../src/library.ts";
import catalogue from "../src/data/memegen-templates.json" with {
	type: "json",
};
import imgflip from "../src/data/imgflip-templates.json" with { type: "json" };

const template = (name: string, id = name, boxCount = 2): ImgflipTemplate => ({
	id,
	name,
	url: `https://i.imgflip.com/${id.replace(/\W/g, "")}.jpg`,
	width: 600,
	height: 600,
	box_count: boxCount,
});

test("names match on their word sets, ignoring case, punctuation and filler words", () => {
	assert.equal(normalizeName("The Drake Meme!"), normalizeName("drake"));
	assert.equal(
		normalizeName("Y'all Got Any More Of That"),
		normalizeName("y'all got any more of that"),
	);
	assert.notEqual(
		normalizeName("Socially Awkward Penguin"),
		normalizeName("Socially Awesome Penguin"),
	);
});

test("dedupe drops names memegen has, aliases and repeats, and says why", () => {
	const memegen = [
		{ id: "drake", name: "Drakeposting" },
		{ id: "fine", name: "This is Fine" },
		{ id: "mordor", name: "One Does Not Simply Walk into Mordor" },
	];
	const { kept, dropped } = dedupe(
		[
			template("This Is Fine"),
			template("Drake Hotline Bling", "drakehb"),
			template("Monkey Puppet", "monkey"),
			template("Monkey puppet!", "monkey2"),
			template("One Does Not Simply", "ods"),
			template("Surprised Pikachu", "pikachu"),
		],
		memegen,
		{ "Drake Hotline Bling": "drake", "One Does Not Simply": "mordor" },
	);
	assert.deepEqual(
		kept.map((meme) => meme.name),
		["Monkey Puppet", "Surprised Pikachu"],
	);
	assert.deepEqual(dropped, [
		{ name: "This Is Fine", reason: 'same as memegen "fine"' },
		{ name: "Drake Hotline Bling", reason: 'same as memegen "drake" (alias)' },
		{ name: "Monkey puppet!", reason: "duplicate within Imgflip" },
		{ name: "One Does Not Simply", reason: 'same as memegen "mordor" (alias)' },
	]);
});

test("the bundled Imgflip list holds no template memegen already has", () => {
	const memegen = new Set(
		catalogue.templates.map((t) => normalizeName(t.name)),
	);
	for (const meme of imgflip.templates)
		assert.equal(memegen.has(normalizeName(meme.name)), false, meme.name);
	assert.ok(imgflip.templates.length > 0);
});

test("box layout follows box_count: one bottom line, two top and bottom, more stacked", () => {
	const [one] = defaultBoxes(1);
	assert.equal(defaultBoxes(1).length, 1);
	assert.ok(one!.y > 0.5, "a single line sits at the bottom");
	const two = defaultBoxes(2);
	assert.ok(two[0]!.y < two[1]!.y, "two lines: top, then bottom");
	const three = defaultBoxes(3);
	assert.equal(three.length, 3);
	assert.ok(three[0]!.y < three[1]!.y && three[1]!.y < three[2]!.y);
	assert.ok(three.every((box) => box.y >= 0 && box.y + box.h <= 1));
});

test("Imgflip memes join the pool with origin imgflip, untagged and eligible", () => {
	const memes = imgflipMemes();
	assert.equal(memes.length, imgflip.templates.length);
	for (const meme of memes) {
		assert.equal(meme.origin, "imgflip");
		assert.match(meme.id, /^imgflip:\d+$/);
		assert.equal(meme.caption.length, meme.boxes.length);
		assert.ok(meme.image.startsWith("https://i.imgflip.com/"));
	}
	assert.ok(memes.every((meme) => meme.caption.every((line) => line === "")));
	assert.ok(memegenMemes("").length > 0);
});
