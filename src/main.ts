/** Window side of the meme plugin: one session action that opens a page-body
 * surface with the meme, plus the settings page. All state lives in the backend. */
import type {
	PluginActionContext,
	PluginFrontendContext,
	PluginSessionViewContext,
	PluginSettingsRow,
	PluginSurfaceProps,
	PluginSurfaceTarget,
	PluginToolRenderProps,
	PluginWidgetHandle,
} from "learnharness-plugin-api";
import {
	type ConceptResult,
	conceptBeforeReveal,
	conceptFromView,
	lastAnsweredQuestion,
	optionLabels,
	pendingQuestion,
} from "./concept.ts";
import {
	BUTTONLESS,
	CHAT_MEMES,
	MEME_MODES,
	type MemeMode,
	STAGE_TOPIC,
	STAGES,
	TEACHER_TOOL,
	TONE_SETTINGS,
} from "./config.ts";
import { element, memePng, mountMeme } from "./render.ts";
import {
	customFolderProblem,
	imageBaseUrlProblem,
	LIMITS,
	MEME_REPEATS,
	MEME_SOURCES,
	REPEAT_PRESETS,
} from "./settings.ts";
import type {
	AutomaticMemes,
	AutomaticResult,
	Concept,
	GeneratedMeme,
	MemeExport,
	MemeImage,
	MemeRepeats,
	MemeSources,
	PluginState,
	Settings,
} from "./types.ts";

const ICON =
	'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/><path d="M9 9h.01"/><path d="M15 9h.01"/></svg>';

/** #18: a meme the backend already made on its own, shown folded and dismissible. */
interface Preset {
	meme: GeneratedMeme;
	image: MemeImage | null;
	dismiss: () => void;
}

const ordinal = (n: number) =>
	`${n}${(n % 100 >= 11 && n % 100 <= 13 ? "" : ["", "st", "nd", "rd"][n % 10]) || "th"}`;

/** #18: a meme the backend already made on its own, shown folded and dismissible. */
interface Preset {
	meme: GeneratedMeme;
	image: MemeImage | null;
	dismiss: () => void;
	/** #43: a stored meme shown while the teacher thinks, not for the answered question. */
	thinking?: boolean;
}

const message = (error: unknown) =>
	error instanceof Error && error.message
		? error.message
		: "Something went wrong.";

