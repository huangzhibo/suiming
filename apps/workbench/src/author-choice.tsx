import type { AuthorChoice } from "@suiming/sdk";
import { Columns2 } from "lucide-react";
import { Button } from "@/components/ui/button";

/** 展示一项真实取舍。作者可以自己写回复，也可以先填入一个方向再改。 */
export function AuthorChoiceCard({
	choice,
	onReply,
	onCompare,
	onPreview,
}: {
	choice: AuthorChoice;
	onReply: ((choice: AuthorChoice, label: string) => void) | undefined;
	onCompare(): void;
	onPreview(id: string): void;
}) {
	const previews = choice.options.filter((option) => option.previewId);
	const count = previews.length;
	const single = count === 1 ? previews[0] : undefined;
	return (
		<section
			aria-label="写法选择"
			className="min-w-0 rounded-lg border border-border bg-background px-3 py-2.5 wrap-anywhere"
		>
			<h3 className="text-sm font-medium leading-6">{choice.question}</h3>
			<ul className="divide-y divide-border">
				{choice.options.map((option) => (
					<li key={option.label} className="space-y-1 py-2">
						<div className="flex items-center gap-2">
							<span className="min-w-0 flex-1 font-medium">
								{option.label}
								{option.recommended && <span className="ml-1.5 text-xs text-primary">建议</span>}
							</span>
							{onReply && (
								<Button
									type="button"
									variant="outline"
									size="xs"
									aria-label={`填入回复：${option.label}`}
									onClick={() => onReply(choice, option.label)}
								>
									填入回复
								</Button>
							)}
						</div>
						<p className="text-xs leading-5 text-muted-foreground">{option.tradeoff}</p>
					</li>
				))}
			</ul>
			{count > 0 && (
				<div className="flex flex-wrap items-center gap-2 border-t border-border pt-2">
					{count > 1 ? (
						<Button type="button" variant="secondary" size="sm" onClick={onCompare}>
							<Columns2 />
							{count === 2 ? "比较两稿" : `比较 ${count} 稿`}
						</Button>
					) : (
						single?.previewId && (
							<Button
								type="button"
								variant="secondary"
								size="sm"
								className="max-w-full"
								onClick={() => single.previewId && onPreview(single.previewId)}
							>
								<span className="truncate">查看「{single.label}」试写</span>
							</Button>
						)
					)}
					{onReply && <span className="text-xs text-muted-foreground">填入回复不会采用试写</span>}
				</div>
			)}
		</section>
	);
}
