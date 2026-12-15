# Play the Table

You need Linux, Bun, and Node.js 20.9+. To play or chat in Session Zero, keep OpenCode 2.5.1 running and signed in, with a tool-capable subscription model set as its default. No provider URL or API key is needed.

From the project directory:

1. Run `./setup` and wait for `Ready`.
2. Run `./play` to open the Adventure Library in your browser. If Play only prints an address, open it yourself.

## Private access with Tailscale Serve

To use the same Table from trusted devices on your tailnet, stop any running
Table first. Enable HTTPS for your tailnet, and limit access to the Serve port
to people and devices you trust. As the Linux user who owns the Table profile
and runs OpenCode, start Play with both settings:

```sh
TABLE_PORT=13030 TABLE_PUBLIC_ORIGIN=https://table.example.ts.net:3030 ./play
```

Replace `table.example.ts.net` with the host's actual Tailscale DNS name.
Use the exact HTTPS origin, including a nondefault port, with no trailing slash.
Play binds only to `127.0.0.1:13030`, fails if the port is occupied, and does not
open a browser. Once Play reports ready, point Tailscale Serve at that listener:

```sh
tailscale serve --bg --https=3030 http://127.0.0.1:13030
tailscale serve status
```

Open the configured HTTPS URL from a device on your tailnet. Use **Serve
only**, never Funnel or a public proxy. Tailnet access is not Table user
authentication. Everyone who can reach the Table can play or change the same
owner's shared library, saves, and draft. It does not create separate profiles.
When done, stop Play with Ctrl-C and remove this Serve listener with
`tailscale serve --https=3030 off`.

## From the library

- **Continue** opens a saved adventure. The Council Library sample is available, and any existing Table save for it stays in place. Use **Library** at the Table to go back and choose another adventure.
- **New adventure** lets you choose an installed rules system. The bundled choices are Apocrypha, d20 System, and Daggerheart. In Session Zero, talk with the Game Master about your character and world. The conversation saves after each reply, so you can leave and use **Resume Session Zero** later. Only one draft can be open at a time. Select **Review draft**, edit the title, character, sheet, and world, then select **Create adventure**. Review edits are not saved until you create the adventure.
- Under **Older saves**, choose **Import a copy**, confirm the system and names, then select **Import copy**. The new save includes the character and world indexes, supported files they reference directly, `history.md`, and recognized scene/history archives. The source remains untouched; imported source documents are retained for GM search, except that the linked character's journal, if present, is copied as private player notes. The exact linked character sheet is retained, and the journal is not sent for migration. Other files and role-session data are not imported.

Every import requires OpenCode running and signed in with an active OAuth subscription, including imports that fit unchanged, because Corvran checks the current model's limits. If the exact sheet, world, and supported history fit the opening-turn budget, they are imported without provider migration; their contents are not sent for summarization. Otherwise, eligible character, world, and history/archive files are sent via OpenCode to your subscription provider in bounded passes to prepare a GM briefing. The original sources remain available to GM search, and the exact character sheet is retained. World sources stay GM-side; the linked character journal remains private player memory and is excluded from migration. Oversized-import provider use can happen with artwork off. The migration has bounded input and model/context limits; it is not unlimited. If migration fails or its result cannot fit, no save is published. Imports have a 30-minute daemon deadline, 30 minutes 30 seconds at the web proxy, and 31 minutes in the browser; ordinary deadlines are unchanged.

**Ready to review** appears once the draft has a character name, sheet, and world. You can keep chatting, but you don't need another GM reply. Check that you know what your character can do and where the opening scene begins. You can add a title in review. Artwork is optional.

If a new Session Zero setup is too large for the first turn, no adventure is saved. Shorten the sheet or world in the review form and try again; your current edits are still there. For import failures, the source is unchanged and no partial save is published. You can reduce the legacy material and retry.

If you can't open a save or get a Session Zero reply, make sure OpenCode is running and signed in, then try again. If the library can't confirm an import or creation, reload and check whether the save already exists before retrying.

Ctrl-C stops the Table, not OpenCode. Run `./play` again and reopen your adventure from the library. If you land on an old Table URL, choose **Return to library**.

## At the Table

You decide what your character does. The GM takes a “yes, and” approach: it builds on your ideas where they fit and looks for alternatives when a plan won't work. Use **Act** to try something, such as “I look for a way around the guard.” The fiction and rules still determine what happens.

Use **Ask** to speak privately to the GM without taking an in-world action. “Keep the horror offscreen, please” is a request about presentation, not a change to what happened. “Can my character see a way around the guard?” asks for a ruling about the fiction without attempting to sneak past.

The Table sizes native OpenCode replies to the selected model and available budget. If the model cuts a reply short, the Table discards that attempt's proposal and tries once more from scratch if limits allow. Provider limits and cancellation still apply.

## Optional scene artwork

Artwork is off by default. Before opting in, make sure the local Codex CLI (`codex`) is on `PATH` and that `codex login status` reports `Logged in using ChatGPT`. Artwork uses only the CLI's native image generation. API keys and alternate providers are not supported. Codex image staging must be private or inside a private directory you own, such as a private `~/.codex`. The Table rejects unsafe or symlinked staging before generating an image.

Select **Generate scene artwork** when creating or importing a save, or enable it later in **Artwork settings** and select **Save artwork settings**. You can add an **Art style** note. The initial illustration and later artwork can use your ChatGPT subscription allowance.

With artwork enabled, use **Ask** to request a redraw: “Could you redraw this room from the doorway?” The GM can write a separate visual brief about the current scene. The Table sends Codex only that brief and the saved style after the GM's answer appears. It does not automatically forward your private message, the answer, or transcript text. This works with a separate Narrator and does not advance the story. A new request can redraw the same scene; replaying a turn does not.

For a significant visual change during play, the GM can instead pick an exact excerpt of setting or atmosphere from one new observation you can see. The Table sends only that excerpt, up to 600 characters, and the saved style after the observation appears. The GM is instructed to leave out dialogue, character actions, possessions, instructions, and private details. Ordinary turns do not trigger a render on their own. This excerpt path is not available with a separate Narrator.

You can play with the default background when you see **Artwork pending** or **Artwork unavailable**. The Table does not retry a failed or interrupted render on its own. To try for another illustration, send a new redraw request or change **Art style** and save.