function mountSurface(
	ctx: PluginFrontendContext,
	container: HTMLElement,
	signal: AbortSignal,
	found: ConceptResult,
	view: PluginSessionViewContext | undefined,
	close: () => void,
	preset?: Preset,
): () => void {
	const root = element("div", "meme-plugin-surface");
	const heading = element("h2", "meme-plugin-heading", "Meme");
	// The host focuses this marker when the surface opens. An automatic meme takes no focus.
	if (!preset) {
		heading.tabIndex = -1;
		heading.setAttribute("data-plugin-initial-focus", "");
	}
	const conceptLine = element("p", "meme-plugin-concept");
	// Collapsible: the learner can fold the picture away and keep the fact.
	const collapse = element("details", "meme-plugin-collapse");
	collapse.open = true;
	const collapseTitle = element("summary", "", "Meme image");
	const body = element("div", "meme-plugin-body");
	collapse.append(collapseTitle, body);
	const fact = element("p", "meme-plugin-fact");
	const actions = element("div", "meme-plugin-actions");
	const anotherSlot = element("span", ""),
		rejectSlot = element("span", ""),
		copySlot = element("span", ""),
		copyImageSlot = element("span", ""),
		upSlot = element("span", ""),
		downSlot = element("span", "");
	actions.append(
		anotherSlot,
		rejectSlot,
		copySlot,
		copyImageSlot,
		upSlot,
		downSlot,
	);
	const notice = element("p", "meme-plugin-notice");
	const content = [conceptLine, collapse, fact, actions, notice];
	if (preset) {
		// Folded to one line until the learner expands it; Dismiss closes the surface.
		const fold = element("div", "meme-plugin-fold");
		fold.append(...content);
		let folded: boolean = BUTTONLESS.collapsed;
		fold.hidden = folded;
		const bar = element("div", "meme-plugin-actions");
		const toggleSlot = element("span", ""),
			dismissSlot = element("span", "");
		bar.append(toggleSlot, dismissSlot);
		root.append(
			heading,
			element(
				"p",
				"meme-plugin-concept",
				preset.thinking
					? "A meme while the teacher is thinking."
					: "A meme for the question you just answered.",
			),
			bar,
			fold,
		);
		const toggle = ctx.ui.mountButton(
			toggleSlot,
			{
				label: folded ? "Show meme" : "Hide meme",
				variant: "outline",
				onClick: () => {
					folded = !folded;
					fold.hidden = folded;
					toggle.update({ label: folded ? "Show meme" : "Hide meme" });
				},
			},
			{ signal },
		);
		ctx.ui.mountButton(
			dismissSlot,
			{ label: "Dismiss", variant: "ghost", onClick: preset.dismiss },
			{ signal },
		);
	} else root.append(heading, ...content);
	container.append(root);

	let concept: Concept | null = found.status === "found" ? found.concept : null;
	let result: GeneratedMeme | null = null;
	let image: MemeImage | null = null;
	let rating: "up" | "down" | null = null;
	// Swipe and arrow keys rate only when the 👍/👎 buttons can: a meme with a stored handle.
	let rateable = false;
	// #17: option labels for the no-answer check (used by Hint and Think only), and
	// whether the question was read before the learner revealed it.
	const options = found.status === "found" && view ? optionLabels(view) : [];
	let extra: { options?: string[]; early?: true } = options.length
		? { options }
		: {};
	let sequence = 0;
	let unmountMeme: (() => void) | null = null;

	const clear = () => {
		unmountMeme?.();
		unmountMeme = null;
		body.replaceChildren();
		fact.textContent = "";
	};
	const status = (text: string, failed = false) => {
		clear();
		body.append(
			element(
				"p",
				failed ? "meme-plugin-status meme-plugin-error" : "meme-plugin-status",
				text,
			),
		);
	};
	const paintRating = () => {
		up.update({ label: rating === "up" ? "👍 Liked" : "👍" });
		down.update({ label: rating === "down" ? "👎 Not for me" : "👎" });
	};
	const show = (next: GeneratedMeme, picture: MemeImage | null) => {
		clear();
		result = next;
		image = picture;
		rating = next.rating ?? null;
		unmountMeme = mountMeme(body, next, picture);
		fact.textContent =
			next.webMatch === "related"
				? "Related meme: found on the web, not checked as an answer."
				: next.mode
					? `${MEME_MODES.labels[next.mode]}: ${next.fact}`
					: next.fact;
		notice.textContent = "";
		paintRating();
	};

	/** `rejecting`: the learner turned down the meme on screen ("Not this one"). */
	const run = async (rejecting = false) => {
		if (!concept) return;
		const turn = ++sequence;
		const stale = () => signal.aborted || turn !== sequence;
		// Before reveal the question text stays off screen too.
		conceptLine.textContent = extra.early
			? "Before you reveal the question"
			: concept.prompt;
		another.update({ disabled: true });
		reject.update({ disabled: true });
		copy.update({ disabled: true });
		copyImage.update({ disabled: true });
		up.update({ disabled: true });
		down.update({ disabled: true });
		rateable = false;
		notice.textContent = "";
		status(STAGES.selecting);
		// The backend reports each step as it starts; only this request's events count.
		const requestId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
		let done = false;
		// Closing the window stops this request in the backend, so it costs nothing more
		// and the next meme does not have to wait for it.
		const cancel = () => {
			if (!done) void ctx.call("cancel", { requestId }).catch(() => {});
		};
		signal.addEventListener("abort", cancel, { once: true });
		const stopStages = ctx.onNotification((event) => {
			if (done || stale() || event.topic !== STAGE_TOPIC) return;
			const data = event.data as { requestId?: unknown; stage?: unknown };
			if (data?.requestId !== requestId || typeof data.stage !== "string")
				return;
			const label = (STAGES as Record<string, string>)[data.stage];
			if (label) status(label);
		});
		try {
			// Asking again steers away from the meme that is on screen; rejecting
			// it also lengthens its cooldown.
			const next = await ctx.call<GeneratedMeme>("generate", {
				...concept,
				...extra,
				requestId,
				...(view?.sessionId ? { sessionId: view.sessionId } : {}),
				...(result
					? {
							[rejecting ? "rejectMemeId" : "excludeMemeId"]: result.meme.id,
						}
					: {}),
			});
			done = true;
			if (stale()) return;
			let picture: MemeImage | null = null;
			if (next.meme.hasImage) {
				// A missing image is not a failure: the caption still shows as text.
				try {
					picture = await ctx.call<MemeImage | null>("get-image", {
						id: next.meme.id,
						lines: next.lines,
					});
				} catch {
					picture = null;
				}
				if (stale()) return;
			}
			show(next, picture);
			another.update({ disabled: false, label: "Another meme" });
			reject.update({ disabled: false });
			copy.update({ disabled: false });
			copyImage.update({ disabled: !picture });
			// Rating needs the stored handle; a meme without one cannot be rated.
			up.update({ disabled: !next.generatedId });
			down.update({ disabled: !next.generatedId });
			rateable = !!next.generatedId;
		} catch (error) {
			if (stale()) return;
			status(message(error), true);
			another.update({ disabled: false, label: "Try again" });
		} finally {
			done = true;
			stopStages();
			signal.removeEventListener("abort", cancel);
		}
	};

	const rate = async (value: "up" | "down") => {
		const id = result?.generatedId;
		if (!id) return;
		const previous = rating;
		rating = rating === value ? null : value;
		paintRating();
		try {
			await ctx.call("rate", { id, rating });
		} catch (error) {
			if (signal.aborted || result?.generatedId !== id) return;
			rating = previous;
			paintRating();
			notice.textContent = `Rating not saved. ${message(error)}`;
		}
	};

	const another = ctx.ui.mountButton(
		anotherSlot,
		{
			label: "Another meme",
			variant: "outline",
			disabled: true,
			onClick: () => run(),
		},
		{ signal },
	);
	const reject = ctx.ui.mountButton(
		rejectSlot,
		{
			label: "Not this one",
			variant: "ghost",
			disabled: true,
			onClick: () => run(true),
		},
		{ signal },
	);
	const copy = ctx.ui.mountButton(
		copySlot,
		{
			label: "Copy caption",
			variant: "ghost",
			disabled: true,
			onClick: async () => {
				if (result)
					await navigator.clipboard.writeText(
						result.lines.filter(Boolean).join("\n"),
					);
			},
		},
		{ signal },
	);
	const copyImage = ctx.ui.mountButton(
		copyImageSlot,
		{
			label: "Copy image",
			variant: "ghost",
			disabled: true,
			onClick: async () => {
				if (!result || !image) return;
				try {
					const blob = await memePng(result, image);
					await navigator.clipboard.write([
						new ClipboardItem({ "image/png": blob }),
					]);
				} catch (error) {
					notice.textContent = `Image not copied. ${message(error)}`;
				}
			},
		},
		{ signal },
	);
	const up = ctx.ui.mountButton(
		upSlot,
		{
			label: "👍",
			variant: "ghost",
			size: "sm",
			disabled: true,
			onClick: () => rate("up"),
		},
		{ signal },
	);
	const down = ctx.ui.mountButton(
		downSlot,
		{
			label: "👎",
			variant: "ghost",
			size: "sm",
			disabled: true,
			onClick: () => rate("down"),
		},
		{ signal },
	);

	// Swipe (pointer drag) and ← / → rate the meme on screen, then close like Dismiss.
	const reduced = () =>
		typeof matchMedia === "function" &&
		matchMedia("(prefers-reduced-motion: reduce)").matches;
	const place = (x: number, tilt: number, animate: boolean) => {
		body.style.transition = animate && !reduced() ? "transform 200ms ease" : "";
		body.style.transform = reduced()
			? ""
			: `translateX(${x}px) rotate(${tilt}deg)`;
	};
	const swipeOut = (direction: 1 | -1) => {
		// A swipe sets the rating; unlike the buttons it never toggles a like off.
		const wanted = direction > 0 ? "up" : "down";
		if (rating !== wanted) void rate(wanted);
		if (reduced()) {
			close();
			return;
		}
		const width = body.getBoundingClientRect().width || 400;
		place(direction * width * 1.2, direction * 15, true);
		const timer = setTimeout(close, 200);
		signal.addEventListener("abort", () => clearTimeout(timer), {
			once: true,
		});
	};
	let drag: { id: number; x: number } | null = null;
	body.addEventListener(
		"pointerdown",
		(event) => {
			if (
				drag ||
				!rateable ||
				event.button > 0 ||
				(event.target as Element).closest("button, a, input, textarea, select")
			)
				return;
			drag = { id: event.pointerId, x: event.clientX };
			body.setPointerCapture(event.pointerId);
		},
		{ signal },
	);
	body.addEventListener(
		"pointermove",
		(event) => {
			if (!drag || event.pointerId !== drag.id) return;
			const dx = event.clientX - drag.x;
			place(dx, Math.max(-15, Math.min(15, dx / 20)), false);
		},
		{ signal },
	);
	const endDrag = (event: PointerEvent, cancelled: boolean) => {
		if (!drag || event.pointerId !== drag.id) return;
		const dx = event.clientX - drag.x;
		drag = null;
		// A release past the threshold rates; anything else (including a cancel) snaps back.
		const threshold = Math.max(80, body.getBoundingClientRect().width * 0.3);
		if (!cancelled && rateable && Math.abs(dx) >= threshold)
			swipeOut(dx > 0 ? 1 : -1);
		else place(0, 0, true);
	};
	body.addEventListener("pointerup", (event) => endDrag(event, false), {
		signal,
	});
	body.addEventListener("pointercancel", (event) => endDrag(event, true), {
		signal,
	});
	root.addEventListener(
		"keydown",
		(event) => {
			if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
			if (
				!rateable ||
				(event.target as Element).closest("input, textarea, select")
			)
				return;
			event.preventDefault();
			swipeOut(event.key === "ArrowRight" ? 1 : -1);
		},
		{ signal },
	);

	if (preset) {
		conceptLine.textContent = preset.thinking
			? "A meme while the teacher is thinking."
			: preset.meme.concept.prompt;
		show(preset.meme, preset.image);
		another.update({ disabled: false });
		copy.update({ disabled: false });
	} else if (found.status === "hidden") {
		status("Reveal the question first. A meme would show it early.");
		void readBeforeReveal();
	} else if (found.status === "none") {
		status(
			"No question found on this page. Type the concept to turn into a meme.",
		);
		const slot = element("div", "meme-plugin-composer");
		root.insertBefore(slot, fact);
		let text = "";
		const composer = ctx.ui.mountComposer(
			slot,
			{
				value: text,
				placeholder: "Concept or question",
				autoFocus: true,
				canSend: false,
				onChange: (value) => {
					text = value;
					composer.update({ value, canSend: !!value.trim() });
				},
				onSend: () => {
					if (!text.trim()) return;
					concept = { prompt: text.trim() };
					extra = {};
					result = null;
					return run();
				},
			},
			{ signal },
		);
	} else void run();

	/** #17: only Hint and Think read an unrevealed question, through the whitelisted
	 * path in concept.ts. Any failure leaves the "reveal first" message (Answer). */
	async function readBeforeReveal() {
		let mode: MemeMode | undefined;
		try {
			// #32: the mode of this chat's next meme (Shuffle resolves to one).
			mode = (
				await ctx.call<PluginState>(
					"get-state",
					view?.sessionId ? { sessionId: view.sessionId } : undefined,
				)
			).nextMode;
		} catch {
			return;
		}
		if (
			signal.aborted ||
			!mode ||
			!(MEME_MODES.preReveal as readonly string[]).includes(mode)
		)
			return;
		if (!view) return;
		const early = conceptBeforeReveal(view);
		if (!early) return;
		concept = early.concept;
		extra = {
			early: true,
			...(early.options.length ? { options: early.options } : {}),
		};
		await run();
	}

	return () => {
		sequence++;
		clear();
		root.remove();
	};
}

