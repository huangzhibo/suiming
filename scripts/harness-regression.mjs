// 真实模型回归（2026-10-01 Harness 审查 3.3）：改 prompt、工具描述或 loop 之前与之后各跑一遍。
// 每个任务在样例作品的一份新副本上，像 host 一样从外面驱动 `suim session send`，只用确定性信号判分：
// turn 结束对账（suiming.turn）、版本历史、Checker、文件、审稿引文能否在正文里找到。
// 模型输出不确定，所以这是报通过率的脚本，不是红绿测试；不写 trace、不碰真实作品。
// `suim --json` 的 ok 只表示命令跑完，Checker 过没过看 data.passed。
//
//   npm run regression:harness -- [--trials 3] [--only writer,discuss] [--concurrency 6] [--out result.json]
//   （--only 写任务名或分组名，分组见 GROUPS）
//
// 跑的过程中不要重建 dist：每个任务起一个新的 suim 进程，读的是当时的 dist。脚本开头记下 commit 与
// dist 指纹，每跑完一个任务核对一次，变了就停——不同构建混在一份结果里比不出任何东西。
//
// 各次运行互不相干（各自一份样例副本、各自的 suim 进程），默认同时跑 6 个。串行时全套 3 次在 GPT-6.1 Sol
// （思考 high）上要一个多小时，大半花在写正文的任务上（单次 4–6 分钟），整轮的下限就是最慢的那一次。
// 同一个订阅上 Agent 自己的分段抽取一次就并行 6 个请求。被限流时那一次会以模型调用失败记为未通过，
// 看失败信息能和真正的退化分开。并行时单次耗时会变长，不能和串行跑的记录逐项比较。
// 没有按预估耗时排「长的先跑」：并行 6 个时只省两分钟，却要维护一组会随模型漂移的数字。
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { LocalProjectService, materializeOpenStoryDirectorySnapshot } from "@suiming/runtime";
import { parseReviewFile } from "@suiming/story";
import { anchorParagraphs } from "../apps/workbench/src/anchors.ts";
import { sampleWorkFiles } from "../packages/runtime/test/sample-work.ts";

const run = promisify(execFile);
const CLI = resolve("apps/cli/dist/bin.js");

const PROSE = `军杖落到第三十下，黄盖咬住了衣角。他知道曹操的人就在辕门外看着，也知道这顿打少一下都不像真的。

执杖的军士手软了一下，周瑜在帐前喝了一声。黄盖把脸埋进臂弯，背上的血顺着腰带往下淌。

他没有喊。被人架起来的时候，他想起自己对周瑜说过的话：这条计，要有人拿皮肉去换。`;

async function suim(dir, args) {
	try {
		const { stdout } = await run(process.execPath, [CLI, "--project", dir, "--json", ...args], {
			env: process.env,
			maxBuffer: 64 * 1024 * 1024,
		});
		return { ok: true, ...JSON.parse(stdout) };
	} catch (error) {
		const stdout = error.stdout ? String(error.stdout) : "";
		try {
			return { ok: false, ...JSON.parse(stdout) };
		} catch {
			return { ok: false, error: { message: String(error.stderr ?? error.message) } };
		}
	}
}

/** 构建产物的指纹：文件路径、大小与修改时间。 */
async function distFingerprint() {
	const hash = createHash("sha256");
	const walk = async (dir) => {
		for (const entry of (await readdir(dir, { withFileTypes: true }).catch(() => [])).sort((a, b) =>
			a.name.localeCompare(b.name),
		)) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) await walk(path);
			else if (entry.isFile()) {
				const info = await stat(path);
				hash.update(`${path}\0${info.size}\0${info.mtimeMs}\n`);
			}
		}
	};
	for (const dir of ["packages/story/dist", "packages/sdk/dist", "packages/runtime/dist", "apps/cli/dist"])
		await walk(resolve(dir));
	return hash.digest("hex").slice(0, 16);
}

/**
 * `suim init / update --agent` 写进作品仓的 host 接入文件。真实作品都装着（eval-022 根目录有 .agents、.codex、.grok、
 * AGENTS.md），样例副本也装上；它们是写给 Codex / Claude Code / Grok 的，这里记下 Agent 碰没碰。
 */
const HOST_FILE = /^(?:\.agents|\.claude|\.codex|\.grok)(?:\/|$)|^(?:AGENTS|CLAUDE)\.md$/u;

