/** Compact live snapshot of one compute machine (load, memory, disks, GPUs). */

import { Activity, Cpu, HardDrive, MemoryStick } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { LabProbe } from "@/lib/experiments/lab-store";

function gib(mb: number): string {
	return (mb / 1024).toFixed(mb >= 10 * 1024 ? 0 : 1);
}

export function NodeSnapshotCard({ snapshot }: { snapshot: LabProbe }) {
	const { t } = useTranslation("settings");
	if (!snapshot.online) {
		return (
			<p className="text-xs text-destructive">
				{snapshot.error || t("servers.status.offline")}
			</p>
		);
	}
	const memory =
		snapshot.memTotalMb != null && snapshot.memAvailableMb != null
			? {
					used: gib(snapshot.memTotalMb - snapshot.memAvailableMb),
					total: gib(snapshot.memTotalMb),
				}
			: null;

	return (
		<div className="flex flex-col gap-2 text-xs">
			<div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-muted-foreground">
				{snapshot.load1 != null ? (
					<span className="flex items-center gap-1">
						<Activity className="size-3.5" aria-hidden />
						{t("servers.snapshot.load", {
							value: snapshot.load1.toFixed(2),
						})}
						{snapshot.cpus
							? ` · ${t("servers.snapshot.cores", { count: snapshot.cpus })}`
							: ""}
					</span>
				) : null}
				{memory ? (
					<span className="flex items-center gap-1">
						<MemoryStick className="size-3.5" aria-hidden />
						{t("servers.snapshot.memory", memory)}
					</span>
				) : null}
				{snapshot.diskFreeGb != null ? (
					<span className="flex items-center gap-1">
						<HardDrive className="size-3.5" aria-hidden />
						{t("servers.snapshot.disk", { free: snapshot.diskFreeGb })}
					</span>
				) : null}
			</div>

			{snapshot.gpus.length === 0 ? (
				<span className="text-muted-foreground">
					{t("servers.snapshot.noGpu")}
				</span>
			) : (
				snapshot.gpus.map((gpu) => (
					<div key={gpu.index} className="flex items-center gap-1.5">
						<Cpu className="size-3.5 text-muted-foreground" aria-hidden />
						<span className="font-medium">
							GPU{gpu.index} · {gpu.name}
						</span>
						<span className="text-muted-foreground">
							{gpu.utilPct}% ·{" "}
							{t("servers.snapshot.gpuMem", {
								used: gib(gpu.memUsedMb),
								total: gib(gpu.memTotalMb),
							})}
						</span>
					</div>
				))
			)}
		</div>
	);
}
