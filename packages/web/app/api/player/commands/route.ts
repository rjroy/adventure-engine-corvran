import { forwardPlayer } from "../forward";

export const runtime = "nodejs";

export function POST(request: Request) {
  return forwardPlayer(request, "commands");
}
