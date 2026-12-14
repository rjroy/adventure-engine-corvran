import type { Metadata } from "next";
import { Library } from "./library/library";

export const metadata: Metadata = {
  title: "Adventure Library | Adventure Engine of Corvran",
};

export default function HomePage() {
  return <Library />;
}
