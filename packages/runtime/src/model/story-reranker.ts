import { availableParallelism } from "node:os";
import { rerankerDirectory, rerankerFiles } from "./story-retrieval-files.js";
import { localModel } from "./story-retrieval-model.js";

export interface StoryReranker {
	/** 每段一个原始 logit，分数越大越相关。模型只拿到本次允许读取的文字。 */
	score(query: string, passages: readonly string[], signal?: AbortSignal): Promise<number[]>;
}

// 在本机实测到六线程仍能缩短等待。给前台留出处理能力，逐对打分不同时启动多次推理。
export const rerankerThreads = Math.min(6, Math.max(1, availableParallelism() - 1));
const loadModel = localModel(rerankerDirectory, rerankerFiles, rerankerThreads);

export const localStoryReranker: StoryReranker = {
	async score(query, passages, signal) {
		signal?.throwIfAborted();
		const { tokenizer, run } = await loadModel();
		const ids = (s: string) => tokenizer.encode(s, { add_special_tokens: false }).ids;
		const question = ids(query);
		const scores: number[] = [];
		for (const passage of passages) {
			signal?.throwIfAborted();
			// XLM-R 句对 <s> Q </s></s> P </s>。超长问题保留首尾和至少 380 个原文 token 的空间。
			const body = ids(passage);
			const budget = Math.max(128, 508 - body.length);
			const q =
				question.length <= budget
					? question
					: [...question.slice(0, Math.ceil(budget / 2)), ...question.slice(-Math.floor(budget / 2))];
			const tokens = [0, ...q, 2, 2, ...body.slice(0, 508 - q.length), 2];
			const { logits } = await run(tokens);
			signal?.throwIfAborted();
			if (!(logits?.data instanceof Float32Array) || logits.data.length !== 1)
				throw new Error("Unexpected BGE reranker output");
			scores.push(logits.data[0] as number);
		}
		return scores;
	},
};
