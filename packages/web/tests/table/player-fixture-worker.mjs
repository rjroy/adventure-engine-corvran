import { once } from "node:events";
import { scene, startPlayerFixture } from "./player-fixture.mjs";

const [socket, origin] = process.argv.slice(2);
const [options] = await once(process, "message");
const fixture = await startPlayerFixture(socket, origin, options);
if (options.restored) fixture.pause(scene.restartPause);
process.on("message", async ({ action, argument }) => {
  try {
    switch (action) {
      case "inspect":
      case "answer":
      case "observe":
      case "replayDelivery":
      case "finishAction":
      case "pause":
      case "pauseForNarration":
      case "detach":
      case "repauseNextResume":
      case "enableEvents":
      case "offerRules":
        process.send({ value: fixture[action](argument) });
        break;
      case "stop": {
        const value = fixture.checkpoint();
        await fixture.close();
        process.send({ value }, () => process.disconnect());
        break;
      }
      default:
        throw new Error(`Unknown fixture action: ${action}`);
    }
  } catch (error) {
    process.send({ error: error.message });
  }
});
process.send({ value: process.pid });
