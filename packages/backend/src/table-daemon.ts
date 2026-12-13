import { LaunchError } from "./launcher/config";
import { runTableDaemon } from "./launcher";

try {
  await runTableDaemon();
} catch (error) {
  const message = error instanceof LaunchError ? error.message : "Table daemon failed";
  console.error(`[table-daemon] ${message}`);
  process.exitCode = 1;
}
