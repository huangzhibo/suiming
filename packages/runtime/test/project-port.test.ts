import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { StoryProjectPort } from "../src/agent/project-port.js";
import type { LocalProjectService } from "../src/local/local-project-service.js";

/** LocalProjectService 以结构类型实现作品端口。 */
const localSatisfiesPort: (service: LocalProjectService) => StoryProjectPort = (service) => service;
void localSatisfiesPort;

test("创作工具与 Pi 扩展只依赖作品端口，不能反向引用 Local 的具体实现", () => {
	for (const directory of ["agent", "durable"]) {
		const root = fileURLToPath(new URL(`../src/${directory}/`, import.meta.url));
		const offenders = readdirSync(root).filter(
			(file) => file.endsWith(".ts") && /from ["']\.\.\/local\//u.test(readFileSync(root + file, "utf8")),
		);
		assert.deepEqual(offenders, []);
	}
});
