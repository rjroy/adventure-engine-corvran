"use client";

import type { LibraryArt } from "@corvran/shared";
import { useEffect, useState } from "react";
import { Artwork, artStatus } from "../library/artwork";
import { readLibrary } from "../library/service";
import styles from "./table.module.css";

export function TableAtmosphere({ adventureId, latestDeliveryId, redrawDisabled, onRedraw }: {
  adventureId: string;
  latestDeliveryId: string | null;
  redrawDisabled: boolean;
  onRedraw: () => void;
}) {
  const [reading, setReading] = useState<{ art: LibraryArt | null; checkedAfter: string | null } | null>(null);
  // Observations and private answers can both queue artwork between polls.
  // Require a reading after the latest delivery before allowing another redraw.
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;

    async function refresh() {
      try {
        if (document.hidden) return;
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]);
        const library = await readLibrary(signal);
        if (controller.signal.aborted) return;
        const latest = library.adventures.find(({ id }) => id === adventureId)?.art ?? null;
        setReading((current) => current && current.checkedAfter === latestDeliveryId
          && current.art?.enabled === latest?.enabled && current.art?.status === latest?.status
          && current.art?.version === latest?.version ? current : { art: latest, checkedAfter: latestDeliveryId });
      } catch {
        // Keep the last verified artwork. The next poll can still confirm its status.
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(refresh, 5_000);
      }
    }

    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [adventureId, latestDeliveryId]);

  if (!reading?.art?.enabled) return null;
  const { art, checkedAfter } = reading;
  const checkingArt = checkedAfter !== latestDeliveryId;
  const disabled = redrawDisabled || checkingArt || art.status === "pending";
  return (
    <>
      {art.version && (
        <div className={styles.atmosphere} aria-hidden="true">
          <Artwork id={adventureId} art={art} sizes="100vw" />
        </div>
      )}
      <div className={styles.atmosphereActions}>
        <p role="status" id="table-artwork-status" className={styles.atmosphereStatus}>
          {checkingArt ? "Checking artwork…" : artStatus[art.status]}
        </p>
        <button
          type="button"
          className={styles.quietButton}
          aria-describedby="table-artwork-status"
          aria-disabled={disabled}
          onClick={() => { if (!disabled) onRedraw(); }}
        >
          Redraw scene
        </button>
      </div>
    </>
  );
}
