import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";

// 共用 Node 测试进程，窗口与临时作品仍逐例隔离。只改一条路径时可按文件名选跑。
const directory = "apps/desktop/test";
const suffix = ".test.ts";
const files = readdirSync(directory)
	.filter((name) => name.endsWith(suffix))
	.sort();
const requested = [...new Set(process.argv.slice(2))];
const selected = requested.length ? requested.map((name) => name + suffix) : files;
const missing = selected.filter((file) => !files.includes(file));
if (missing.length || !selected.length) {
	console.error(
		`找不到桌面测试 ${missing.join("、")}。可用名称为 ${files.map((file) => file.slice(0, -suffix.length)).join("、")}`,
	);
	process.exitCode = 1;
} else {
	const result = spawnSync(
		process.execPath,
		[
			"--import",
			"tsx",
			"--test",
			"--test-isolation=none",
			"--test-concurrency=1",
			...selected.map((file) => join(directory, file)),
		],
		{ stdio: "inherit" },
	);
	if (result.error) throw result.error;
	process.exitCode = result.status ?? 1;
}
