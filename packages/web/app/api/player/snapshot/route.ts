import { forwardPlayer } from "../forward";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return forwardPlayer(request, "snapshot");
}
