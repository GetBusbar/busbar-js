import { withGenerationLock } from "./generation-lock.mjs";
import { compile } from "./typescript.mjs";

await withGenerationLock(() => compile("tsconfig.json", { noEmit: true }));
