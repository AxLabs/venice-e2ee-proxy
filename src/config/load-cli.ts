import { applyCliConfig, printCliHelp } from './cli-args';

/**
 * Applies CLI flags to `process.env` as a side effect of being imported.
 *
 * `main.ts` must import this before `AppModule`: `ConfigModule.forRoot()` reads
 * the environment while `AppModule` is being loaded, so flags applied after the
 * imports would be ignored.
 */
if (applyCliConfig().help) {
  printCliHelp();
  process.exit(0);
}
