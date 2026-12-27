import { readFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { sha256Buffer } from "@suiming/story";
import type { embeddingFiles } from "./story-retrieval-files.js";

type ModelFiles = typeof embeddingFiles;

/** 只加载已校验的本地字节。打开作品、按词查找时都不加载原生模块。 */
async function openModel(dir: string, files: ModelFiles, intraOpNumThreads: number) {
	async function asset(file: keyof ModelFiles) {
		const data = await readFile(join(dir, file));
		if (sha256Buffer(data) !== files[file]) throw new Error(`Invalid BGE model file: ${file}`);
		return data;
	}
	const [weights, tokenizerData, config] = await Promise.all([
		asset("onnx/model_quantized.onnx"),
		asset("tokenizer.json"),
		asset("tokenizer_config.json"),
	]);
	const [{ Tokenizer }, ort] = await Promise.all([import("@huggingface/tokenizers"), import("onnxruntime-node")]);
	const tokenizer = new Tokenizer(JSON.parse(tokenizerData.toString()), JSON.parse(config.toString()));
	const session = await ort.InferenceSession.create(weights, {
		executionProviders: ["cpu"],
		intraOpNumThreads,
		interOpNumThreads: 1,
	});
	const segments = session.inputNames.includes("token_type_ids");
	// 动态量化的输入范围随批次变化。每次只喂一段或一对，避免其他段落影响向量或打分。
	function run(tokens: readonly number[]) {
		const width = tokens.length;
		const dims = [1, width];
		return session.run({
			input_ids: new ort.Tensor("int64", BigInt64Array.from(tokens, BigInt), dims),
			attention_mask: new ort.Tensor("int64", new BigInt64Array(width).fill(1n), dims),
			...(segments ? { token_type_ids: new ort.Tensor("int64", new BigInt64Array(width), dims) } : {}),
		});
	}
	return { tokenizer, run };
}

// 分段编码与逐对打分均保持单样本输入，仅在模型内部并行。本机实测到六线程仍有收益。
export const retrievalThreads = Math.min(6, Math.max(1, availableParallelism() - 1));

/** 每个模型只开一个会话。首次查找失败后，下次可直接读到补装的文件。 */
export function localModel(directory: () => string, files: ModelFiles) {
	let active: { dir: string; model: ReturnType<typeof openModel> } | undefined;
	return async () => {
		const dir = directory();
		if (active?.dir !== dir) active = { dir, model: openModel(dir, files, retrievalThreads) };
		const current = active;
		try {
			return await current.model;
		} catch (error) {
			if (active === current) active = undefined;
			throw error;
		}
	};
}
