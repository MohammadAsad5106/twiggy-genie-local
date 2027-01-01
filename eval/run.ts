import { isMainModule } from '../src/main-module.js';
import { runEvaluation } from './runner.js';

if (isMainModule(import.meta.url)) {
  runEvaluation().catch(error => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
