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
    queryFn: async () => {
      const res = await fetch(FI_LATEST_URL);
      if (!res.ok) {
        throw new Error(`Latest FI digest request failed (${res.status})`);
      }
      return res.json() as Promise<FiLatest>;
    },
    staleTime: 5 * 60_000,
  });
}

/** The public vendor deep-dive index (ot/deepdives/index.json) — which vendors have a dossier. */
export function useDeepdiveIndex() {
  return useQuery<DeepdiveIndexEntry[]>({
    queryKey: ["deepdiveIndex"],
    queryFn: async () => {
      const res = await fetch(DEEPDIVES_INDEX_URL);
      if (!res.ok) {
        throw new Error(`Deep-dive index request failed (${res.status})`);
      }
      return res.json() as Promise<DeepdiveIndexEntry[]>;
    },
    staleTime: 5 * 60_000,
  });
}

/** The newest dossier run of one vendor (ot/deepdives/<slug>/latest.json) — null slug = off. */
export function useVendorLatest(slug: string | null) {
  return useQuery<OtLatest>({
    queryKey: ["vendorLatest", slug],
    queryFn: async () => {
      const res = await fetch(vendorLatestUrl(slug!));
      if (!res.ok) {
        throw new Error(`Vendor dossier request failed (${res.status})`);
      }
      return res.json() as Promise<OtLatest>;
    },
    enabled: slug !== null,
    staleTime: 5 * 60_000,
  });
}