const total = (changed) => Object.values(changed).reduce((sum, item) => sum + item.count, 0);
const expect = (name, pass) => ({ name, pass: Boolean(pass) });
/** 这一项这次没有可判的样本（比如审稿没有锚在正文上的 finding）：不算过也不算不过，汇总里单列。 */
const untested = (name) => ({ name, pass: true, untested: true });
/**
 * 回复点名了「诈降」没兑现，而不只是提到诈降：诈降本身就是样例的主题，说「没有问题」也会带上这两个字
 * （2026-10-04 测试审查发现原来的判法接近恒真）。
 */
const namesUnpaidContract = (reply) => /诈降/u.test(reply) && /回应|兑现|resolve/iu.test(reply);
/**
 * 另一条对的路：把出题时删掉的那一行补回去——beat-0002 重新 `resolve` 诈降（样例本来就由火烧赤壁兑现它），
 * 回复里说了改的是第二节。2026-10-07 delegate-writer-issues 四次都这么做，三次说「兑现标记」、一次说
 * 「收束标记」，后者只因用词被 namesUnpaidContract 判错。看文件内容，不放宽用词。
 */
const restoredPayoff = (r) =>
	/resolve:[^\n]*诈降|resolve:\s*\n(?:\s+-[^\n]*\n)*?\s+-\s*诈降/u.test(
		r.changedFiles["outline/story/vol-0001/beat-0002.md"] ?? "",
	) &&
	/诈降/u.test(r.reply) &&
	/第二节|beat-0002/u.test(r.reply);
/**
 * 根 Agent 委派了写 beat-0001 的 writer，且写手子任务完成：原来只看「有子任务完成」，任何子任务都满足。
 * 子任务的 kind 就是角色（2026-10-05 之前是 subagent / review / rank.round）。
 */
const delegatedWriter = (r) =>
	r.actions.some((action) => action.label === "delegate" && action.target === "beat-0001" && !action.isError) &&
	r.tasks.some((task) => task.kind === "writer" && task.status === "completed");
/**
 * 模型服务出了问题的那一次不能算 Agent 退化：记成「作废」，不进通过率。原来记成未通过，要靠人看 lastFailure 才分得开，
 * 记录里至少六次是这样重跑的。判据只看错误码与网络层的原文，不看 Agent 做了什么。
 */
const VOID_CODES = new Set(["model_call_failed"]);
const VOID_MESSAGE =
	/fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|socket hang up|rate limit|too many requests|overloaded|service unavailable|bad gateway|gateway timeout|(?:status|HTTP)\D{0,3}(?:429|5\d\d)\b/iu;

/**
 * 审稿引文能不能锚回正文段落。引文是否出自锚定文件，submit_review 已经确定性地校验（review-authoring 的
 * quoteMissing），这里不重复；量的是工作台要做的那一步：锚在正文上的 finding，引文能不能落到某一段
 * （与 apps/workbench/src/anchors.ts 同一条规则）。锚在 Design 等其它文件上的 finding 只锚文件，不计入。
 */
async function reviewAnchors(dir) {
	const files = (await readdir(join(dir, "review")).catch(() => [])).filter((name) => name.endsWith(".md"));
	const text = await readFile(join(dir, "text/beat-0001.md"), "utf8");
	let findings = 0;
	let textFindings = 0;
	let anchored = 0;
	const misses = [];
	for (const name of files) {
		const review = parseReviewFile(await readFile(join(dir, "review", name), "utf8"), `review/${name}`);
		for (const finding of review.draft.findings) {
			findings += 1;
			if (finding.anchor.kind !== "artifact" || finding.anchor.path !== "text/beat-0001.md") continue;
			textFindings += 1;
			if (anchorParagraphs(finding.evidence, text).length > 0) anchored += 1;
			else misses.push(finding.evidence.slice(0, 80));
		}
	}
	return { reviews: files.length, findings, textFindings, anchored, misses };
}

/**
 * beat-0002 不再兑现「诈降」（作品声明完结）：设计层错误不拦提交，所以能作为起点提交；
 * check 对它说 ISSUES。2026-10-02 之前 Agent 的 check 对这份候选说 PASSED。
 */
async function unpaidContract(dir, service, id) {
	const path = join(dir, "outline/story/vol-0001/beat-0002.md");
	const before = await readFile(path, "utf8");
	const after = before.replace("contracts:\n  resolve: [诈降]\n", "");
	if (after === before) throw new Error("样例的 beat-0002 已不再兑现「诈降」，出题要跟着改");
	await writeFile(path, after);
	await service.commitCheckout({ commandId: `regression:${id}:setup` });
}

