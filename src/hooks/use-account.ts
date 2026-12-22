import {
	authQueryKeys,
	sessionOptions as upstreamSessionOptions,
} from "@better-auth-ui/core";
import { listOrganizationsOptions } from "@better-auth-ui/core/plugins/organization";
import {
	QueryClient,
	queryOptions,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import {
	capabilityJsonInit,
	capabilityKey,
	capabilityRequest,
	type Overview,
	type Spending,
} from "@/lib/account/capabilities";
import { authClient } from "@/lib/account/client";
import { accountSurfaceEnabled } from "@/lib/account/visibility";

export const accountQueryClient = new QueryClient({
	defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
});
export const accountSessionOptions = upstreamSessionOptions(authClient);
export const useAccountSession = () => useQuery(accountSessionOptions);
export function useOrganizations() {
	const { data } = useAccountSession();
	return useQuery(listOrganizationsOptions(authClient, data?.user.id));
}
export function clearAccountCache() {
	void accountQueryClient.cancelQueries();
	accountQueryClient.removeQueries({
		predicate: (q) =>
			JSON.stringify(q.queryKey) !== JSON.stringify(authQueryKeys.session),
	});
	accountQueryClient.setQueryData(authQueryKeys.session, null);
}

export const overviewOptions = (user: string, org: string | null) =>
	queryOptions({
		queryKey: capabilityKey(user, org),
		queryFn: () => capabilityRequest<Overview>(org, ""),
		refetchInterval: 30000,
		enabled: accountSurfaceEnabled && !!user,
	});

export function useSpending(user: string, org: string | null) {
	const client = useQueryClient();
	return useMutation({
		mutationFn: (value: Spending) =>
			capabilityRequest<Spending>(
				org,
				"/spending",
				capabilityJsonInit(value, "PATCH"),
			),
		onSettled: () =>
			client.invalidateQueries({ queryKey: capabilityKey(user, org) }),
	});
}
