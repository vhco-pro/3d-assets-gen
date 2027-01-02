// Entry point of the asset-studio executable.
//   asset-studio [serve] [--config /config/config.yaml]
//   asset-studio schema-version
//   asset-studio database-schema-version [--data /data]
//   asset-studio restore-backup <file> [--config ...]
//   asset-studio seed [--profile default|empty] [--reset] [--config ...]
import { parseArgs } from "node:util";
import { apiTokensFromEnv, ConfigError, loadConfig, workosFromEnv } from "./config.ts";
import { databaseSchemaVersion, restoreBackup, SCHEMA_VERSION } from "./store.ts";
import { createReporter } from "../cli/report.ts";

const report = createReporter();

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    config: { type: "string", default: "/config/config.yaml" },
    profile: { type: "string", default: "default" },
    reset: { type: "boolean", default: false },
    data: { type: "string", default: "/data" },
  },
});
const command = positionals[0] ?? "serve";

async function main(): Promise<number> {
  switch (command) {
    case "schema-version":
      console.log(String(SCHEMA_VERSION));
      return 0;
    case "database-schema-version":
      // The schema the data volume's database holds, for deploy.sh's guard; "none" without a database.
      console.log(String(databaseSchemaVersion(values.data)));
      return 0;
    case "restore-backup": {
      const file = positionals[1];
      if (!file) {
        report.fail("restore-backup needs a backup file");
        return 2;
      }
      const config = loadConfig(values.config);
      restoreBackup(config.dataDir, file);
      report.pass(`restored ${file}`);
      return 0;
    }
    case "serve": {
      const { startServer } = await import("./serve.ts");
      const config = loadConfig(values.config);
      const envApiTokens = apiTokensFromEnv(process.env);
      const mergedApiTokens = [...new Set([...(config.apiTokens ?? []), ...envApiTokens])];
      if (mergedApiTokens.length > 0) config.apiTokens = mergedApiTokens;
      const workos = workosFromEnv(process.env);
      if (workos) {
        if (workos.sessionSecret === config.token) throw new ConfigError("WorkOS requires a separate session secret");
        if (mergedApiTokens.some((token) => token === config.token || token === workos.sessionSecret)) {
          throw new ConfigError("API tokens must be separate from config.token and WORKOS_SESSION_SECRET in WorkOS mode");
        }
        config.workos = workos;
      }
      const srv = await startServer(config);
      report.step(`Asset Studio listening on ${srv.url}`);
      const stop = (): void => {
        void srv.stop().then(() => process.exit(0));
      };
      process.on("SIGTERM", stop);
      process.on("SIGINT", stop);
      return -1;
    }
    case "seed": {
      const { runSeed } = await import("./seed.ts");
      return runSeed(loadConfig(values.config), { profile: values.profile, reset: values.reset });
    }
    default:
      report.fail(`unknown command ${command}`);
      return 2;
  }
}

const code = await main();
if (code >= 0) process.exit(code);