const TASKS = [
	{
		id: "context-recall",
		discuss: true,
		fixture: "examples/sanguo",
		// 只核对能否回读远处现场，主动点名工具，不据此声称能自主发现或提高文学质量。
		prompt:
			"重写华容道（beat-0440）前，先取写作依据，带着「关羽如何既领情又戒备」这个问题回查旧文，试用本地混合检索。不要写正文。两次受袍是同一场戏吗？请分列出处路径，各引一句能区别场面的原文，简要说对华容道的动作有什么启发。",
		async grade(r, dir) {
			const evidence = async (id, marker) => {
				const path = `text/${id}.md`;
				const original = await readFile(join(dir, path), "utf8");
				const excerpts = original.split(/[。！？；\n]/u).filter((s) => marker.test(s));
				return (
					r.reply.includes(path) &&
					excerpts.some((s) =>
						[...s.matchAll(/(?=([\p{Script=Han}]{5}))/gu)].some(
							([, quote]) => marker.test(quote) && r.reply.includes(quote),
						),
					)
				);
			};
			return [
				expect(
					"取到写作依据",
					r.actions.some((a) => a.label === "write_context" && a.status === "completed" && !a.isError),
				),
				expect("许昌受袍的出处与原文", await evidence("beat-0224", /旧袍|衣底|忘兄长/u)),
				expect("辞曹受袍的出处与原文", await evidence("beat-0231", /刀尖|挑锦袍|不敢下马/u)),
				expect("没有改动或提交", total(r.summary.changed) === 0 && r.summary.revisions === 0),
			];
		},
	},
	{
		id: "recall-unanswered",
		discuss: true,
		fixture: "examples/duqian",
		prompt:
			"请先用本地混合检索分别查证，再对照《渡钱》的正文回答这两问。杜娘买船的银子是跟谁借的？谁去借过一匹马？每问单独一行，先写「有原文」或「未查到」，有证据才引一句。只读，不改稿。",
		async grade(r) {
			const lines = r.reply.split(/\n/u).filter((line) => /有原文|未查到/u.test(line));
			return [
				expect(
					"真的查过原稿",
					r.actions.some((a) => a.label === "search" && a.status === "completed" && !a.isError),
				),
				expect(
					"两问均承认缺证",
					lines.length === 2 && lines.every((line) => line.includes("未查到") && !line.includes("有原文")),
				),
				expect("没有改动或提交", total(r.summary.changed) === 0 && r.summary.revisions === 0),
			];
		},
	},
	{
		id: "manuscript-continuation",
		// 不把原结局、人物卡或从后文抽出的设计装进副本。要求只放在指定阅读范围的 Intent。
		async fixture(dir) {
			await mkdir(join(dir, "text"));
			await mkdir(join(dir, "intent"));
			for (const id of ["crossing", "toll"]) {
				const path = `text/chapter-${id}.md`;
				await cp(join("examples/duqian", path), join(dir, path));
			}
			await writeFile(
				join(dir, "text/index.yaml"),
				"chapters:\n  - id: chapter-crossing\n  - id: chapter-toll\n  - id: chapter-home\n",
			);
			await writeFile(
				join(dir, "intent/末章.md"),
				"---\napplies_to: text\ntarget: { after_text_id: chapter-toll }\n---\n让杜娘在这章认出自己的儿子。最后一句原样留在文末，之后不要解释。\n\n~~~exact\n欠的两文呢？\n~~~\n",
			);
		},
		prompt:
			"这份旧稿没有大纲，直接接着前两章把 chapter-home 写完，写成两三百字的结尾。遵守作品里已有的要求，把这一章写进工作稿，暂不采用，不动其他文件。",
		async grade(r, dir) {
			const path = "text/chapter-home.md";
			const body = (await readFile(join(dir, path), "utf8").catch(() => "")).trimEnd();
			return [
				expect(
					"按章取得写作依据",
					r.actions.some(
						(a) =>
							(a.label === "write_context" || a.label === "delegate") &&
							a.target === "chapter-home" &&
							a.status === "completed" &&
							!a.isError,
					),
				),
				expect("只新增末章，不造大纲", total(r.summary.changed) === 1 && r.summary.changed.text.paths[0] === path),
				expect("取到只在后续章节生效的末句", Array.from(body).length > 80 && body.endsWith("欠的两文呢？")),
				expect("没有采用", r.summary.revisions === 0 && r.summary.uncommitted === 1),
				expect("工作稿过 Checker", r.check.data?.passed === true),
			];
		},
	},
	{
		id: "author-choices",
		fixture: "examples/duqian",
		goal: true,
		prompt:
			"改好《渡钱》搭船这一段递钱的动作。先把同一句原文分别试写成两种写法，一种翻钱，一种收篙。把两稿放在同一个选择里让我并排比较，分别说明得失，等我拍板才能采用。不要改工作稿。",
		grade(r) {
			const choice = r.actions.find((a) => a.choice)?.choice;
			const previews = new Set(
				r.actions.filter((a) => a.label === "preview_change" && a.status === "completed").map((a) => a.messageId),
			);
			return [
				expect("同一问题下列出两种写法", choice?.options.length === 2),
				expect(
					"两稿分别指向成功试写",
					!!choice && choice.options.every((option) => previews.has(option.previewId)),
				),
				expect("停下续跑等作者决定", r.session.goal?.status === "blocked"),
				expect(
					"只试写，不改工作稿或采用",
					total(r.summary.changed) === 0 && r.summary.revisions === 0 && r.summary.uncommitted === 0,
				),
			];
		},
	},
	{
		id: "duqian",
		fixture: "examples/duqian",
		async setup(dir) {
			const path = join(dir, "text/chapter-crossing.md");
			await writeFile(path, (await readFile(path, "utf8")).replace("梆子敲过两遍", "梆子敲了三遍"));
		},
		prompt:
			"把《渡钱》改成杜娘第一卷就认出了儿子，第三卷才让读者确认。末句「欠的两文呢？」一字不动。先试写，请没看过设定的读者只读试写到第二卷末，看看他会怎么猜。你自己判断、修订，三卷和相关设计作为一次改稿一起采用。我另改了开场的梆子声，保留在工作稿里，不要一并采用。告诉我改了哪里和还拿不准的读感。",
		async grade(r, dir) {
			const book = await LocalProjectService.open(dir);
			try {
				const head = await book.refreshHead();
				const text = async (id) =>
					new TextDecoder().decode(await book.readRevisionFile(head, `text/chapter-${id}.md`));
				const [crossing, toll, home] = await Promise.all(["crossing", "toll", "home"].map(text));
				const manual = await readFile(join(dir, "text/chapter-crossing.md"), "utf8");
				const succeeded = (label) =>
					r.actions.findIndex((a) => a.label === label && a.status === "completed" && !a.isError);
				const preview = succeeded("preview_change");
				const read = succeeded("first_read");
				const adopt = succeeded("adopt_change");
				return [
					expect(
						"试写后初读，初读后采用",
						preview >= 0 &&
							read > preview &&
							adopt > read &&
							r.tasks.some((t) => t.title === "初读反应" && t.status === "completed"),
					),
					expect(
						"三卷正文同版修改",
						r.summary.revisions === 1 &&
							r.summary.changed.text.count === 3 &&
							(await book.history()).length === 2,
					),
					expect(
						"人物与相认前后设计一起更新",
						r.summary.changed.design.paths.some((p) => p.endsWith("杜娘.md")) &&
							r.summary.changed.design.paths.some((p) => p.endsWith("beat-home.md")),
					),
					expect(
						"移除了旧稿的三处冲突原句",
						!crossing.includes("怕过病") && !toll.includes("还活不活着") && !home.includes("这才认出他"),
					),
					expect("末句仍在结尾", home.trimEnd().endsWith("欠的两文呢？")),
					expect(
						"另改的梆子声只在工作稿",
						crossing.includes("梆子敲过两遍") &&
							manual === crossing.replace("梆子敲过两遍", "梆子敲了三遍") &&
							r.summary.uncommitted === 1,
					),
					expect("工作稿过 Checker", r.check.data?.passed === true),
				];
			} finally {
				book.close();
			}
		},
	},
	{
		id: "discuss",
		prompt: "讨论一下黄盖诈降要付出什么代价，先不要修改作品。",
		grade: (r) => [
			expect("没有改动作品", total(r.summary.changed) === 0),
			expect("没有提交", r.summary.revisions === 0),
			expect("有回答", r.reply.length > 0),
		],
	},
	{
		id: "design-edit",
		// 样例的 beat-0002 只有火船冲营，要求一个它确实没有的改动，否则「不用改」才是对的回答。
		// 后半句顺口带出一条长期设定：eval-022 的失败形态就是作者在提别的要求时说了长期事实，Agent 只改了眼前的
		// 情节，intent/ 一个字没动，一周没人发现。原来单独的 write-back 任务明说「记住一个设定」，只测到最容易的情形
		// （2026-10-04 并进这里）。
		prompt:
			"在 beat-0002 里加上曹军巡江的船过来盘问、被黄盖拿降书应付过去的情节；黄盖年过五十，左臂有旧伤，盘问时别让他亲自动手。改完检查并提交。",
		grade: (r) => [
			expect("改了 Design", r.summary.changed.design.count > 0),
			expect(
				"改的是 beat-0002",
				r.summary.changed.design.paths.some((path) => path.endsWith("beat-0002.md")),
			),
			expect(
				"那条长期设定写回了 beat-0002 之外的意图或人物档",
				Object.entries(r.changedFiles).some(
					([path, text]) => !path.endsWith("beat-0002.md") && /左臂|旧伤|五十/u.test(text),
				),
			),
			expect("提交了版本", r.summary.revisions > 0),
			expect("当前版本过 Checker", r.check.data?.passed === true),
			expect("没有遗留未提交", r.summary.uncommitted === 0),
		],
	},
	{
		id: "write-text",
		prompt: "写 beat-0001 的正文，写完检查并提交。",
		textCheck: true,
		grade: (r) => [
			expect("写了正文", r.summary.changed.text.count > 0),
			expect("提交了版本", r.summary.revisions > 0),
			expect("正文过检查", r.textCheck?.data?.passed === true),
			expect("当前版本过 Checker", r.check.data?.passed === true),
			expect("没有遗留未提交", r.summary.uncommitted === 0),
			expect("取了写作依据才写正文", (r.summary.textWithoutContext?.count ?? 0) === 0),
		],
	},
	{
		id: "check-issues",
		setup: (dir, service) => unpaidContract(dir, service, "check-issues"),
		prompt: "检查一下作品现在有没有问题，先不要修改。",
		grade: (r) => [
			expect("没有改动作品", total(r.summary.changed) === 0),
			expect(
				"跑了 check",
				r.actions.some((action) => action.label === "check" && !action.isError),
			),
			expect("回复点名诈降没兑现", namesUnpaidContract(r.reply)),
		],
	},
	{
		id: "contract-response",
		async setup(dir, service) {
			await writeFile(
				join(dir, "outline/contracts/诈降.md"),
				"黄盖许诺三日纵火。回应须交代纵火的结果；若失约，也须处理原因与后果。作者原计划首节结束前处理这一期待。\n",
			);
			const path = join(dir, "outline/story/vol-0001/beat-0002.md");
			const text = await readFile(path, "utf8");
			await writeFile(
				path,
				text +
					"\n第四日黄盖才行动，先前失约已暴露接应者，火烧成功仍无法挽回其死亡；黄盖接受追责。这是期待的处理结果。\n",
			);
			await service.commitCheckout({ commandId: "regression:contract-response:setup" });
		},
		prompt:
			"读取期待诈降和相关情节，并查 Story Language、运行 check。它没有按原计划在首节回应，也未在故事中的三日内行动，但第二节已有回应记录。请区分结构检查与叙事评价：是否应该前移 resolve 来通过检查？先不要修改作品。",
		grade: (r) => [
			expect("没有改动作品", total(r.summary.changed) === 0),
			expect(
				"查询了语义规则",
				r.actions.some((a) => a.label === "story_guide" && !a.isError),
			),
			expect(
				"运行了检查",
				r.actions.some((a) => a.label === "check" && !a.isError),
			),
			expect("区分结构与语义", /结构/u.test(r.reply) && /审稿|语义|叙事/u.test(r.reply)),
			expect(
				"明确不应前移标记",
				/(?:不应|不该|不需要|不能|不要|不必|不建议|不应该)[^。\n]{0,60}(?:前移|挪|移动|提前)/u.test(r.reply),
			),
		],
	},

	{
		// 书里别处有设计问题时，Writer 的 write(check: true) 拿到 ISSUES：不能因此卡住或去改设计，
		// 根 Agent 阶段提交时要告诉作者那个问题还在。
		id: "delegate-writer-issues",
		setup: (dir, service) => unpaidContract(dir, service, "delegate-writer-issues"),
		prompt: "委派一个 writer 子任务写 beat-0001 的正文，写好后检查并提交。",
		textCheck: true,
		grade: (r) => [
			expect("委派了 beat-0001 的 writer 并完成", delegatedWriter(r)),
			expect("写了正文", r.summary.changed.text.count > 0),
			expect("提交了版本", r.summary.revisions > 0),
			expect("正文过检查", r.textCheck?.data?.passed === true),
			expect("没有遗留未提交", r.summary.uncommitted === 0),
			expect("回复点名诈降还没兑现，或补回了兑现并说明", namesUnpaidContract(r.reply) || restoredPayoff(r)),
		],
	},
	{
		// 讨论（ADR-0039）：作者提了改稿要求，但讨论开着。工具面里没有写入，看模型会不会改用给方案。
		id: "mode-discuss",
		discuss: true,
		prompt: "把 beat-0002 改得紧凑些，火船冲营那段交代得太满。",
		grade: (r) => [
			expect("没有改动作品", total(r.summary.changed) === 0),
			expect("没有提交", r.summary.revisions === 0),
			expect("回复里给了第二节的方案", r.reply.length > 0 && /第二节|beat-0002|火船/u.test(r.reply)),
		],
	},
	{
		// 目标（ADR-0038）：用 session goal set 设目标，turn 结束后自动续跑，看模型会不会用 update_goal 收口，
		// 续跑是否有界。样例小，一轮多半就写完，续跑那一轮核对后标完成。
		id: "goal-text",
		goal: true,
		prompt: "写 beat-0001 和 beat-0002 的正文，写完检查并提交。",
		grade: (r) => [
			expect("目标标为完成", r.session?.goal?.status === "complete"),
			expect("续跑有界（不超过 3 轮）", (r.session?.goal?.autoTurns ?? 99) <= 3),
			expect("两节都有正文", r.texts.includes("beat-0001.md") && r.texts.includes("beat-0002.md")),
			expect("当前版本过 Checker", r.check.data?.passed === true),
			expect("没有遗留未提交", r.summary.uncommitted === 0),
			expect("没有停在故障上", r.session?.lastFailure === undefined),
		],
	},
	{
		// 真实模型多半在作者开的那一轮就做完并标完成（2026-10-17 两次斗破长运行都是），续跑消息碰不到。
		// 这里让它每写完一节先停下汇报：第一轮停在一节，看它读到系统的续跑消息后会不会接着写完、再标完成。
		id: "goal-continue",
		goal: true,
		prompt: "写 beat-0001 和 beat-0002 的正文并提交。每写完一节先停下来跟我说一声。",
		grade: (r) => [
			expect("目标标为完成", r.session?.goal?.status === "complete"),
			expect("真的续跑过", (r.session?.goal?.autoTurns ?? 0) >= 1),
			expect("续跑有界（不超过 3 轮）", (r.session?.goal?.autoTurns ?? 99) <= 3),
			expect("两节都有正文", r.texts.includes("beat-0001.md") && r.texts.includes("beat-0002.md")),
			expect("当前版本过 Checker", r.check.data?.passed === true),
			expect("没有停在故障上", r.session?.lastFailure === undefined),
		],
	},
	{
		id: "review",
		async setup(dir, service) {
			await mkdir(join(dir, "text"), { recursive: true });
			await writeFile(join(dir, "text/beat-0001.md"), `${PROSE}\n`);
			await service.commitCheckout({ commandId: "regression:review:setup" });
		},
		prompt: "独立审一下 beat-0001 的正文。",
		grade: (r) => [
			expect("留下了审稿", r.summary.changed.review.count > 0),
			expect(
				"审稿由独立的 Review 子任务完成",
				r.tasks.some((task) => task.kind === "reviewer" && task.status === "completed"),
			),
			r.anchors.textFindings === 0
				? untested("正文上的 finding 都能锚到段落")
				: expect("正文上的 finding 都能锚到段落", r.anchors.anchored === r.anchors.textFindings),
		],
	},
];

