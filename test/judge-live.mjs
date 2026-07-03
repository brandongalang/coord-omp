// Live E2E probe for judgeObjective against google-vertex. Not part of `npm test`
// (requires network + gcloud ADC). Run under bun — @oh-my-pi/pi-ai ships TS source
// that plain node cannot import: bun test/judge-live.mjs
import { judgeObjective } from "../dist/goal-gate.js";

const model = {
  id: "gemini-3.1-flash-lite",
  name: "Gemini 3.1 Flash Lite",
  api: "google-vertex",
  provider: "google-vertex",
  baseUrl: "https://{location}-aiplatform.googleapis.com",
  reasoning: true,
  input: ["text"],
  cost: { input: 0.1, output: 0.4, cacheRead: 0.01, cacheWrite: 0 },
  contextWindow: 1048576,
  maxTokens: 65536,
};

const weak = "make the code better";
const strong = [
  "Outcome: hello.txt contains the single line HELLO-GATE.",
  "Context: repo /tmp/coord-verify, file currently has other content.",
  "Boundaries: only hello.txt may change.",
  "Constraints: no other files modified, git otherwise clean.",
  "Verify: cat hello.txt shows exactly HELLO-GATE and git status shows only hello.txt modified.",
  "Iterate/done/stop: edit, run the verify commands, report output; done only when both checks pass; stop and report if the file cannot be written.",
].join(" ");

for (const [label, objective] of [["weak", weak], ["strong", strong]]) {
  const verdict = await judgeObjective(objective, model, { timeoutMs: 30_000 });
  console.log(label, JSON.stringify(verdict));
}
