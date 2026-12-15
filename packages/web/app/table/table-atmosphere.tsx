"use client";

import type { LibraryArt } from "@corvran/shared";
import { useEffect, useState } from "react";
import { Artwork } from "../library/artwork";
import { readLibrary } from "../library/service";
import styles from "./table.module.css";

export function useSceneArtwork(adventureId: string | undefined, latestDeliveryId: string | null) {
  const [reading, setReading] = useState<{ art: LibraryArt | null; checkedAfter: string | null } | null>(null);
  // Observations and private answers can both queue artwork between polls.
  // Require a reading after the latest delivery before allowing another redraw.
  useEffect(() => {
    if (!adventureId) return;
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

  const art = adventureId && reading?.art?.enabled ? reading.art : null;
  return { art, checkingArt: !!art && reading?.checkedAfter !== latestDeliveryId };
}

export function TableAtmosphere({ adventureId, art }: { adventureId: string; art: LibraryArt }) {
  return (
    <div className={styles.atmosphere} aria-hidden="true">
      <Artwork id={adventureId} art={art} sizes="(min-width: 60rem) and (min-aspect-ratio: 5/4) 38vw, 100vw" />
    </div>
  );
}