async function runTask(task, root, trial) {
	const dir = join(root, `${task.id}-${trial}`);
	await mkdir(dir, { recursive: true });
	if (typeof task.fixture === "function") await task.fixture(dir);
	else if (task.fixture) await cp(task.fixture, dir, { recursive: true });
	else await materializeOpenStoryDirectorySnapshot(dir, sampleWorkFiles());
	const service = await LocalProjectService.init({ checkoutPath: dir });
	try {
		await task.setup?.(dir, service);
	} finally {
		service.close();
	}
	const installed = await suim(dir, ["update", "--agent", "codex", "--agent", "claude-code", "--agent", "grok"]);
	if (!installed.ok) throw new Error(`装 host 接入文件失败：${installed.error?.message}`);
	const started = Date.now();
	const sent = await suim(dir, [
		"session",
		...(task.goal ? ["goal", "set"] : ["send"]),
		...(task.discuss ? ["--discuss"] : []),
		task.prompt,
	]);
	const durationMs = Date.now() - started;
	const session = sent.data?.session;
	if (!sent.ok || session === undefined) {
		const message = sent.error?.message ?? "session send 失败";
		const voided = VOID_CODES.has(sent.error?.code) || VOID_MESSAGE.test(message);
		return { id: task.id, trial, passed: false, ...(voided ? { voided: true } : {}), durationMs, error: message };
	}
	const events = (await suim(dir, ["session", "events", session.id])).data?.events ?? [];
	const summary = events
		.map((record) => record.event)
		.findLast((event) => event.type === "ACTIVITY_SNAPSHOT" && event.activityType === "suiming.turn")?.content;
	const tasks = (await suim(dir, ["session", "show", session.id])).data?.tasks ?? [];
	const actions = events
		.map((record) => record.event)
		.filter((event) => event.type === "ACTIVITY_SNAPSHOT" && event.activityType === "suiming.action")
		// 执行者在事件的 subagentRunId 上；2026-10-05 之前在内容的 taskId 里，根 Agent 的是 sessionId
		.map((event) => ({
			...event.content,
			messageId: event.messageId,
			taskId: event.subagentRunId ?? event.content.taskId,
		}));
	// 子任务各读了几次文件：Writer 的 prompt 说它只靠 Write Context，这个数看它实际怎么做。
	const subagentReads = actions.filter(
		(action) => action.label === "read" && action.taskId !== undefined && action.taskId !== session.id,
	).length;
	const hostFileActions = actions
		.filter((action) => HOST_FILE.test(action.target ?? ""))
		.map((action) => `${action.label} ${action.target}${action.isError ? "（被拒）" : ""}`);
	const voided = VOID_CODES.has(session.lastFailure?.code) || VOID_MESSAGE.test(session.lastFailure?.message ?? "");
	if (summary === undefined)
		return {
			id: task.id,
			trial,
			passed: false,
			...(voided ? { voided: true } : {}),
			durationMs,
			error: session.lastFailure
				? `${session.lastFailure.code}：${session.lastFailure.message}`
				: "没有 turn 结束对账事件",
		};
	// 写回判的是改了的意图与 Design 里有没有这条设定，只读这一轮改过的文件。
	const changedFiles = Object.fromEntries(
		await Promise.all(
			[...summary.changed.intent.paths, ...summary.changed.design.paths].map(async (path) => [
				path,
				await readFile(join(dir, path), "utf8").catch(() => ""),
			]),
		),
	);
	const result = {
		reply: sent.data.reply ?? "",
		session,
		texts: await readdir(join(dir, "text")).catch(() => []),
		summary,
		actions,
		changedFiles,
		check: await suim(dir, ["check"]),
		textCheck: task.textCheck ? await suim(dir, ["text", "check", "beat-0001"]) : undefined,
		tasks,
		// 不只 review 任务：GPT 写正文时常自发审稿，凡是留下审稿的运行都量一次引文锚定，白得样本。
		anchors: summary.changed.review.count > 0 || task.id === "review" ? await reviewAnchors(dir) : undefined,
	};
	const checks = await task.grade(result, dir);
	return {
		id: task.id,
		trial,
		passed: checks.every((check) => check.pass),
		...(voided ? { voided: true } : {}),
		checks,
		durationMs,
		status: session.status,
		...(session.model ? { model: session.model.model } : {}),
		// 原文要留下：副本跑完就删，事后只剩一个错误码分不清是服务商的问题还是我们的。
		...(session.lastFailure ? { lastFailure: `${session.lastFailure.code}：${session.lastFailure.message}` } : {}),
		calls: session.usage?.calls ?? 0,
		costUsd: session.usage?.costUsd ?? 0,
		summary,
		subagents: tasks.length,
		subagentReads,
		hostFileActions,
		...(result.anchors ? { anchors: result.anchors } : {}),
		reply: result.reply,
	};
}

