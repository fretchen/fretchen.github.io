import { useQuery } from "@tanstack/react-query";
import {
  DEEPDIVES_INDEX_URL,
  FI_FINDINGS_URL,
  FI_LATEST_URL,
  OT_FINDINGS_URL,
  OT_LATEST_URL,
  vendorLatestUrl,
  type DeepdiveIndexEntry,
  type FiLatest,
  type FiStore,
  type OtLatest,
  type OtStore,
} from "../utils/otApi";

/**
 * Pointer objects (latest.json, the deep-dives index) change on EVERY run — manual
 * renarrates included — so they are fetched fresh on every mount: no HTTP cache, no
 * query-cache staleness. The big catalog stores below keep `staleTime` matching their
 * `cache-control: max-age=300`; the pointers are tiny and must always be current.
 */
async function fetchPointer<T>(url: string, what: string): Promise<T> {
  const res = await fetch(url, { cache: "no-cache" });
  if (!res.ok) {
    throw new Error(`${what} request failed (${res.status})`);
  }
  return res.json() as Promise<T>;
}

const POINTER_QUERY_OPTS = { staleTime: 0, refetchOnMount: "always" } as const;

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
    queryFn: () => fetchPointer<OtLatest>(OT_LATEST_URL, "Latest digest"),
    ...POINTER_QUERY_OPTS,
  });
}

/** The FI digest catalog — same browser-fetch pattern as the OT store, `fi/` prefix.
 *  The store is written by the monthly `fidigest` cron; no site rebuild needed. */
export function useFiFindings() {
  return useQuery<FiStore>({
    queryKey: ["fiFindings"],
    queryFn: async () => {
      const res = await fetch(FI_FINDINGS_URL);
      if (!res.ok) {
        throw new Error(`FI digest store request failed (${res.status})`);
      }
      return res.json() as Promise<FiStore>;
    },
    staleTime: 5 * 60_000,
  });
}

/** The newest FI digest run's summary (fi/latest.json pointer). */
export function useFiLatest() {
  return useQuery<FiLatest>({
    queryKey: ["fiLatest"],
    queryFn: () => fetchPointer<FiLatest>(FI_LATEST_URL, "Latest FI digest"),
    ...POINTER_QUERY_OPTS,
  });
}

/** The public vendor deep-dive index (ot/deepdives/index.json) — which vendors have a dossier. */
export function useDeepdiveIndex() {
  return useQuery<DeepdiveIndexEntry[]>({
    queryKey: ["deepdiveIndex"],
    queryFn: () => fetchPointer<DeepdiveIndexEntry[]>(DEEPDIVES_INDEX_URL, "Deep-dive index"),
    ...POINTER_QUERY_OPTS,
  });
}

/** The newest dossier run of one vendor (ot/deepdives/<slug>/latest.json) — null slug = off. */
export function useVendorLatest(slug: string | null) {
  return useQuery<OtLatest>({
    queryKey: ["vendorLatest", slug],
    queryFn: () => fetchPointer<OtLatest>(vendorLatestUrl(slug!), "Vendor dossier"),
    enabled: slug !== null,
    ...POINTER_QUERY_OPTS,
  });
}
