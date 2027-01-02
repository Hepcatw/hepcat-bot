import {loadConfig} from "../config.mjs";
import {rerankAvailable} from "./reranker.mjs";
import {verifierAvailable} from "./verifier.mjs";

export const localNeural=rerankAvailable || verifierAvailable;
export async function neuralAvailable() {
  let cfg = null;
  try { cfg = loadConfig(); } catch {}
  if (String(cfg?.memoryAuditMode || "").trim().toLowerCase() === "cloud" && cfg?.memoryEmbeddingSyncEnabled === false) {
    return false;
  }
  if (localNeural || process.env.HEPCAT_ML_DAEMON==="0") return localNeural;
  const ml=await import("../local-vector.mjs");
  const health=await ml.getSharedMlHealth();
  return health?.rerankAvailable===true || health?.verifierAvailable===true;
}