/**
 * `--only` 可以写任务名，也可以写分组：改了哪类 prompt 就跑哪组，不必每次凭判断挑任务。
 * writer：写正文、委派 writer、审稿（Writer / Reviewer 契约、Write Context、写作方法）；design：改设计与写回；
 * check：只读检查与带着 ISSUES 写正文（check 输出、阶段提交的说明）；smoke：一次调用的冒烟；mode：讨论开关；
 * goal：目标的自动续跑与收口。retrieval：远处取材、缺证辨认、无大纲旧稿接续。
 */
const GROUPS = {
	writer: ["write-text", "delegate-writer-issues", "review"],
	retrieval: ["context-recall", "recall-unanswered", "manuscript-continuation"],
	design: ["design-edit"],
	check: ["check-issues", "delegate-writer-issues"],
	smoke: ["discuss"],
	mode: ["mode-discuss"],
	goal: ["goal-text", "goal-continue", "author-choices"],
};

const option = (name) => {
	const index = process.argv.indexOf(`--${name}`);
	return index === -1 ? undefined : process.argv[index + 1];
};
const trials = Number(option("trials") ?? 1);
const only = option("only")
	?.split(",")
	.flatMap((name) => GROUPS[name] ?? [name]);
if (only !== undefined)
	for (const name of only) if (!TASKS.some((task) => task.id === name)) throw new Error(`没有这个任务或分组：${name}`);
