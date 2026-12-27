import { homedir } from "node:os";
import { join } from "node:path";

/** 安装和离线推理使用同一组已核对的模型文件。 */
export const embeddingFiles = {
	"tokenizer.json": "48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26",
	"tokenizer_config.json": "e6f3b96db926a37d4039995fbf5ad17de158dfb8f6343d607e4dbaad18d75f5a",
	"onnx/model_quantized.onnx": "15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc",
};

export function embeddingDirectory(): string {
	return process.env.SUIMING_EMBEDDING_DIR?.trim() || join(homedir(), ".suiming", "models", "bge-small-zh-v1.5");
}

export const rerankerFiles = {
	"tokenizer.json": "48564c5c7d3fa64d85d95e65414a542385f88b0f128fd8d4163fd7a57f2be05c",
	"tokenizer_config.json": "a1d6bc8734a6f635dc158508bef000f8e2e5a759c7d92f984b2c86e5ff53425b",
	"onnx/model_quantized.onnx": "dd98f3e67837d23210a6b7550c08cced4f61845b940ac45be3565840a10f3244",
};

export function rerankerDirectory(): string {
	return process.env.SUIMING_RERANKER_DIR?.trim() || join(homedir(), ".suiming", "models", "bge-reranker-base");
}
