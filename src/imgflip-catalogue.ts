/** Imgflip's top templates, minus the ones the memegen catalogue already has.
 * `scripts/sync-imgflip.ts` builds `data/imgflip-templates.json` from Imgflip's public
 * list (`https://api.imgflip.com/get_memes`) and uses `dedupe` below to drop duplicates.
 * Pure functions only, so the tests can check the dedup rules without the network. */

export interface ImgflipTemplate {
	id: string;
	name: string;
	url: string;
	width: number;
	height: number;
	box_count: number;
}

export interface MemegenName {
	id: string;
	name: string;
}

/** Imgflip name → memegen id, for pairs whose names differ enough that word matching misses them. */
export const ALIASES: Readonly<Record<string, string>> = Object.freeze({
	"Drake Hotline Bling": "drake",
	"Drake Blank": "drake",
	"Two Buttons": "buttons",
	"Batman Slapping Robin": "batman",
	"Woman Yelling at Cat": "woman-cat",
	"Distracted Boyfriend": "db",
	"Expanding Brain": "brain",
	"Change My Mind": "cmm",
	"One Does Not Simply": "mordor",
	"Oprah You Get A": "oprah",
	"Ancient Aliens": "aag",
	"Roll Safe Think About It": "rollsafe",
	"Scooby doo mask reveal": "reveal",
	"I'm The Captain Now": "captain",
	"Y'all Got Any More Of That": "yallgot",
	"Grant Gustin over grave": "grave",
	"spiderman pointing at spiderman": "spiderman",
	"say the line bart! simpsons": "say",
});

const FILLER = new Set(["the", "a", "an", "meme", "memes"]);

/** Lowercase, punctuation to spaces, filler words dropped, then the word set. Two names
 * with the same word set are the same template ("The Drake Meme" = "drake"). */
export function normalizeName(name: string): string {
	const words = name
		.toLowerCase()
		.replace(/&/g, " and ")
		.replace(/[^a-z0-9]+/g, " ")
		.split(" ")
		.filter((word) => word && !FILLER.has(word));
	return [...new Set(words)].sort().join(" ");
}

export interface Dedupe {
	kept: ImgflipTemplate[];
	dropped: { name: string; reason: string }[];
}

/** Keep the Imgflip templates memegen does not have. Each drop says why. */
export function dedupe(
	imgflip: readonly ImgflipTemplate[],
	memegen: readonly MemegenName[],
	aliases: Readonly<Record<string, string>> = ALIASES,
): Dedupe {
	const byName = new Map<string, string>();
	for (const template of memegen) {
		byName.set(normalizeName(template.name), template.id);
		byName.set(normalizeName(template.id.replace(/-/g, " ")), template.id);
	}
	const kept: ImgflipTemplate[] = [];
	const dropped: Dedupe["dropped"] = [];
	const seen = new Set<string>();
	for (const template of imgflip) {
		const key = normalizeName(template.name);
		const alias = aliases[template.name];
		const match = alias ?? byName.get(key);
		if (match) {
			dropped.push({
				name: template.name,
				reason: `same as memegen "${match}"${alias ? " (alias)" : ""}`,
			});
		} else if (seen.has(key)) {
			dropped.push({ name: template.name, reason: "duplicate within Imgflip" });
		} else {
			seen.add(key);
			kept.push(template);
		}
	}
	return { kept, dropped };
}
