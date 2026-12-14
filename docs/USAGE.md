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
- Under **Older saves**, choose **Import a copy**, confirm the system and names, then select **Import copy**. The new save includes the old character and world Markdown and supported local files those documents reference directly. The source stays untouched. The old transcript and journal are not imported.

**Ready to review** appears once the draft has a character name, sheet, and world. You can keep chatting, but you don't need another GM reply. Check that you know what your character can do and where the opening scene begins. You can add a title in review. Artwork is optional.

If the setup is too large for the first turn, no adventure is saved. In Session Zero, shorten the sheet or world in the review form and try again; your current edits are still there. For an oversized import, use a shorter copy of the legacy material and leave the original alone.

If you can't open a save or get a Session Zero reply, make sure OpenCode is running and signed in, then try again. If the library can't confirm an import or creation, reload and check whether the save already exists before retrying.

Ctrl-C stops the Table, not OpenCode. Run `./play` again and reopen your adventure from the library. If you land on an old Table URL, choose **Return to library**.

## Optional scene artwork

Artwork is off by default. Before opting in, make sure the local Codex CLI (`codex`) is on `PATH` and that `codex login status` reports `Logged in using ChatGPT`. Artwork uses only the CLI's native image generation. API keys and alternate providers are not supported. Codex image staging must be private or inside a private directory you own, such as a private `~/.codex`. The Table rejects unsafe or symlinked staging before generating an image.

Select **Generate scene artwork** when creating or importing a save, or enable it later in **Artwork settings** and select **Save artwork settings**. You can add an **Art style** note. The initial illustration and later artwork can use your ChatGPT subscription allowance. For a significant visual change, the GM can choose a short excerpt of setting or atmosphere from a new observation. The Table sends Codex the saved style and only that excerpt, up to 600 characters, after the observation is visible to you. The GM is instructed to leave out dialogue, character actions, possessions, instructions, and private details. Ordinary turns and replay do not trigger a render on their own. Adventures with a separate Narrator do not use GM scene excerpts for artwork.

You can play with the default background when you see **Artwork pending** or **Artwork unavailable**. If an attempt fails or you stop the Table mid-generation, the Table does not retry it. To request a new illustration, change **Art style** and save.
