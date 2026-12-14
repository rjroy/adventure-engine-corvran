"use client";

import type { LibraryArt } from "@corvran/shared";
import { useEffect, useState } from "react";
import { Artwork, artStatus } from "../library/artwork";
import { readLibrary } from "../library/service";
import styles from "./table.module.css";

export function TableAtmosphere({ adventureId }: { adventureId: string }) {
  const [art, setArt] = useState<LibraryArt | null>(null);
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
        setArt((current) => current?.enabled === latest?.enabled && current?.status === latest?.status
          && current?.version === latest?.version ? current : latest);
      } catch {
        // Background requests never interrupt the game or its event stream.
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(refresh, 5_000);
      }
    }

    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [adventureId]);

  if (!art?.enabled) return null;
  return (
    <>
      {art.version && (
        <div className={styles.atmosphere} aria-hidden="true">
          <Artwork id={adventureId} art={art} sizes="100vw" />
        </div>
      )}
      <p role="status" className={styles.atmosphereStatus}>{artStatus[art.status]}</p>
    </>
  );
}
