import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import readline from "node:readline";

let clipProcess: ChildProcess | null = null;
let rl: readline.Interface | null = null;
const pendingRequests = new Map<string, { resolve: (val: any) => void; reject: (err: any) => void; timeout: NodeJS.Timeout }>();

function ensureClipProcess() {
  if (clipProcess && !clipProcess.killed) return clipProcess;

  const scriptPath = path.resolve(__dirname, "..", "clip_service.py");
  clipProcess = spawn("python", [scriptPath], {
    stdio: ["pipe", "pipe", "pipe"],
  });

  rl = readline.createInterface({ input: clipProcess.stdout! });
  rl.on("line", (line) => {
    try {
      const res = JSON.parse(line);
      const req = pendingRequests.get(res.id);
      if (req) {
        clearTimeout(req.timeout);
        pendingRequests.delete(res.id);
        if (res.success) req.resolve(res);
        else req.reject(new Error(res.error || "CLIP request failed"));
      }
    } catch {}
  });

  clipProcess.stderr?.on("data", (data) => {
    console.warn("[CLIP Daemon]", data.toString().trim());
  });

  clipProcess.on("exit", () => {
    clipProcess = null;
    rl = null;
  });

  return clipProcess;
}

function sendCommand(data: Record<string, any>, timeoutMs = 15000): Promise<any> {
  return new Promise((resolve, reject) => {
    try {
      const proc = ensureClipProcess();
      const id = Math.random().toString(36).slice(2);
      const timeout = setTimeout(() => {
        pendingRequests.delete(id);
        reject(new Error("CLIP processing timeout"));
      }, timeoutMs);

      pendingRequests.set(id, { resolve, reject, timeout });
      proc.stdin?.write(JSON.stringify({ ...data, id }) + "\n");
    } catch (e) {
      reject(e);
    }
  });
}

/**
 * Calculates cosine similarity between customer uploaded image and catalog product image
 * using OpenAI CLIP ViT-B/32.
 */
export async function compareProductMatch(customerImageUrl: string, catalogImageUrl: string): Promise<number> {
  const res = await sendCommand({
    action: "similarity",
    image1: customerImageUrl,
    image2: catalogImageUrl,
  });
  return res.similarity;
}

/**
 * Performs CLIP Zero-Shot defect detection to verify claimed damage.
 */
export async function checkDefectZeroShot(damageImageUrl: string, claimedReason: string): Promise<{ defect_score: number; pristine_score: number; has_defect: boolean }> {
  const defectPrompts = [
    `a photo of a ${claimedReason.toLowerCase()} product`,
    "a photo of a damaged, scratched, cracked or broken item",
    "a photo of a defective damaged merchandise",
  ];
  const pristinePrompts = [
    "a photo of a brand new pristine product",
    "a photo of an undamaged, perfectly intact product in mint condition",
  ];

  const res = await sendCommand({
    action: "defect_check",
    image: damageImageUrl,
    defect_prompts: defectPrompts,
    pristine_prompts: pristinePrompts,
  });
  return res.result;
}
