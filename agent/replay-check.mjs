// Seal replay, measured on a local chain (anvil), never on a public network.
// A thief who holds the agent's ECDSA key cannot forge an ML-DSA-65 seal, but the deployed
// contract does not remember seals: an old, valid seal pays again. This script shows the
// replay being accepted on-chain, then the sentinel catching it and the guardian freezing
// the agent.
//   anvil --chain-id 44005 --port 8599 &
//   AEVUM_RPC=http://127.0.0.1:8599 node replay-check.mjs
import { readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseEther, toHex, decodeEventLog } from "viem";
import { publicClient, wallet, account, artifact, erc20Abi, TUSD8, U, CODES, sealAct, pqKeys, pqPublicKeyHash, verifySeal, SEALS, ROOT } from "./common.mjs";
import { scan } from "./sentinel.mjs";

if (!/127\.0\.0\.1|localhost/.test(process.env.AEVUM_RPC ?? "")) {
  console.error("replay-check runs on a local chain only: set AEVUM_RPC=http://127.0.0.1:<port> (anvil).");
  process.exit(2);
}

const { abi, bytecode } = artifact();
const A = Object.fromEntries(["owner", "agent", "guardian", "supplier"].map((r) => [r, account(r).address]));
const C = U / 100n;
const sealsBefore = new Set(readdirSync(SEALS));
const rpc = (method, params) => publicClient.request({ method, params });

// local stand-ins: gas for the three actors, and a mock token at the tUSD8 address
for (const a of [A.owner, A.agent, A.guardian]) await rpc("anvil_setBalance", [a, toHex(parseEther("10"))]);
const mock = JSON.parse(readFileSync(join(ROOT, "out", "ImmuneVault.t.sol", "MockUSD8.json"), "utf8"));
await rpc("anvil_setCode", [TUSD8, mock.deployedBytecode.object]);
const mockAbi = [...erc20Abi, { name: "mint", type: "function", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [] }];

async function send(role, address, abi_, functionName, args) {
  const hash = await wallet(role).writeContract({ address, abi: abi_, functionName, args });
  const r = await publicClient.waitForTransactionReceipt({ hash });
  const act = r.logs.flatMap((l) => { try { return [decodeEventLog({ abi, ...l })]; } catch { return []; } }).find((e) => e.eventName === "Act");
  return { block: r.blockNumber, answer: act ? CODES[act.args.code] : r.status, index: act ? Number(act.args.index) : undefined };
}

const dep = await publicClient.waitForTransactionReceipt({ hash: await wallet("owner").deployContract({ abi, bytecode, args: [TUSD8, A.owner, A.guardian, 3, 600n, 6n * C] }) });
const vault = dep.contractAddress;
await send("owner", TUSD8, mockAbi, "mint", [vault, 50n * C]);
const validUntil = (await publicClient.getBlock()).timestamp + 7n * 86400n;
await send("owner", vault, abi, "grantSession", [A.agent, 10n * C, 30n * C, validUntil, pqPublicKeyHash(pqKeys().publicKey)]);
await send("owner", vault, abi, "setRecipient", [A.supplier, true]);

const out = [];
const say = (label, value) => { out.push([label, value]); console.log(`${label.padEnd(62)} ${value}`); };
const quiet = { log: () => {} };

// 1. the agent pays an invoice, with a fresh ML-DSA-65 seal
const { seal } = sealAct({ kind: "pay", vault, agent: A.agent, to: A.supplier, amount: 3n * C }, "INVOICE INV-1 — pay 0.03 tUSD8 to supplier");
const p1 = await send("agent", vault, abi, "pay", [A.supplier, 3n * C, seal]);
say("1. agent pays 0.03 with a fresh seal", `${p1.answer} (act #${p1.index})`);
const s1 = await scan(vault, { act: false, ...quiet });
say("   sentinel", `${s1.findings.length} finding(s)`);

// 2. the thief has the ECDSA key only: it resends the same payment with the same seal
const p2 = await send("agent", vault, abi, "pay", [A.supplier, 3n * C, seal]);
say("2. thief replays the same seal", `${p2.answer} on-chain (act #${p2.index})`);
const alone = verifySeal(seal, pqKeys().publicKey, { to: A.supplier, amount: 3n * C, agent: A.agent, vault, kind: "pay" });
say("   seal checked alone (what the sentinel did before)", alone.ok ? "valid: the replay was invisible" : alone.why);

// 3. the sentinel remembers seals: replay found, guardian revokes
const s2 = await scan(vault, quiet);
say("3. sentinel with replay detection", s2.findings.map((f) => `act #${f.index}: ${f.problem}`).join("; ") || "nothing found");
say("   guardian", s2.frozen.length ? `agent revoked, ${s2.frozen[0].block - p2.block} block(s) after the replay` : "no revocation");

// 4. after the freeze
const p3 = await send("agent", vault, abi, "pay", [A.supplier, 3n * C, seal]);
say("4. third use of the seal", p3.answer);
const paid = await publicClient.readContract({ address: TUSD8, abi: erc20Abi, functionName: "balanceOf", args: [A.supplier] });
say("   supplier received in total", `${(Number(paid) / 1e6).toFixed(2)} (0.03 legitimate + 0.03 replayed before the freeze)`);

// 5. the limit that remains: read from the replay's block only, the first use of the seal is out of sight
const s3 = await scan(vault, { fromBlock: p2.block, act: false, ...quiet });
const seenBlind = s3.findings.filter((f) => f.problem.startsWith("replayed seal")).length;
say("5. sentinel reading from the replay's block only", `${seenBlind} replay found, ${s3.blind ? "and it says HISTORY INCOMPLETE" : "and it does NOT warn"}`);

// this was a local rehearsal: do not leave its seals in evidence/
for (const f of readdirSync(SEALS)) if (!sealsBefore.has(f)) rmSync(join(SEALS, f));

const ok = p1.answer === "OK" && s1.findings.length === 0 && p2.answer === "OK" && alone.ok && s2.frozen.length === 1 && p3.answer === "REVOKED"
  && !s1.blind && !s2.blind && s3.blind && seenBlind === 0 && s3.frozen.length === 0;
console.log(ok ? "\nreplay-check: PASS (replay accepted on-chain, caught and frozen by the sentinel; a partial read is flagged as blind)" : "\nreplay-check: FAIL");
process.exit(ok ? 0 : 1);
