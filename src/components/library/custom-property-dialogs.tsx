import { ChevronDown, Type } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/core/utils";
import type {
	CustomProperty,
	ExtraFieldSummary,
	PropertyType,
} from "@/lib/paper/custom-properties-store";
import {
	createCustomProperty,
	deleteCustomProperty,
	listVaultExtraFields,
	updateCustomProperty,
} from "@/lib/paper/custom-properties-store";

/** The two creatable property kinds, in picker order. */
const PROPERTY_TYPE_CHOICES = [
	{
		value: "select" as const,
		labelKey: "papersLibrary.customProperties.typeSelect" as const,
		icon: ChevronDown,
	},
	{
		value: "text" as const,
		labelKey: "papersLibrary.customProperties.typeText" as const,
		icon: Type,
	},
];

const EMPTY_EXTRA_SOURCE = "__empty__";

export function CreatePropertyDialog({
	open,
	onOpenChange,
	vaultPath,
	onCreated,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	vaultPath?: string | null;
	onCreated?: (property: CustomProperty) => void;
}) {
	const { t } = useTranslation(["sidebar", "common"]);
	const [name, setName] = useState("");
	const [type, setType] = useState<PropertyType>("select");
	const [extraFields, setExtraFields] = useState<ExtraFieldSummary[]>([]);
	const [extraKey, setExtraKey] = useState<string>("");
	const [submitting, setSubmitting] = useState(false);

	useEffect(() => {
		if (!open || type !== "text") {
			setExtraKey("");
			if (!open) setExtraFields([]);
			return;
		}
		let cancelled = false;
		void listVaultExtraFields(vaultPath).then((fields) => {
			if (!cancelled) setExtraFields(fields);
		});
		return () => {
			cancelled = true;
		};
	}, [open, type, vaultPath]);

	const selectedExtra = extraFields.find((field) => field.key === extraKey);

	const handleOpenChange = (next: boolean) => {
		if (!next) {
			setName("");
			setType("select");
		}
		onOpenChange(next);
	};

	const handleCreate = async () => {
		const trimmed = name.trim();
		if (submitting || !trimmed) return;
		setSubmitting(true);
		try {
			const created = await createCustomProperty(
				trimmed,
				type,
				[],
				vaultPath,
				selectedExtra?.key,
			);
			if (!created) return;
			onCreated?.(created);
			handleOpenChange(false);
		} finally {
			setSubmitting(false);
		}
	};

	return (
		<Dialog open={open} onOpenChange={handleOpenChange}>
			<DialogContent className="sm:max-w-md">
				<DialogHeader>
					<DialogTitle>
						{t("papersLibrary.customProperties.addProperty", "Add Property")}
					</DialogTitle>
					<DialogDescription>
						{t(
							"papersLibrary.customProperties.addPropertyDesc",
							"Create a new custom property for papers in your library.",
						)}
					</DialogDescription>
				</DialogHeader>
				<div className="flex min-w-0 flex-col gap-2.5 py-2">
					<Input
						disabled={submitting}
						value={name}
						onChange={(e) => setName(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Enter" && !e.nativeEvent.isComposing)
								void handleCreate();
						}}
						placeholder={t(
							"papersLibrary.customProperties.propertyNamePlaceholder",
							"Property name (e.g. Priority, Reading Status)",
						)}
						autoFocus
					/>
					{/* Type picker: two segmented buttons, no extra copy. */}
					<div className="flex items-center gap-1 rounded-md bg-muted/60 p-0.5">
						{PROPERTY_TYPE_CHOICES.map((choice) => (
							<button
								key={choice.value}
								type="button"
								disabled={submitting}
								aria-pressed={type === choice.value}
								className={cn(
									"flex flex-1 items-center justify-center gap-1.5 rounded px-2 py-1 text-xs transition-colors",
									type === choice.value
										? "bg-background font-medium text-foreground shadow-raised"
										: "text-muted-foreground hover:text-foreground",
								)}
								onClick={() => setType(choice.value)}
							>
								<choice.icon className="size-3.5" aria-hidden />
								<span>{t(choice.labelKey)}</span>
							</button>
						))}
					</div>
					{type === "text" && extraFields.length > 0 ? (
						<div className="flex flex-col gap-1.5 pt-0.5">
							<label
								htmlFor="create-property-extra-source"
								className="font-medium text-muted-foreground text-xs"
							>
								{t(
									"papersLibrary.customProperties.extraSourceLabel",
									"Initial content from Extra (optional)",
								)}
							</label>
							<Select
								disabled={submitting}
								value={extraKey || EMPTY_EXTRA_SOURCE}
								onValueChange={(value) =>
									setExtraKey(value === EMPTY_EXTRA_SOURCE ? "" : value)
								}
							>
								<SelectTrigger
									id="create-property-extra-source"
									size="sm"
									className="w-full text-xs"
								>
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value={EMPTY_EXTRA_SOURCE}>
										{t(
											"papersLibrary.customProperties.extraSourceEmpty",
											"Leave empty",
										)}
									</SelectItem>
									{extraFields.map((field) => (
										<SelectItem key={field.key} value={field.key}>
											{t("papersLibrary.customProperties.extraSourceOption", {
												key: field.key,
												count: field.paperCount,
											})}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
							{selectedExtra ? (
								<div className="rounded-md bg-muted/45 px-2.5 py-2 text-[11px] leading-relaxed text-muted-foreground">
									<p className="mb-1 truncate text-foreground text-xs">
										{t("papersLibrary.customProperties.extraSourceSample")}{" "}
										{selectedExtra.sample}
									</p>
									<p>
										{t("papersLibrary.customProperties.extraSourceHint", {
											key: selectedExtra.key,
											count: selectedExtra.paperCount,
										})}
									</p>
									{selectedExtra.duplicateCount > 0 ? (
										<p className="mt-1 text-amber-600 dark:text-amber-400">
											{t(
												"papersLibrary.customProperties.extraSourceDuplicates",
												{ count: selectedExtra.duplicateCount },
											)}
										</p>
									) : null}
								</div>
							) : null}
						</div>
					) : null}
				</div>
				<DialogFooter>
					<Button
						variant="outline"
						onClick={() => handleOpenChange(false)}
						disabled={submitting}
					>
						{t("common:cancel")}
					</Button>
					<Button onClick={handleCreate} disabled={!name.trim() || submitting}>
						{t("papersLibrary.customProperties.createOption")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

export function RenamePropertyDialog({
	property,
	open,
	onOpenChange,
}: {
	property: CustomProperty | null;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const { t } = useTranslation("sidebar");
	const [name, setName] = useState(property?.name ?? "");
	const [submitting, setSubmitting] = useState(false);

	useEffect(() => {
		setName(property?.name ?? "");
	}, [property]);

	const handleRename = async () => {
		if (!property) return;
		const trimmed = name.trim();
		if (!trimmed || trimmed === property.name) {
			onOpenChange(false);
			return;
		}
		setSubmitting(true);
		try {
			await updateCustomProperty({ ...property, name: trimmed });
			onOpenChange(false);
		} finally {
			setSubmitting(false);
		}
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="sm:max-w-md">
				<DialogHeader>
					<DialogTitle>
						{t(
							"papersLibrary.customProperties.renameProperty",
							"Rename Property",
						)}
					</DialogTitle>
				</DialogHeader>
				<div className="py-2">
					<Input
						value={name}
						onChange={(e) => setName(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Enter") void handleRename();
						}}
						placeholder={property?.name}
						autoFocus
					/>
				</div>
				<DialogFooter>
					<Button
						variant="outline"
						onClick={() => onOpenChange(false)}
						disabled={submitting}
					>
						{t("common.cancel", "Cancel")}
					</Button>
					<Button onClick={handleRename} disabled={!name.trim() || submitting}>
						{t("common.save", "Save")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

export function DeletePropertyDialog({
	property,
	open,
	onOpenChange,
}: {
	property: CustomProperty | null;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const { t } = useTranslation("sidebar");
	const [submitting, setSubmitting] = useState(false);

	const handleDelete = async () => {
		if (!property) return;
		setSubmitting(true);
		try {
			await deleteCustomProperty(property.id);
			onOpenChange(false);
		} finally {
			setSubmitting(false);
		}
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="sm:max-w-md">
				<DialogHeader>
					<DialogTitle>
						{t(
							"papersLibrary.customProperties.deleteProperty",
							"Delete Property",
						)}
					</DialogTitle>
					<DialogDescription>
						{t(
							"papersLibrary.customProperties.deletePropertyConfirm",
							`Are you sure you want to delete "${property?.name}"? All assigned values across your papers will be permanently removed.`,
							{ name: property?.name },
						)}
					</DialogDescription>
				</DialogHeader>
				<DialogFooter>
					<Button
						variant="outline"
						onClick={() => onOpenChange(false)}
						disabled={submitting}
					>
						{t("common.cancel", "Cancel")}
					</Button>
					<Button
						variant="destructive"
						onClick={handleDelete}
						disabled={submitting}
					>
						{t("common.delete", "Delete")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