/** #70: the meme sources choice in plain words. */
const MEME_SOURCE_LABELS: Record<MemeSources, string> = {
	both: "Built-in and my own",
	builtin: "Only built-in",
	own: "Only my own",
};

/** #70: the sources choice's description: one short line with the counts. The folder
 * itself is shown in the Custom memes folder row, so it is not repeated here. */
function memeSourcesDescription(
	settings: Settings,
	pool: PluginState["pool"],
): string {
	const builtin = `${pool.memegen} built-in memes`;
	const own = pool.custom;
	const addOwn = "Add your own in the Custom memes folder below.";
	switch (settings.memeSources) {
		case "builtin":
			return own > 0
				? `${builtin}. Your ${own} own ${own === 1 ? "meme is" : "memes are"} left out.`
				: `${builtin}.`;
		case "own":
			return own > 0
				? `Only your ${own} own ${own === 1 ? "meme" : "memes"}.`
				: `No own memes yet, so the ${builtin} are used. ${addOwn}`;
		default:
			return own > 0
				? `${builtin} and ${own} of your own.`
				: `${builtin}. ${addOwn}`;
	}
}

const REPEAT_LABELS: Record<MemeRepeats, string> = {
	often: "Often",
	balanced: "Balanced (default)",
	rarely: "Rarely",
	custom: "Custom",
};

