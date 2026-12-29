import { execFileSync, spawnSync } from "node:child_process";
import { cp, glob, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { release, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { packager } from "@electron/packager";

// 从 npm 已锁定并安装的桌面生产依赖闭包取包；不再解析一次 semver，也不把整个工作仓送进安装包。
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
if (process.platform !== "darwin") throw new Error("macOS 预览包需要在 macOS 上构建和验收。");
const output = resolve(process.argv[2] ?? join(root, "dist/macos"));
const desktop = JSON.parse(await readFile(join(root, "apps/desktop/package.json"), "utf8"));
const electron = JSON.parse(await readFile(join(root, "node_modules/electron/package.json"), "utf8"));
// Packager 会自动找同名的 .icon。两份资源分开命名，只有 macOS 26 + Xcode 26 起才编译分层图标。
const icons = [join(root, "apps/desktop/assets/Suiming.icns")];
if (Number(release().split(".")[0]) >= 25) {
	const xcode = spawnSync("xcodebuild", ["-version"], { encoding: "utf8" });
	if (Number(/^Xcode (\d+)/.exec(xcode.stdout)?.[1]) >= 26) icons.push(join(root, "apps/desktop/assets/AppIcon.icon"));
}
const stage = await mkdtemp(join(tmpdir(), "suiming-package-"));
try {
	const dependencies = execFileSync(
		"npm",
		["ls", "--omit=dev", "--all", "--parseable", "--workspace", "@suiming/desktop"],
		{
			cwd: root,
			encoding: "utf8",
			maxBuffer: 8 * 1024 * 1024,
		},
	)
		.trim()
		.split("\n")
		.filter((path) => path !== root);
	// npm 会把版本不同的间接依赖放在 workspace 自己的 node_modules 下。
	// 安装包没有 workspace 符号链接，这些依赖须跟随所属的包移动，不能提升到根目录。
	const workspaces = new Map();
	const external = [];
	for (const source of dependencies) {
		const actual = await realpath(source);
		if (relative(root, actual).split("/").includes("node_modules")) {
			external.push(source);
			continue;
		}
		const workspace = relative(root, actual);
		if (!/^(apps|packages)\/[^/]+$/u.test(workspace)) throw new Error(`无法定位工作区包 ${workspace}`);
		const destination = join(stage, workspace === "apps/desktop" ? workspace : relative(root, source));
		workspaces.set(actual, destination);
		await mkdir(destination, { recursive: true });
		await cp(join(actual, "package.json"), join(destination, "package.json"));
		// 增量编译不会移除已删除的模块。只装入本次源码对应的 JS，避免旧执行器随 dist 残留进包。
		for await (const file of glob("**/*.ts", { cwd: join(actual, "src"), exclude: ["**/*.d.ts"] })) {
			const script =
				file === "preload.ts" && workspace === "apps/desktop" ? "preload.cjs" : file.replace(/\.ts$/u, ".js");
			await cp(join(actual, "dist", script), join(destination, "dist", script));
		}
	}
	for (const source of external) {
		const parent = [...workspaces.keys()].find((dir) => source.startsWith(`${dir}/node_modules/`));
		const destination = join(parent ? workspaces.get(parent) : stage, relative(parent ?? root, source));
		await mkdir(dirname(destination), { recursive: true });
		await cp(source, destination, {
			recursive: true,
			dereference: true,
			filter: (path) => {
				if (path.endsWith("/node_modules")) return false;
				// npm 的 ONNX 包同时带多种系统的本机库。桌面只装本机平台，动态库需与绑定同目录。
				// Darwin 绑定链接的是 libonnxruntime.1.dylib，完整版本号的副本无需再打包。
				if (/\/onnxruntime-node\/bin\/.*\/libonnxruntime\.\d+\.\d+\.\d+\.dylib$/u.test(path)) return false;
				const platform = path.match(/\/onnxruntime-node\/bin\/napi-v\d+\/([^/]+)(?:\/([^/]+))?/u);
				return !platform || (platform[1] === process.platform && (!platform[2] || platform[2] === process.arch));
			},
		});
	}
	await cp(join(root, "apps/workbench/dist"), join(stage, "apps/workbench/dist"), {
		recursive: true,
		filter: (path) => !path.endsWith(".map"),
	});
	await cp(join(root, "LICENSE"), join(stage, "LICENSE"));
	await writeFile(
		join(stage, "package.json"),
		JSON.stringify(
			{
				name: "suiming",
				productName: "Suiming",
				version: desktop.version,
				type: "module",
				main: "apps/desktop/dist/bin.js",
				license: "MIT",
				suimingBuild: {
					commit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
					dirty: Boolean(execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).trim()),
				},
			},
			null,
			2,
		),
	);
	const paths = await packager({
		dir: stage,
		out: output,
		name: "Suiming",
		executableName: "Suiming",
		appBundleId: "org.suiming.desktop",
		appCategoryType: "public.app-category.productivity",
		icon: icons,
		platform: "darwin",
		arch: process.arch,
		electronVersion: electron.version,
		...(process.env.ELECTRON_ZIP_DIR ? { electronZipDir: process.env.ELECTRON_ZIP_DIR } : {}),
		asar: { unpackDir: "**/onnxruntime-node/bin" },
		prune: false,
		overwrite: true,
	});
	const app = join(paths[0], "Suiming.app");
	const zip = join(output, `Suiming-${desktop.version}-macOS-${process.arch}.zip`);
	await rm(zip, { force: true });
	execFileSync("ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", app, zip]);
	console.log(`macOS 本机构建（未签名、未公证）：\n${app}\n${zip}`);
} finally {
	await rm(stage, { recursive: true, force: true });
}
