import { fauxAssistantMessage as assistant } from "@earendil-works/pi-ai";

/** faux 的缺省结束原因恒为 stop。带工具的回复使用实际 provider 的 toolUse 协议。 */
export function fauxAssistantMessage(...args: Parameters<typeof assistant>) {
	const message = assistant(...args);
	if (message.stopReason === "stop" && message.content.some((part) => part.type === "toolCall"))
		message.stopReason = "toolUse";
	return message;
}