/** #65: the current repeat choice in plain words. */
function repeatDescription(settings: Settings): string {
	if (settings.memeRepeats === "custom")
		return "Custom: the three numbers below are your own.";
	const preset = REPEAT_PRESETS[settings.memeRepeats];
	const steps = [0, 1, 2].map(
		(n) =>
			Math.round(preset.cooldownDays * preset.cooldownGrowth ** n * 10) / 10,
	);
	return `${REPEAT_LABELS[settings.memeRepeats].replace(" (default)", "")}: a shown meme waits ${steps[0]} days, then ${steps[1]}, then ${steps[2]}… A meme you reject waits at least ${preset.rejectCooldownDays} day${preset.rejectCooldownDays === 1 ? "" : "s"}.`;
}

/** #72: System default already is one of the engines, so that engine is not listed
 * on its own. The stored choice stays listed, even when it is the hidden one. */
function searchProviderOptions(
	stored: Settings["searchProvider"],
	keyFound: boolean,
): { value: Settings["searchProvider"]; label: string }[] {
	const label: Record<Settings["searchProvider"], string> = {
		system: keyFound
			? "System default (Tavily)"
			: "System default (no search engine set up)",
		none: "None",
		tavily: "Tavily",
	};
	// With a key, System default is Tavily; without one, it is None.
	const listed: Settings["searchProvider"][] = keyFound
		? ["system", "none"]
		: ["system", "tavily"];
	if (!listed.includes(stored)) listed.push(stored);
	return listed.map((value) => ({ value, label: label[value] }));
}

