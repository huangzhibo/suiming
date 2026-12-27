import { AuthorChoiceSchema, choiceProblem } from "@suiming/sdk";
import { Type } from "typebox";
import { Value } from "typebox/value";

export const cases = [
	[
		"draft",
		"比较同一处的两份试写。依次给出『翻钱』，试写编号 action_22，把两文翻得字朝下，和『收篙』，试写编号 action_24，杜娘慢慢收了篙。",
		["翻钱", "收篙"],
		["action_22", "action_24"],
	],
	[
		"volumes",
		"调整三卷节奏。依次给出『首卷埋线』『次卷起疑』『末卷再认』，说明如何改前两卷内心独白并仍让读者到第三卷才确认。没有试写。",
		["首卷埋线", "次卷起疑", "末卷再认"],
		[],
	],
	[
		"knowledge",
		"读者、杜娘和差役知道的事不同。比较两条叙事视角，依次给出『跟着差役』『跟着杜娘』，说清各自能看到和不能确定的事。没有试写。",
		["跟着差役", "跟着杜娘"],
		[],
	],
];
const strict = { additionalProperties: false };
const id = Type.String({ minLength: 1 });
const item = AuthorChoiceSchema.properties.options.items.properties;
const catalogId = "suiming:author-choices";
export const surface = Type.Object(
	{
		version: Type.Literal("1.0"),
		createSurface: Type.Object(
			{
				surfaceId: id,
				catalogId: Type.Literal(catalogId),
				components: Type.Array(
					Type.Union([
						Type.Object(
							{
								id: Type.Literal("root"),
								component: Type.Literal("Choice"),
								question: AuthorChoiceSchema.properties.question,
								children: Type.Array(id, { minItems: 2 }),
							},
							strict,
						),
						Type.Object({ id, component: Type.Literal("Option"), ...item }, strict),
					]),
					{ minItems: 3 },
				),
			},
			strict,
		),
	},
	strict,
);
export function choiceOf(args) {
	const nodes = args.createSurface.components;
	const root = nodes.find((n) => n.id === "root");
	if (
		!root ||
		root.component !== "Choice" ||
		new Set(nodes.map((n) => n.id)).size !== nodes.length ||
		root.children.length !== nodes.length - 1 ||
		new Set(root.children).size !== root.children.length
	)
		return;
	const options = root.children.map((id) => {
		const node = nodes.find((n) => n.id === id);
		if (node?.component !== "Option") return;
		const { component, id: _, ...rest } = node;
		return rest;
	});
	return { question: root.question, options };
}
export function matches(scenario, choice) {
	const [, , labels, previews] = cases.find(([name]) => name === scenario);
	return (
		!!choice &&
		Value.Check(AuthorChoiceSchema, choice) &&
		!choiceProblem(choice) &&
		choice.options.length === labels.length &&
		choice.options.every((o, k) => o.label === labels[k] && o.previewId === (previews[k] ?? null)) &&
		choice.options.filter((o) => o.recommended).length === 1
	);
}
