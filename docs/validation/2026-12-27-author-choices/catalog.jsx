// 隔离对照。模型只能选择目录中的两种组件，按钮只能回填或打开预览。
import { A2uiSurface, createComponentImplementation } from "@a2ui/react";
import { Catalog, MessageProcessor } from "@a2ui/web_core";
import { CommonSchemas } from "@a2ui/web_core/v1_0";
import { Fragment, createContext, useContext } from "react";
import { z } from "zod";
import { Button } from "@/components/ui/button";
import { Columns2 } from "lucide-react";

const Host = createContext(null);
const option = createComponentImplementation(
	{
		name: "Option",
		allowedParents: ["Choice"],
		schema: z
			.object({
				label: z.string(),
				tradeoff: z.string(),
				previewId: z.string().nullable(),
				recommended: z.boolean().optional(),
			})
			.strict(),
	},
	({ props }) => {
		const { reply } = useContext(Host);
		return (
			<li className="space-y-1 py-2">
				<div className="flex items-center gap-2">
					<span className="min-w-0 flex-1 font-medium">
						{props.label}
						{props.recommended && <span className="ml-1.5 text-xs text-primary">建议</span>}
					</span>
					<Button
						type="button"
						size="xs"
						variant="outline"
						aria-label={`填入回复：${props.label}`}
						onClick={() => reply(props.label, props.previewId)}
					>
						填入回复
					</Button>
				</div>
				<p className="text-xs leading-5 text-muted-foreground">{props.tradeoff}</p>
			</li>
		);
	},
);
const choice = createComponentImplementation(
	{
		name: "Choice",
		allowedParents: ["Surface"],
		allowedChildren: ["Option"],
		schema: z.object({ question: z.string(), children: CommonSchemas.ChildList }).strict(),
	},
	({ props, buildChild }) => {
		const { count, compare } = useContext(Host);
		return (
			<section
				aria-label="写法选择"
				className="min-w-0 rounded-lg border border-border bg-background px-3 py-2.5 wrap-anywhere"
			>
				<h3 className="text-sm font-medium leading-6">{props.question}</h3>
				<ul className="divide-y divide-border">
					{props.children.map((id) => (
						<Fragment key={id}>{buildChild(id)}</Fragment>
					))}
				</ul>
				{count === 2 && (
					<div className="flex flex-wrap items-center gap-2 border-t border-border pt-2">
						<Button type="button" size="sm" variant="secondary" onClick={compare}>
							<Columns2 />
							比较两稿
						</Button>
						<span className="text-xs text-muted-foreground">填入回复不会采用试写</span>
					</div>
				)}
			</section>
		);
	},
);
const catalog = new Catalog("suiming:author-choices", "1.0", [choice, option], []);
export function compose(args, reply, compare) {
	const processor = new MessageProcessor([catalog]);
	processor.processMessages([args]);
	const surface = processor.model.surfacesMap.get(args.createSurface.surfaceId);
	if (!surface) throw Error("No surface");
	const count = args.createSurface.components.filter((c) => c.previewId).length;
	return {
		view: (
			<Host.Provider value={{ reply, compare, count }}>
				<A2uiSurface surface={surface} />
			</Host.Provider>
		),
		dispose: () => processor.dispose(),
	};
}