function settingsRows(
	settings: Settings,
	pool: PluginState["pool"],
	folder: string,
	keyFound: boolean,
	save: (patch: Partial<Settings>) => Promise<void>,
): PluginSettingsRow[] {
	return [
		{
			type: "dropdown",
			key: "mode",
			label: "Meme mode",
			description:
				"Answer states the fact. Hint points at it without saying it. Think asks you to pick before the answer shows. Shuffle cycles Answer, Hint, Think, one per question; each meme shows its mode. Hint and Think also work before you reveal the question.",
			value: settings.mode,
			options: MEME_MODES.modes.map((value) => ({
				value,
				label: MEME_MODES.labels[value],
			})),
			onChange: (mode) => save({ mode: mode as MemeMode }),
		},
		{
			type: "dropdown",
			key: "tone",
			label: "Tone",
			description:
				"Gives the caption a comic tone: deadpan, absurd, sarcastic, self-deprecating or playful. Shuffle picks one at random for each meme. The facts and the accuracy rules stay the same.",
			value: settings.tone,
			options: TONE_SETTINGS.map((value) => ({
				value,
				label: value[0]!.toUpperCase() + value.slice(1),
			})),
			onChange: (tone) => save({ tone: tone as Settings["tone"] }),
		},
		{
			type: "dropdown",
			key: "memeRepeats",
			label: "How often memes repeat",
			description: repeatDescription(settings),
			value: settings.memeRepeats,
			options: MEME_REPEATS.map((value) => ({
				value,
				label: REPEAT_LABELS[value],
			})),
			onChange: (memeRepeats) =>
				save({ memeRepeats: memeRepeats as MemeRepeats }),
		},
		...(settings.memeRepeats === "custom"
			? [
					{
						type: "number" as const,
						key: "cooldownDays",
						label: "Days before a meme can repeat",
						description:
							"After a meme is shown, it stays away this many days. 0: it can come back any time.",
						value: settings.cooldownDays,
						...LIMITS.cooldownDays,
						step: 1,
						onChange: (cooldownDays: number) => save({ cooldownDays }),
					},
					{
						type: "number" as const,
						key: "cooldownGrowth",
						label: "Longer wait each repeat (×)",
						description:
							"Each time the same meme comes back, its wait is multiplied by this. 2 means 14 days, then 28, then 56.",
						value: settings.cooldownGrowth,
						...LIMITS.cooldownGrowth,
						step: 0.5,
						onChange: (cooldownGrowth: number) => save({ cooldownGrowth }),
					},
					{
						type: "number" as const,
						key: "rejectCooldownDays",
						label: "Days away after Not this one",
						description:
							"A meme you reject stays away at least this long, even when the wait above is 0.",
						value: settings.rejectCooldownDays,
						...LIMITS.rejectCooldownDays,
						step: 1,
						onChange: (rejectCooldownDays: number) =>
							save({ rejectCooldownDays }),
					},
				]
			: []),
		{
			type: "toggle",
			key: "thinkingMemes",
			label: "Memes while the teacher is thinking",
			description:
				"While a reply is being written, show a meme you have already seen. Closes when the reply starts. No extra model call.",
			value: settings.thinkingMemes,
			onChange: (thinkingMemes) => save({ thinkingMemes }),
		},
		{
			type: "toggle",
			key: "webSearch",
			label: "Search the web for memes",
			description: `${
				settings.webSearch &&
				!settings.searchAgent &&
				(
					settings.searchProvider === "none" ||
						(settings.searchProvider === "system" && !keyFound)
				)
					? settings.searchProvider === "none"
						? "On, but needs a search provider: choose one below. Until then nothing is searched. "
						: "On, but no search key is set: nothing is searched until TAVILY_API_KEY is set in the environment. "
					: ""
			}Before generating, look for an existing meme on the web through the search provider below. The concept is sent to that provider. Off: local sources and generation only.`,
			value: settings.webSearch,
			onChange: (webSearch) => save({ webSearch }),
		},
		{
			type: "dropdown",
			key: "searchProvider",
			label: "Search provider",
			description: `${
				(
					settings.searchProvider === "tavily" ||
						settings.searchProvider === "system"
				) && !keyFound
					? "TAVILY_API_KEY is not set in the environment: nothing is searched. "
					: ""
			}System default uses the host's search engine: the first engine with a key set in the environment. The plugin supports Tavily today, so with no key set nothing is searched. Tavily sends the concept to Tavily. Its results carry no licence, and web memes are shown as found, for personal use. Key: the TAVILY_API_KEY environment variable only.`,
			value: settings.searchProvider,
			options: searchProviderOptions(settings.searchProvider, keyFound),
			onChange: (searchProvider) =>
				save({ searchProvider: searchProvider as Settings["searchProvider"] }),
		},
		{
			type: "dropdown",
			key: "teacherMemes",
			label: "Teacher memes (experimental)",
			description: `In teaching sessions the teacher may put a meme in the chat, at most one per ${TEACHER_TOOL.turnsPerMeme} teacher turns and ${TEACHER_TOOL.automaticMemesPerDay} a day. It is told to wait until you have tried the question, but this is not yet enforced by LearnHarness.`,
			value: settings.teacherMemes,
			options: [
				{ value: "off", label: "Off" },
				{ value: "teacher", label: "Teacher decides" },
				{ value: "wrong", label: "After wrong answers" },
				{
					value: "shuffle",
					label: "Shuffle: teacher decides or after wrong answers, per turn",
				},
			],
			onChange: (value) =>
				save({ teacherMemes: value as Settings["teacherMemes"] }),
		},
		{
			type: "dropdown",
			key: "automaticMemes",
			label: "Automatic memes",
			description: `A meme opens over the page on its own, folded to one line; Dismiss closes it. "When a question is asked" uses Hint or Think and never shows the answer. Each counts toward the ${TEACHER_TOOL.automaticMemesPerDay} automatic memes a day shared with teacher memes.`,
			value: settings.automaticMemes,
			options: [
				{ value: "off", label: "Off" },
				{
					value: "every",
					label: "After the answer is revealed: every question",
				},
				{
					value: "nth",
					label: `After the answer is revealed: every ${ordinal(BUTTONLESS.everyNth)} question`,
				},
				{
					value: "wrong",
					label: "After the answer is revealed: only wrong answers",
				},
				{ value: "asked", label: "When a question is asked: every question" },
				{
					value: "asked-nth",
					label: `When a question is asked: every ${ordinal(CHAT_MEMES.askedNth)} question`,
				},
				{
					value: "shuffle",
					label: "Shuffle: one of the above, per question",
				},
			],
			onChange: (value) =>
				save({ automaticMemes: value as Settings["automaticMemes"] }),
		},
		{
			type: "dropdown",
			key: "memeSources",
			label: "Meme sources",
			description: memeSourcesDescription(settings, pool),
			value: settings.memeSources,
			options: MEME_SOURCES.map((value) => ({
				value,
				label: MEME_SOURCE_LABELS[value],
			})),
			onChange: (memeSources) =>
				save({ memeSources: memeSources as MemeSources }),
		},
		...(settings.memeSources === "both" && pool.custom > 0
			? [
					{
						type: "slider" as const,
						key: "ownMemesShare",
						label: "Own memes first (%)",
						description:
							"Chance a meme comes from your own memes while one is out of cooldown. 100: always, then the catalogue.",
						value: settings.ownMemesShare,
						...LIMITS.ownMemesShare,
						step: 5,
						onChange: (ownMemesShare: number) => save({ ownMemesShare }),
					},
				]
			: []),
		{
			type: "text",
			key: "customFolder",
			label: "Custom memes folder",
			description:
				"Folder with custom-memes.json and custom-images/. Only read, never changed. Leave empty for the plugin's data folder.",
			value: settings.customFolder,
			validate: (value) => customFolderProblem(value.trim()),
			onChange: (customFolder) => save({ customFolder }),
		},
		{
			type: "text",
			key: "imageBaseUrl",
			label: "Image server",
			description:
				"This server draws the caption onto catalogue memes, so the meme's id and its caption lines are sent here (never your question). Point it at a self-hosted memegen to keep captions on your machine. Your own memes are not sent. Leave empty to show captions without images.",
			value: settings.imageBaseUrl,
			validate: (value) =>
				imageBaseUrlProblem(value.trim().replace(/\/+$/, "")),
			onChange: (imageBaseUrl) => save({ imageBaseUrl }),
		},
	];
}

