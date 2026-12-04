import { useQuery } from "@tanstack/react-query";
import { OT_FINDINGS_URL, OT_LATEST_URL, type OtLatest, type OtStore } from "../utils/otApi";

/**
 * The digest catalog, fetched straight from the public S3 store. The site is
 * prerendered statically, so this runs in the browser only — the data updates
 * bi-weekly without a site rebuild.
 *
 * `staleTime` matches the objects' `cache-control: public, max-age=300`.
 */
export function useOtFindings() {
  return useQuery<OtStore>({
    queryKey: ["otFindings"],
    queryFn: async () => {
      const res = await fetch(OT_FINDINGS_URL);
      if (!res.ok) {
        throw new Error(`Digest store request failed (${res.status})`);
      }
      return res.json() as Promise<OtStore>;
    },
    staleTime: 5 * 60_000,
  });
}

/** The newest digest run's summary (ot/latest.json pointer) — the "what happened lately" part. */
export function useOtLatest() {
  return useQuery<OtLatest>({
    queryKey: ["otLatest"],
    queryFn: async () => {
      const res = await fetch(OT_LATEST_URL);
      if (!res.ok) {
        throw new Error(`Latest digest request failed (${res.status})`);
      }
      return res.json() as Promise<OtLatest>;
    },
    staleTime: 5 * 60_000,
  });
}
