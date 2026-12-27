// 传入隔离的 npm prefix，可另传 generate.mjs 结果目录。A2UI 不进入生产依赖。
// 对每份 A2UI 输出用同一份内容渲染原生卡，隔离写作内容、字数和候选数的差异。
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";
import { chromium } from "playwright";
import { Value } from "typebox/value";
import { choiceOf, matches, surface } from "./cases.mjs";

const [, , prefix, data] = process.argv;
const root = resolve("apps/workbench/src");
const library = resolve(prefix, "node_modules");
const css = resolve("apps/workbench/dist/assets");
const rows = data
	? await Promise.all(
			(await readdir(data))
				.filter((f) => f.endsWith(".json"))
				.sort()
				.map(async (file) => JSON.parse(await readFile(join(data, file), "utf8"))),
		)
	: JSON.parse(await readFile(new URL("./measurements.json", import.meta.url), "utf8")).paired;
const cases = [];
for (const mode of ["native", "a2ui"]) {
	const results = rows.filter((r) => r.mode === mode);
	assert.ok(results.length > 0, mode);
	for (const { scenario, trial, args, pass } of results) {
		const name = [scenario, trial, mode].join("-");
		assert.ok(pass, name);
		if (mode === "a2ui") assert.ok(Value.Check(surface, args), name);
		const choice = mode === "native" ? args : choiceOf(args);
		assert.ok(matches(scenario, choice), name);
		if (mode === "a2ui") cases.push({ args, choice });
	}
	const mean = (key) => results.reduce((sum, r) => sum + r[key], 0) / results.length;
	console.log(mode, {
		n: results.length,
		input: mean("input"),
		output: mean("tokens"),
		bytes: mean("bytes"),
		ms: mean("ms"),
	});
}
const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
try {
	const page = await browser.newPage({ viewport: { width: 380, height: 820 } });
	const errors = [];
	page.on("pageerror", (e) => errors.push(e.message));
	page.on("console", (msg) => {
		if (msg.type() === "error") errors.push(msg.text());
	});
	await page.route("**/*", (route) => route.abort());
	for (const path of await readdir(css)) if (path.endsWith(".css")) await page.addStyleTag({ path: join(css, path) });
	for (const extra of [false, true]) {
		const {
			outputFiles: [output],
		} = await build({
			bundle: true,
			write: false,
			minify: true,
			jsx: "automatic",
			alias: {
				"@": root,
				react: resolve("node_modules/react"),
				"react-dom": resolve("node_modules/react-dom"),
				zod: join(library, "zod"),
			},
			nodePaths: [library],
			define: { "process.env.NODE_ENV": '"production"' },
			stdin: {
				resolveDir: import.meta.dirname,
				loader: "jsx",
				contents: `
				import {createRoot} from "react-dom/client";
				import {flushSync} from "react-dom";
				import {AuthorChoiceCard} from "@/author-choice.tsx";
				${extra ? 'import {compose} from "./catalog.jsx";' : ""}
				const holder=document.createElement("main"); document.body.appendChild(holder);
				const root=createRoot(holder);
				let dispose;
				window.clearCard=()=>{flushSync(()=>root.render(null));dispose?.();dispose=undefined;};
				window.mount=(source,mode)=>{
					window.clearCard();
					const begin=performance.now();
					const {args,choice}=JSON.parse(source);
					window.actions=[];
					const reply=(name,id)=>window.actions.push([name,id]);
					const compare=()=>window.actions.push("compare");
					let element;
					if(mode==="native"){
						element=<AuthorChoiceCard choice={choice} onReply={(value,name)=>reply(name,value.options.find(o=>o.label===name).previewId)} onCompare={compare}/>;
					} ${extra ? "else {const c=compose(args,reply,compare);element=c.view;dispose=c.dispose;}" : ""}
					flushSync(()=>root.render(element));
					const height=holder.offsetHeight;
					if(!height || holder.querySelectorAll("li").length!==choice.options.length) throw Error("Incomplete renderer: "+holder.innerHTML.slice(0,380));
					return performance.now()-begin;
				};
			`,
			},
		});
		console.log("bundle", extra ? "native + A2UI" : "native", {
			min: output.contents.byteLength,
			gzip: gzipSync(output.contents).byteLength,
		});
		if (extra) await page.addScriptTag({ content: output.text });
	}
	for (const mode of ["native", "a2ui"]) {
		for (const sample of cases) {
			const { choice } = sample;
			const material = JSON.stringify(sample);
			const show = () => page.evaluate(([source, mode]) => window.mount(source, mode), [material, mode]);
			await show();
			assert.equal(await page.locator("h3").textContent(), choice.question);
			for (const option of choice.options) {
				assert.equal(await page.getByText(option.tradeoff, { exact: true }).count(), 1);
				await page.getByRole("button", { name: "填入回复：" + option.label, exact: true }).click({ timeout: 2000 });
			}
			const expected = choice.options.map((o) => [o.label, o.previewId]);
			if (choice.options[0].previewId) {
				await page.getByRole("button", { name: "比较两稿", exact: true }).click({ timeout: 2000 });
				expected.push("compare");
			}
			assert.deepEqual(await page.evaluate(() => window.actions), expected);
			const before = await page.locator("main").innerText();
			await show();
			assert.deepEqual(await page.evaluate(() => window.actions), []);
			assert.equal(await page.locator("main").innerText(), before);
		}
		console.log(mode, "首屏、回填、比较与重放均通过", cases.length);
	}
	const totals = await page.evaluate(
		(samples) => {
			const times = { native: [], a2ui: [] };
			for (let i = 0; i < 60; i++)
				for (const mode of i % 2 ? ["native", "a2ui"] : ["a2ui", "native"]) {
					let time = 0;
					for (const sample of samples) time += window.mount(sample, mode);
					if (i >= 10) times[mode].push(time / samples.length);
				}
			window.clearCard();
			return times;
		},
		cases.map((c) => JSON.stringify(c)),
	);
	for (const [mode, rows] of Object.entries(totals)) {
		rows.sort((a, b) => a - b);
		console.log(mode, { p50: rows[24], p95: rows[47] });
	}
	assert.deepEqual(errors, []);
	console.log("Chromium", browser.version());
} finally {
	await browser.close();
}