function mountSettings(
	ctx: PluginFrontendContext,
	container: HTMLElement,
	signal: AbortSignal,
	onState: (state: PluginState) => void,
): () => void {
	const root = element("div", "meme-plugin-settings");
	const loading = element("p", "meme-plugin-settings-note", "Loading…");
	root.append(loading);
	container.append(root);

	void (async () => {
		let state: PluginState;
		try {
			state = await ctx.call<PluginState>("get-state");
		} catch (error) {
			if (!signal.aborted) loading.textContent = message(error);
			return;
		}
		if (signal.aborted) return;
		loading.remove();

		const modelRow = element("div", "meme-plugin-settings-model");
		const pickerSlot = element("span", ""),
			defaultSlot = element("span", "");
		modelRow.append(pickerSlot, defaultSlot);
		// #36: the caption step only; null uses the Model above (or the cheap slot).
		const captionRow = element("div", "meme-plugin-settings-model");
		const captionPickerSlot = element("span", ""),
			captionDefaultSlot = element("span", "");
		captionRow.append(captionPickerSlot, captionDefaultSlot);
		const searchRow = element("div", "meme-plugin-settings-model");
		const searchSlot = element("span", "");
		searchRow.append(searchSlot);
		const rowsSlot = element("div", "");
		const summary = element("p", "meme-plugin-settings-note");
		const budget = element("p", "meme-plugin-settings-note");
		const resetSlot = element("div", "");
		const exportSlot = element("div", "");
		const exported = element("p", "meme-plugin-settings-note");
		const problems = element("ul", "meme-plugin-settings-problems");
		root.append(
			element("p", "meme-plugin-settings-label", "Model"),
			element(
				"p",
				"meme-plugin-settings-note",
				"Writes the captions. Each meme costs one or two short requests. Default: the cheap model slot.",
			),
			modelRow,
			element("p", "meme-plugin-settings-label", "Caption model"),
			element(
				"p",
				"meme-plugin-settings-note",
				"Writes the caption text only. Default: the Model above, or the cheap slot. Picking the meme and checking the fact keep the Model above.",
			),
			captionRow,
			element("p", "meme-plugin-settings-label", "Search agent"),
			element(
				"p",
				"meme-plugin-settings-note",
				"Looks for existing memes when web search is on. Pick the model and provider you trust with your questions. Without one, no search runs.",
			),
			searchRow,
			rowsSlot,
			summary,
			budget,
			resetSlot,
			exportSlot,
			exported,
			problems,
		);

		// Publish values only after the backend accepted and stored them.
		const publish = (next: PluginState) => {
			if (signal.aborted) return;
			state = next;
			onState(state);
			const spent = state.automatic.used >= state.automatic.perDay;
			budget.hidden = !spent;
			budget.textContent = spent
				? "Today's automatic memes are used up; none appear on their own until tomorrow. Meme this still works."
				: "";
			picker.update({ value: state.settings.model ?? undefined });
			captionPicker.update({ value: state.settings.captionModel ?? undefined });
			captionDefault.update({ disabled: !state.settings.captionModel });
			searchPicker.update({ value: state.settings.searchAgent ?? undefined });
			useDefault.update({ disabled: !state.settings.model });
			rows.update({
				rows: settingsRows(
					state.settings,
					state.pool,
					state.customFolder,
					state.searchKeyFound,
					save,
				),
			});
			summary.textContent = `Pool: ${state.pool.memegen} bundled and ${state.pool.custom} custom memes, ${state.pool.coolingDown} cooling down. Custom memes are read from ${state.customFolder}.`;
			problems.replaceChildren(
				...state.problems.map((problem) => element("li", "", problem)),
			);
		};
		const save = async (patch: Partial<Settings>) =>
			publish(await ctx.call<PluginState>("save-settings", patch));

		const picker = ctx.ui.mountModelPicker(
			pickerSlot,
			{
				value: undefined,
				onChange: (model) =>
					save({ model: { provider: model.provider, id: model.id } }),
			},
			{ signal },
		);
		const captionPicker = ctx.ui.mountModelPicker(
			captionPickerSlot,
			{
				value: undefined,
				onChange: (model) =>
					save({ captionModel: { provider: model.provider, id: model.id } }),
			},
			{ signal },
		);
		const captionDefault = ctx.ui.mountButton(
			captionDefaultSlot,
			{
				label: "Use default",
				variant: "outline",
				size: "sm",
				onClick: () => save({ captionModel: null }),
			},
			{ signal },
		);
		const searchPicker = ctx.ui.mountModelPicker(
			searchSlot,
			{
				value: undefined,
				onChange: (model) =>
					save({ searchAgent: { provider: model.provider, id: model.id } }),
			},
			{ signal },
		);
		const useDefault = ctx.ui.mountButton(
			defaultSlot,
			{
				label: "Use cheap slot",
				variant: "outline",
				size: "sm",
				onClick: () => save({ model: null }),
			},
			{ signal },
		);
		const rows = ctx.ui.mountSettingsRows(
			rowsSlot,
			{
				rows: settingsRows(
					state.settings,
					state.pool,
					state.customFolder,
					state.searchKeyFound,
					save,
				),
			},
			{ signal },
		);
		ctx.ui.mountButton(
			resetSlot,
			{
				label: "Reset cooldowns",
				variant: "outline",
				size: "sm",
				onClick: async () =>
					publish(await ctx.call<PluginState>("reset-usage")),
			},
			{ signal },
		);
		// No save dialog in the plugin API: the copy goes under data/exports/ and the
		// path is shown so the learner can move it.
		ctx.ui.mountButton(
			exportSlot,
			{
				label: "Export my memes",
				variant: "outline",
				size: "sm",
				onClick: async () => {
					try {
						const result = await ctx.call<MemeExport>("export-memes");
						if (!signal.aborted)
							exported.textContent = `Exported custom-memes.json and ${result.images} images to ${result.path}`;
					} catch (error) {
						if (!signal.aborted) exported.textContent = message(error);
					}
				},
			},
			{ signal },
		);
		publish(state);
		mountLiked(ctx, root, signal);
	})();

	return () => root.remove();
}

/** #19: the liked library, listed under the settings. Open shows the meme in the
 * surface; Remove clears the like (rate null). */
