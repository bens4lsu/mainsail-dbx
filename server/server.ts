import { createApp, files, lakebase, server } from '@databricks/appkit';
import { setupShipsLogRoutes } from './routes/shipslog';

createApp({
  plugins: [
    // Files plugin — the "files" volume key matches the DATABRICKS_VOLUME_FILES
    // env var injected from the volume resource in databricks.yml
    // (workspace.velvet_elvis.documents). The default publicRead policy denies
    // writes, so an explicit allowAll policy is required for uploads.
    files({
      volumes: {
        files: {
          policy: files.policy.allowAll(),
          maxUploadSize: 200_000_000,
        },
      },
    }),
    lakebase(),
    server(),
  ],
  async onPluginsReady(appkit) {
    // ShipsLogDB data-access routes. Request authentication and Lakebase
    // token minting/refresh are handled by the platform and the lakebase
    // plugin — no secrets in source.
    setupShipsLogRoutes(appkit);
  },
}).catch(console.error);
