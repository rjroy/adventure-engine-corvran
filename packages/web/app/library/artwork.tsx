"use client";

import { type LibraryArt } from "@corvran/shared";
import Image from "next/image";
import { useState } from "react";
import { artUrl } from "./service";
import styles from "./artwork.module.css";

export const artStatus = {
  off: "Illustrations off",
  idle: "Illustrations on",
  pending: "Artwork pending",
  ready: "Artwork ready",
  failed: "Artwork unavailable",
} satisfies Record<LibraryArt["status"], string>;

function ArtworkImage({ src, sizes }: { src: string; sizes: string }) {
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  if (status === "failed") return null;
  return (
    <Image
      src={src}
      alt=""
      fill
      unoptimized
      sizes={sizes}
      className={styles.image}
      data-loaded={status === "ready"}
      onLoad={() => setStatus("ready")}
      onError={() => setStatus("failed")}
    />
  );
}

export function Artwork({ id, art, sizes }: { id: string; art: LibraryArt; sizes: string }) {
  // A new illustration can be pending while the previous one is still verified.
  if (!art.enabled || !art.version) return null;
  const src = artUrl(id, art.version);
  return <ArtworkImage key={src} src={src} sizes={sizes} />;
}