function mountLiked(
	ctx: PluginFrontendContext,
	container: HTMLElement,
	signal: AbortSignal,
) {
	const section = element("section", "meme-plugin-liked");
	const heading = element("p", "meme-plugin-settings-label", "Liked memes");
	const list = element("ul", "meme-plugin-liked-list");
	const empty = element(
		"p",
		"meme-plugin-settings-note",
		"No liked memes yet. Press 👍 on a meme to keep it here.",
	);
	const notice = element("p", "meme-plugin-notice");
	section.append(heading, list, empty, notice);
	container.append(section);

	type Liked = { id: string; createdAt: number; meme: GeneratedMeme };
	const open = async (item: Liked) => {
		let picture: MemeImage | null = null;
		if (item.meme.meme.hasImage)
			try {
				picture = await ctx.call<MemeImage | null>("get-image", {
					id: item.meme.meme.id,
					lines: item.meme.lines,
				});
			} catch {
				picture = null; // The caption still shows as text.
			}
		if (signal.aborted) return;
		const handle = ctx.ui.openSurface(
			{
				title: "Meme",
				content: (surface, surfaceSignal) =>
					mountSurface(
						ctx,
						surface,
						surfaceSignal,
						{ status: "found", concept: item.meme.concept },
						undefined,
						() => handle.dispose(),
						{
							meme: item.meme,
							image: picture,
							dismiss: () => handle.dispose(),
						},
					),
			},
			{ signal: ctx.signal },
		);
	};
	const render = (items: Liked[]) => {
		list.replaceChildren();
		empty.hidden = items.length > 0;
		for (const item of items) {
			const row = element("li", "meme-plugin-liked-item");
			const caption = item.meme.lines.filter(Boolean).join(" / ");
			row.append(
				element("p", "meme-plugin-liked-caption", caption),
				element("p", "meme-plugin-concept", item.meme.concept.prompt),
				element("p", "meme-plugin-fact", item.meme.fact),
				element(
					"p",
					"meme-plugin-notice",
					new Date(item.createdAt).toLocaleDateString(),
				),
			);
			const actions = element("div", "meme-plugin-actions");
			const openSlot = element("span", ""),
				removeSlot = element("span", "");
			actions.append(openSlot, removeSlot);
			row.append(actions);
			ctx.ui.mountButton(
				openSlot,
				{
					label: "Open",
					variant: "outline",
					size: "sm",
					onClick: () => void open(item),
				},
				{ signal },
			);
			ctx.ui.mountButton(
				removeSlot,
				{
					label: "Remove",
					variant: "ghost",
					size: "sm",
					onClick: async () => {
						try {
							await ctx.call("rate", { id: item.id, rating: null });
							if (!signal.aborted) await load();
						} catch (error) {
							if (!signal.aborted) notice.textContent = message(error);
						}
					},
				},
				{ signal },
			);
			list.append(row);
		}
	};
	const load = async () => {
		try {
			render(await ctx.call<Liked[]>("liked"));
			notice.textContent = "";
		} catch (error) {
			if (!signal.aborted) notice.textContent = message(error);
		}
	};
	void load();
}

/** Teacher tool result: the meme the teacher put in the chat. Renders only what the backend returned. */
function mountTeacherMeme(
	ctx: PluginFrontendContext,
	container: HTMLElement,
	tool: PluginToolRenderProps,
): () => void {
	const root = element("div", "meme-plugin-tool");
	container.append(root);
	const note = (text: string, failed = false) =>
		root.replaceChildren(
			element(
				"p",
				failed ? "meme-plugin-status meme-plugin-error" : "meme-plugin-status",
				text,
			),
		);
	if (tool.state === "output-error") {
		note(tool.errorText || "The meme could not be made.", true);
		return () => root.remove();
	}
	const result = tool.output as GeneratedMeme | undefined;
	if (
		tool.state !== "output-available" ||
		!result ||
		!Array.isArray(result.lines)
	) {
		note("Making a meme…");
		return () => root.remove();
	}
	let unmount: (() => void) | null = null;
	const show = (image: MemeImage | null) => {
		if (tool.signal.aborted) return;
		unmount?.();
		root.replaceChildren();
		unmount = mountMeme(root, result, image);
		root.append(element("p", "meme-plugin-fact", result.fact));
	};
	if (result.meme.hasImage) {
		// A missing image is not a failure: the caption still shows as text.
		ctx
			.call<MemeImage | null>("get-image", {
				id: result.meme.id,
				lines: result.lines,
			})
			.then(show, () => show(null));
	} else show(null);
	return () => {
		unmount?.();
		root.remove();
	};
}

