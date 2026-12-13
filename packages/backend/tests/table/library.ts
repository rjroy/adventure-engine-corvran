import type { DriverOptions, OpenTable, TableDriver } from "./contract";

export const library = {
  world: "Kael, Miriam, Caldris, and a silent guard are in the library. The letter is in a locked drawer.",
  smile: "Kael smiles at you.",
  whisper: "We need to leave.",
  exchange: "You see Kael and Miriam exchange a few words, but cannot hear them.",
  suspicion: "Maybe they are conspiring against the council.",
  miriamMemory: "Kael avoided my questions yesterday.",
  question: "Does Kael look injured?",
  answer: "No visible injuries. His clothes are damp from the rain.",
  announcement: "Tomas is still alive.",
  objection: "What proof does Kael have?",
  privateReply: "Miriam alone notices the blue seal.",
  interruption: "Caldris means to challenge Kael.",
  intervention: "Kael shuts the library door.",
  action: "Take the letter.",
  refused: "The drawer is locked. You do not take the letter.",
} as const;

export async function openLibrary(open: OpenTable, options: DriverOptions): Promise<TableDriver> {
  const result = await open(options);
  if (!result.ok) throw new Error(`Expected playable ${options.system}: ${result.reason}`);
  return result.table;
}
