/** Refresh the bundled Imgflip catalogue: `npm run sync:imgflip`.
 *
 * Fetches Imgflip's top templates (free, no key), drops the ones memegen already has
 * (src/imgflip-catalogue.ts, see ALIASES) and writes src/data/imgflip-templates.json.
 * The dedup log is printed so a reviewer can check every drop. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type ImgflipTemplate, dedupe } from "../src/imgflip-catalogue.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const source = "https://api.imgflip.com/get_memes";
const memegenFile = path.join(root, "src", "data", "memegen-templates.json");
const output = path.join(root, "src", "data", "imgflip-templates.json");

const response = await fetch(source, { signal: AbortSignal.timeout(20_000) });
const body = (await response.json()) as {
	success?: boolean;
	data?: { memes?: ImgflipTemplate[] };
};
if (!body.success || !Array.isArray(body.data?.memes))
	throw new Error("[sync-imgflip] unexpected response from Imgflip");

const memegen = JSON.parse(fs.readFileSync(memegenFile, "utf8")).templates as {
	id: string;
	name: string;
}[];
const candidates: ImgflipTemplate[] = [];
const skipped: string[] = [];
for (const meme of body.data.memes) {
	// Caption boxes come from box_count; memegen's renderer needs 1 to 8 lines.
	if (!(meme.box_count >= 1 && meme.box_count <= 8))
		skipped.push(`${meme.name}: box_count ${meme.box_count}`);
	else if (!/^https:\/\//.test(meme.url))
		skipped.push(`${meme.name}: image is not https`);
	else candidates.push(meme);
}
const { kept, dropped } = dedupe(candidates, memegen);

fs.writeFileSync(
	output,
	`${JSON.stringify(
		{
			origin: source,
			fetched: new Date().toISOString().slice(0, 10),
			note: "Top templates from Imgflip, minus those memegen already has (scripts/sync-imgflip.ts). Images are hotlinked from i.imgflip.com.",
			templates: kept.map((meme) => ({
				id: meme.id,
				name: meme.name,
				url: meme.url,
				width: meme.width,
				height: meme.height,
				box_count: meme.box_count,
			})),
		},
		null,
		"\t",
	)}\n`,
);
console.log(`[sync-imgflip] ${kept.length} added -> ${output}`);
console.log(
	`[sync-imgflip] dropped ${dropped.length} (already in memegen or duplicate):`,
);
for (const drop of dropped) console.log(`  - ${drop.name}: ${drop.reason}`);
if (skipped.length)
	console.log(
		`[sync-imgflip] skipped ${skipped.length}:\n  - ${skipped.join("\n  - ")}`,
	);