export function activate(ctx: PluginFrontendContext): void {
	let open: PluginWidgetHandle<PluginSurfaceProps> | null = null;

	ctx.registerToolRenderer({
		toolName: "meme_teach",
		mount: (container, tool) => mountTeacherMeme(ctx, container, tool),
	});

	const openMeme = (
		target: PluginSurfaceTarget,
		found: ConceptResult,
		view: PluginSessionViewContext,
		preset?: Omit<Preset, "dismiss">,
	) => {
		const handle = ctx.ui.openSurface(
			target,
			{
				title: "Meme",
				content: (container, signal) => {
					const unmount = mountSurface(
						ctx,
						container,
						signal,
						found,
						view,
						() => handle.dispose(),
						preset && { ...preset, dismiss: () => handle.dispose() },
					);
					// Runs on user close, navigation away and plugin disable alike.
					return () => {
						unmount();
						if (open === handle) open = null;
					};
				},
				onClose: () => {
					if (open === handle) open = null;
				},
			},
			{ signal: ctx.signal },
		);
		open = handle;
		return handle;
	};

	// #18 buttonless mode. The SDK has no session subscription; the action's dynamic
	// `disabled` predicate is the one live read of the session view, re-run whenever the
	// host re-renders the top bar (and on refreshActions). It never disables the action.
	const activatedAt = Date.now();
	let automatic: AutomaticMemes | null = null;
	let loading = false;
	const handled = new Set<string>();
	const loadAutomatic = () => {
		if (loading) return;
		loading = true;
		ctx
			.call<PluginState>("get-state")
			.then(
				(state) => {
					if (ctx.signal.aborted) return;
					automatic = state.settings.automaticMemes;
					thinkingOn = state.settings.thinkingMemes;
					ctx.refreshActions();
				},
				() => {},
			)
			.finally(() => {
				loading = false;
			});
	};
	const deliver = async (
		target: PluginSurfaceTarget,
		request: Record<string, unknown>,
		view: PluginSessionViewContext,
	) => {
		let result: AutomaticResult;
		try {
			result = await ctx.call<AutomaticResult>("auto-meme", request);
		} catch {
			return; // Automatic: a failure stays quiet; Meme this still works.
		}
		if (result.status !== "meme" || ctx.signal.aborted || open) return;
		let image: MemeImage | null = null;
		if (result.meme.meme.hasImage)
			try {
				image = await ctx.call<MemeImage | null>("get-image", {
					id: result.meme.meme.id,
					lines: result.meme.lines,
				});
			} catch {
				image = null;
			}
		if (ctx.signal.aborted || open) return;
		try {
			openMeme(
				target,
				{ status: "found", concept: result.meme.concept },
				view,
				{ meme: result.meme, image },
			);
		} catch {
			/* the learner left that page */
		}
	};
	// #43: memes while the teacher thinks. The signal is the turn's start and end
	// (turn-started / turn-settled, both per chat). The top-bar predicate supplies the
	// session view and its status, so the meme closes once the reply streams or errors.
	let thinkingHandle: ReturnType<typeof openMeme> | null = null;
	// The setting, from the same get-state read as automatic memes. Off: nothing is read.
	let thinkingOn = false;
	// The last top-bar context, kept unread: its view is only read when the setting is on.
	let lastSession: PluginActionContext | null = null;
	// Bumped on every start and close, so a meme that loads after its turn ended is dropped.
	let thinkingTurn = 0;
	const closeThinking = () => {
		thinkingTurn++;
		if (thinkingHandle && open === thinkingHandle) open.dispose();
		thinkingHandle = null;
	};
	const showThinking = (session: PluginActionContext) => {
		if (session.surface !== "session" || open || ctx.signal.aborted) return;
		const turn = ++thinkingTurn;
		const concept = conceptFromView(session.view);
		const prompt =
			concept.status === "found" ? concept.concept.prompt : undefined;
		ctx.call<GeneratedMeme | null>("thinking-meme", { prompt }).then(
			async (meme) => {
				if (!meme || ctx.signal.aborted || open || turn !== thinkingTurn)
					return;
				let image: MemeImage | null = null;
				if (meme.meme.hasImage)
					try {
						image = await ctx.call<MemeImage | null>("get-image", {
							id: meme.meme.id,
							lines: meme.lines,
						});
					} catch {
						image = null;
					}
				if (ctx.signal.aborted || open || turn !== thinkingTurn) return;
				try {
					thinkingHandle = openMeme(
						session.surfaceTarget,
						{ status: "found", concept: meme.concept },
						session.view,
						{ meme, image, thinking: true },
					);
				} catch {
					/* the learner left that page */
				}
			},
			() => {},
		);
	};
	ctx.onAppEvent((event) => {
		if (ctx.signal.aborted || !thinkingOn || !lastSession) return;
		if (lastSession.surface !== "session") return;
		if (event.type !== "turn-started" && event.type !== "turn-settled") return;
		if (event.chatId !== lastSession.view.sessionId) return;
		if (event.type === "turn-started") showThinking(lastSession);
		else closeThinking();
	});
	const observe = (context: PluginActionContext) => {
		if (context.surface !== "session" || ctx.signal.aborted) return;
		lastSession = context;
		if (thinkingOn && thinkingHandle && context.view.status !== "submitted")
			closeThinking();
		if (automatic === null) return loadAutomatic();
		if (automatic === "off") return;
		const view = context.view;
		const target = context.surfaceTarget;
		// #38: when a question is asked. Hint or Think only, from the pre-reveal read.
		// Shuffle watches both moments; the backend decides per question which one counts.
		const askedOnly = automatic === "asked" || automatic === "asked-nth";
		if (askedOnly || automatic === "shuffle") {
			const pending = pendingQuestion(view);
			if (!pending) {
				if (askedOnly) return;
			} else {
				// Its own handled key: the same question may still be sent after its reveal.
				if (handled.has(`asked:${pending.key}`)) return;
				handled.add(`asked:${pending.key}`);
				if (open) return;
				const { prompt, context: extra } = pending.early.concept;
				queueMicrotask(
					() =>
						void deliver(
							target,
							{
								key: pending.key,
								asked: true,
								prompt,
								...(extra !== undefined ? { context: extra } : {}),
								...(pending.early.options.length
									? { options: pending.early.options }
									: {}),
							},
							view,
						),
				);
				return;
			}
		}
		// Same reveal rule as Meme this: nothing while an unrevealed question is on screen.
		if (conceptFromView(view).status === "hidden") return;
		const answered = lastAnsweredQuestion(view);
		// Only answers given while this window runs; never the same question twice.
		if (
			!answered ||
			handled.has(answered.key) ||
			!(answered.answeredAt >= activatedAt)
		)
			return;
		handled.add(answered.key);
		// A meme is already open: the learner has one; this question is done.
		if (open) return;
		queueMicrotask(
			() =>
				void deliver(
					target,
					{ key: answered.key, ...answered.concept, wrong: answered.wrong },
					context.view,
				),
		);
	};
	ctx.onAppEvent((event) => {
		if (
			automatic !== null &&
			(event.type === "turn-settled" || event.type === "record-changed")
		)
			loadAutomatic();
	});
	ctx.onResync(() => {
		if (automatic !== null) loadAutomatic();
	});

	ctx.registerAction({
		id: "meme-this",
		name: "Meme this",
		icon: ICON,
		// Listed in Keyboard settings, unbound until the learner assigns a chord.
		shortcut: { scope: { sessions: ["teaching", "practice"] } },
		disabled(context) {
			try {
				observe(context);
			} catch {
				/* watching must never break the action */
			}
			return false;
		},
		run(context) {
			if (context.surface !== "session") return;
			// The same action closes its own surface.
			if (open) {
				open.dispose();
				open = null;
				return;
			}
			openMeme(
				context.surfaceTarget,
				conceptFromView(context.view),
				context.view,
			);
		},
	});
	ctx.placeAction({
		id: "meme-this-top-bar",
		actionId: "meme-this",
		location: "top-bar",
		sessions: ["teaching", "practice"],
	});
	ctx.registerSettings((container, signal) =>
		mountSettings(ctx, container, signal, (state) => {
			automatic = state.settings.automaticMemes;
			thinkingOn = state.settings.thinkingMemes;
		}),
	);
}
