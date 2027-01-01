// Entry point of the asset-studio executable.
//   asset-studio [serve] [--config /config/config.yaml] [--desktop] [--open | --no-open]
//   asset-studio schema-version
//   asset-studio database-schema-version [--data /data]
//   asset-studio restore-backup <file> [--config ...]
//   asset-studio seed [--profile default|empty] [--reset] [--config ...]
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { apiTokensFromEnv, ConfigError, loadConfig, workosFromEnv } from "./config.ts";
import { ensureDesktopConfig, isAlreadyRunning, openInBrowser } from "./desktop.ts";
import { databaseSchemaVersion, restoreBackup, SCHEMA_VERSION } from "./store.ts";
import { createReporter } from "../cli/report.ts";

const report = createReporter();

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    config: { type: "string" },
    desktop: { type: "boolean", default: false },
    open: { type: "boolean", default: false },
    "no-open": { type: "boolean", default: false },
    profile: { type: "string", default: "default" },
    reset: { type: "boolean", default: false },
    data: { type: "string", default: "/data" },
  },
});
const command = positionals[0] ?? "serve";
const defaultConfigPath = "/config/config.yaml";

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
      const config = loadConfig(values.config ?? defaultConfigPath);
      restoreBackup(config.dataDir, file);
      report.pass(`restored ${file}`);
      return 0;
    }
    case "serve": {
      const { startServer } = await import("./serve.ts");
      const desktopMode = values.desktop || (process.platform === "win32" && values.config === undefined);
      const shouldOpen = !values["no-open"] && (values.open || desktopMode);

      let config;
      let activeConfigPath: string;
      if (desktopMode) {
        const desktop = ensureDesktopConfig(values.config ? { configPath: values.config } : {});
        config = desktop.config;
        activeConfigPath = desktop.configPath;
        if (desktop.created) {
          report.step(`Created desktop config at ${desktop.configPath}`);
          report.step(
            desktop.comfyDetected
              ? `Detected ComfyUI folders at ${config.comfyInputDir}`
              : "ComfyUI Desktop folders not found yet; using local fallback folders until configured",
          );
        }
        const runningUrl = await isAlreadyRunning(config.listen);
        if (runningUrl) {
          report.pass(`Asset Studio is already running at ${runningUrl}`);
          if (shouldOpen) openInBrowser(runningUrl);
          return 0;
        }
      } else {
        activeConfigPath = values.config ?? defaultConfigPath;
        config = loadConfig(activeConfigPath);
      }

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

      const localLaunchCode = shouldOpen && !workos ? randomBytes(24).toString("base64url") : undefined;
      const srv = await startServer(config, {
        configPath: activeConfigPath,
        ...(localLaunchCode ? { localLaunchCode } : {}),
      });
      report.step(`Asset Studio listening on ${srv.url}`);
      if (shouldOpen) {
        const target = localLaunchCode
          ? `${srv.url}/api/auth/local-launch?code=${encodeURIComponent(localLaunchCode)}`
          : srv.url;
        openInBrowser(target);
      }
      const stop = (): void => {
        void srv.stop().then(() => process.exit(0));
      };
      process.on("SIGTERM", stop);
      process.on("SIGINT", stop);
      return -1;
    }
    case "seed": {
      const { runSeed } = await import("./seed.ts");
      return runSeed(loadConfig(values.config ?? defaultConfigPath), { profile: values.profile, reset: values.reset });
    }
    default:
      report.fail(`unknown command ${command}`);
      return 2;
  }
}

const code = await main();
if (code >= 0) process.exit(code);