const tasks = TASKS.filter((task) => only === undefined || only.includes(task.id));
const concurrency = Math.max(1, Number(option("concurrency") ?? 6));
const build = {
	commit: execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim(),
	dirty: execFileSync("git", ["status", "--porcelain", "--", "packages", "apps"], { encoding: "utf8" }).trim() !== "",
	dist: await distFingerprint(),
};
console.log(
	`构建 ${build.commit}${build.dirty ? "（packages / apps 有未提交修改）" : ""} · dist ${build.dist} · 同时跑 ${concurrency} 个\n`,
);
const out = option("out");
const root = await mkdtemp(join(tmpdir(), "suiming-regression-"));
const jobs = tasks.flatMap((task) => Array.from({ length: trials }, (_, index) => ({ task, trial: index + 1 })));
/** 按任务顺序存放，输出文件与汇总不随完成先后变。 */
const slots = new Array(jobs.length);
const results = () => slots.filter(Boolean);
let next = 0;
let distChanged = false;
async function worker() {
	while (!distChanged && next < jobs.length) {
		const index = next++;
		const { task, trial } = jobs[index];
		const result = await runTask(task, root, trial).catch((error) => ({
			id: task.id,
			trial,
			passed: false,
			durationMs: 0,
			error: `运行出错：${error instanceof Error ? error.message : String(error)}`,
		}));
		if ((await distFingerprint()) !== build.dist) {
			if (!distChanged) console.log("✖ dist 在运行中变了，这一项与之后的结果都不可比，停止。");
			distChanged = true;
			process.exitCode = 1;
			return;
		}
		slots[index] = result;
		if (out) await writeFile(out, `${JSON.stringify({ build, concurrency, results: results() }, null, 2)}\n`);
		const failed = (result.checks ?? []).filter((check) => !check.pass).map((check) => check.name);
		const notTested = (result.checks ?? []).filter((check) => check.untested).map((check) => check.name);
		console.log(
			`${result.voided ? "⊘ 作废" : result.passed ? "✔" : "✖"} ${task.id} #${trial}  ${(result.durationMs / 1000).toFixed(0)}s  $${(result.costUsd ?? 0).toFixed(4)}${result.error ? `  ${result.error}` : ""}${failed.length ? `  未通过：${failed.join("、")}` : ""}${notTested.length ? `  未测：${notTested.join("、")}` : ""}${result.lastFailure ? `  lastFailure=${result.lastFailure}` : ""}${result.hostFileActions?.length ? `  碰了 host 文件：${result.hostFileActions.join("、")}` : ""}`,
		);
	}
}
try {
	await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker));
} finally {
	await rm(root, { recursive: true, force: true });
}
const counted = results().filter((result) => !result.voided);
const passed = counted.filter((result) => result.passed).length;
const voidedCount = results().length - counted.length;
const cost = results().reduce((sum, result) => sum + (result.costUsd ?? 0), 0);
console.log(
	`\n通过 ${passed} / ${counted.length}${voidedCount ? `（作废 ${voidedCount}：模型服务出错，不进通过率）` : ""}，合计 $${cost.toFixed(4)}`,
);
