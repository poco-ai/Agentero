import { useCallback, useEffect, useRef, useState } from "react";
import {
	mergeAgentSources,
	pickAgentId,
} from "@/components/mobile/agent-sources";
import { agentStorage } from "@/components/mobile/agent-storage";
import type {
	AgentDescriptor,
	AgentListResponse,
	CatalogScanResponse,
} from "@/lib/agent/api";
import { bridgeRpc } from "@/lib/bridge/client";

/**
 * Loads the runnable agent list (registered agents + catalog scan) when the
 * agent tab is active and maintains the selected backend id.
 */
export function useMobileAgents({
	paired,
	connected,
	agentVisible,
	scope,
}: {
	paired: boolean;
	connected: boolean;
	agentVisible: boolean;
	scope: string;
}) {
	const [agents, setAgents] = useState<AgentDescriptor[]>([]);
	const [selectedAgentId, setSelectedAgentId] = useState<string | null>(() =>
		agentStorage(scope).read("selected"),
	);
	useEffect(() => {
		if (selectedAgentId) agentStorage(scope).save("selected", selectedAgentId);
	}, [scope, selectedAgentId]);
	const [loading, setLoading] = useState(false);
	const [failed, setFailed] = useState(false);
	const request = useRef(0);
	const reload = useCallback(() => {
		const id = ++request.current;
		if (!paired) {
			setAgents([]);
			setSelectedAgentId(null);
			setFailed(false);
			setLoading(false);
			return;
		}
		if (!connected || !agentVisible) {
			setLoading(false);
			return;
		}
		setLoading(true);
		setFailed(false);
		void Promise.all([
			bridgeRpc<AgentListResponse>("agent_list_agents"),
			bridgeRpc<CatalogScanResponse>("agent_scan_catalog").catch(() => null),
		])
			.then(([result, catalog]) => {
				if (request.current !== id) return;
				const nextAgents = catalog
					? mergeAgentSources(result, catalog)
					: result.agents;
				setAgents(nextAgents);
				const available = nextAgents.filter((agent) => agent.available);
				setFailed(!catalog && !available.length);
				setSelectedAgentId((current) => {
					if (current && agentStorage(scope).read(`run:${current}`))
						return current;
					const preferred = [result.defaultId, catalog?.defaultId].filter(
						(id) => available.some((agent) => agent.id === id),
					);
					return pickAgentId(available, current, preferred);
				});
			})
			.catch(() => {
				// Keep a known backend across a temporary disconnection.
				if (request.current === id) setFailed(true);
			})
			.finally(() => {
				if (request.current === id) setLoading(false);
			});
	}, [agentVisible, connected, paired, scope]);

	useEffect(() => {
		reload();
		return () => {
			request.current++;
		};
	}, [reload]);

	/** Switches the backend; the caller is responsible for resetting the session. */
	const selectAgent = useCallback((agentId: string) => {
		setSelectedAgentId(agentId);
	}, []);

	const selectedAgent = agents.find((agent) => agent.id === selectedAgentId);

	return {
		agents,
		loading,
		failed,
		reload,
		selectedAgent,
		selectedAgentId,
		selectAgent,
	};
}
