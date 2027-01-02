// A positive decision represents a successful local classifier call. Keep
// target resolution, access checks and evidence assembly in production code.
import { registerHooks } from "node:module";
import { makeBridge } from "./bridge.mjs";

export async function makeIntroBridge() {
  const parent = new URL("../../sidecars/gateway/lib/context-prompt.mjs?intent-fixture", import.meta.url);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL !== parent.href) return next(specifier, context);
      const source = new URL(specifier, parent).href;
      let code;
      if (specifier.endsWith("/capabilities.mjs")) {
        code = "export async function neuralAvailable(){return true}";
      }
      if (specifier.endsWith("/intent.mjs")) {
        code = 'export {buildIntroContinuationQuery} from ' + JSON.stringify(source) +
          '; export async function classifyIntroIntent(){return "subject"}';
      }
      if (!code) return next(specifier, context);
      return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(code) };
    }
  });
  try {
    return await makeBridge(await import(parent.href));
  } finally {
    hooks.deregister();
  }
}
