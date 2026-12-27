// 用公开样例、同一组已给定取舍测单次界面表达。不会调用作品工具或接触作者的作品。
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	createBuiltinModelGateway,
	JsonFileCredentialStore,
	loadModelRoutingConfig,
	useEnvironmentProxy,
} from "@suiming/runtime";
import { AuthorChoiceSchema } from "@suiming/sdk";
import { cases, matches, choiceOf, surface } from "./cases.mjs";
import { Value } from "typebox/value";

const output = process.argv[2];
if (!output) throw Error("请指定仓库外的结果目录");
await mkdir(output, { recursive: true });
useEnvironmentProxy();
const { config } = await loadModelRoutingConfig({});
const main = await createBuiltinModelGateway(config, { credentials: new JsonFileCredentialStore() }).bind("main");
const { model, provider, thinking } = main.snapshot;
if (provider !== "openai" || model !== "gpt-6.3-astra" || thinking !== "high")
	throw Error("请先把 main 设为 openai/gpt-6.3-astra high");
console.log({ model, provider, thinking });
const story = (
	await Promise.all(
		["crossing", "toll", "home"].map((id) =>
			readFile(new URL(`../../../examples/duqian/text/chapter-${id}.md`, import.meta.url), "utf8"),
		),
	)
).join("\n\n");
const count = Number(process.argv[3] ?? 2);
if (!Number.isSafeInteger(count) || count < 1) throw Error("每组重复次数必须是正整数");
for (let trial = 0; trial < count; trial++)
	for (const [i, [scenario, task]] of cases.entries()) {
		const order = ["native", "a2ui"];
		if ((i + trial) % 2) order.reverse();
		for (const mode of order) {
			const isNative = mode === "native";
			const parameters = isNative ? AuthorChoiceSchema : surface;
			const name = isNative ? "present_choices" : "present_surface";
			const start = performance.now();
			const result = await main
				.stream(
					{
						systemPrompt:
							"你是作者的小说编辑。用给定工具恰好一次，请作者决定。只输出工具调用。问题一句，每项 tradeoff 一句且不超过 40 个汉字，推荐一项。严格照用作者指定的标签和顺序，若有试写须一一对应，不可虚构引用。不复述全文。",
						messages: [{ role: "user", content: story + "\n\n" + task, timestamp: Date.now() }],
						tools: [
							{
								name,
								parameters,
								description: isNative
									? "用原生决策卡列出不同写法。"
									: "用 A2UI 1.0 呈现同一问题。Choice 是根，children 按顺序引用 Option 的唯一 id。每个写法一个 Option。",
							},
						],
					},
					{ signal: AbortSignal.timeout(155000) },
				)
				.result();
			const ms = Math.round(performance.now() - start);
			if (result.stopReason === "error" || result.stopReason === "aborted")
				throw Error(result.errorMessage?.slice(0, 200) ?? result.stopReason);
			const calls = result.content.filter((c) => c.type === "toolCall");
			const args = calls[0]?.arguments;
			const valid = calls.length === 1 && calls[0].name === name && Value.Check(parameters, args);
			const choice = valid ? (isNative ? args : choiceOf(args)) : undefined;
			const pass = matches(scenario, choice);
			const { input, output: tokens, cacheRead } = result.usage;
			const metrics = {
				scenario,
				trial,
				mode,
				model,
				thinking,
				ms,
				input,
				cacheRead,
				tokens,
				bytes: Buffer.byteLength(JSON.stringify(args ?? null)),
				valid,
				pass,
			};
			console.log(metrics);
			await writeFile(join(output, `${scenario}-${trial}-${mode}.json`), JSON.stringify({ ...metrics, args }, null, 2));
		}
	}
