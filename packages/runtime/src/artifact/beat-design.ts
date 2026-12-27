import {
	type BoundDesign,
	buildReadingBasis,
	type CreativeIntent,
	type IdentityEntry,
	intentCoversBeat,
	type ReadingChapter,
	type StoryBeat,
	type StoryContract,
	type WorldEntry,
} from "@suiming/story";

export interface BeatIdentity {
	kind: "character" | "place" | "resource";
	entry: IdentityEntry;
	/** refs 没写、只出现在这一节硬状态的前提或变化里（stateRefs），比如物品交到一个不在场的人手里。 */
	stateOnly: boolean;
}

export interface BeatDesign {
	/** 人物、地点、物品依次排；每类里 refs 写了的在前，只出现在 uses_state 或 changes 里的在后。 */
	identities: BeatIdentity[];
	/** world/core 在前（存在时），然后是 refs 里的 World 文档。 */
	world: WorldEntry[];
	contracts: { phase: "open" | "advance" | "resolve"; contract: StoryContract }[];
	intents: CreativeIntent[];
	prerequisites: StoryBeat[];
}

const bases = new WeakMap<BoundDesign, WeakMap<readonly ReadingChapter[], ReturnType<typeof buildReadingBasis>>>();
export function readingBasis(book: BoundDesign, order: readonly ReadingChapter[]) {
	let orders = bases.get(book);
	if (!orders) {
		orders = new WeakMap();
		bases.set(book, orders);
	}
	let basis = orders.get(order);
	if (!basis) {
		basis = buildReadingBasis(book, order);
		orders.set(order, basis);
	}
	return basis;
}

const IDENTITY_KINDS = ["character", "place", "resource"] as const;

function idsOf(refs: readonly string[], kind: string): string[] {
	const prefix = `${kind}:`;
	return refs.filter((ref) => ref.startsWith(prefix)).map((ref) => ref.slice(prefix.length));
}

/** 明确引用的因果前提属于复核范围，临时回读的其它片段不在这里。 */
export function beatDesign(design: BoundDesign, beat: StoryBeat): BeatDesign {
	const identities: BeatIdentity[] = [];
	for (const kind of IDENTITY_KINDS) {
		const entries = kind === "character" ? design.characters : kind === "place" ? design.places : design.resources;
		const authored = idsOf(beat.refs, kind);
		const stateOnly = idsOf(beat.stateRefs, kind).filter((id) => !authored.includes(id));
		for (const [ids, flag] of [
			[authored, false],
			[stateOnly, true],
		] as const) {
			for (const id of ids) {
				const entry = entries.find((item) => item.id === id);
				if (entry !== undefined) identities.push({ kind, entry, stateOnly: flag });
			}
		}
	}
	const core = design.world.find((entry) => entry.id === "core");
	const world = [
		...(core === undefined ? [] : [core]),
		...idsOf(beat.refs, "world")
			.filter((id) => id !== "core")
			.flatMap((id) => design.world.filter((entry) => entry.id === id)),
	];
	const contracts: BeatDesign["contracts"] = [];
	for (const phase of ["open", "advance", "resolve"] as const) {
		for (const id of beat.contracts[phase]) {
			const contract = design.contracts.find((item) => item.id === id);
			if (contract !== undefined) contracts.push({ phase, contract });
		}
	}
	const ordinals = new Map(design.story.beats.map((item) => [item.id, item.ordinal]));
	const intents = design.intents.filter((intent) => intentCoversBeat(intent, beat, ordinals));
	const refs = new Set(idsOf(beat.refs, "beat"));
	const prerequisites = design.story.beats.filter((item) => refs.has(item.id));
	return { identities, world, contracts, intents, prerequisites };
}
