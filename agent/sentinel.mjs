// The sentinel: reads every Act of the vault, checks its ML-DSA-65 seal off-chain,
// recomputes the journal head, and freezes the agent (guardian role: revoke only,
// never move funds) as soon as an accepted act carries a seal that does not verify,
// or a seal that an earlier act already carried (replay).
// Replay detection needs the whole journal. If the acts read do not start at #0, have a gap,
// or do not lead to the vault's journalHead, the sentinel says it is blind and does not pretend.
// This is the off-chain half of a hybrid check (ECDSA on-chain + ML-DSA-65 seal),
// until QDay Phase 2 ships its ML-DSA-65 precompile and `payVerified` takes over.
//   node sentinel.mjs <vault> [--once] [--from <block>]
import { encodeAbiParameters, keccak256 } from "viem";
import { publicClient, wallet, artifact, verifySeal, pqKeys, CODES, KINDS, explorerTx } from "./common.mjs";
import { readActs } from "./acts.mjs";

const blockTimes = new Map(); // block number -> timestamp, kept across scans in watch mode
// the explorer index only describes the public Aevum chain: with a custom RPC (a local fork), read the RPC alone
const EXPLORER_API = process.env.AEVUM_EXPLORER ?? (process.env.AEVUM_RPC ? null : undefined);

export async function scan(vault, { fromBlock = 0n, act = true, log = console.log } = {}) {
  const { abi } = artifact();
  const { logs } = await readActs(publicClient, vault, { fromBlock, explorer: EXPLORER_API });
  const { publicKey } = pqKeys();
  let head = "0x" + "00".repeat(32);
  const findings = [];
  const seen = new Map(); // seal -> index of the first act that carried it (needs the whole history: fromBlock 0)
  // the history is whole only if the acts read are #0, #1, #2… with no gap
  const missing = [];
  logs.forEach((l, i) => { if (l.args.index !== logs[0].args.index + BigInt(i)) missing.push(l.args.index); });
  const partial = logs.length > 0 && (logs[0].args.index !== 0n || missing.length > 0);
  for (const l of logs) {
    const a = l.args;
    // 1. journal integrity: recompute the head exactly as the contract does
    if (!blockTimes.has(l.blockNumber)) blockTimes.set(l.blockNumber, (await publicClient.getBlock({ blockNumber: l.blockNumber })).timestamp);
    head = keccak256(
      encodeAbiParameters(
        [{ type: "bytes32" }, { type: "uint256" }, { type: "uint8" }, { type: "address" }, { type: "address" }, { type: "uint256" }, { type: "uint8" }, { type: "bytes32" }, { type: "uint256" }, { type: "uint256" }],
        [head, a.index, a.kind, a.agent, a.to, a.amount, a.code, a.seal, a.ref, blockTimes.get(l.blockNumber)],
      ),
    );
    // (with a partial history the head cannot be recomputed: one warning below, not one finding per act)
    if (head !== a.head && !partial) findings.push({ index: a.index, problem: "journal head mismatch", tx: l.transactionHash });
    // 2. seals: every act the agent initiated (pay / lock) that the vault accepted
    const kind = KINDS[a.kind];
    const accepted = CODES[a.code] === "OK" || CODES[a.code] === "HELD_FOR_REVIEW";
    if (kind === "pay" || kind === "lock") {
      // a seal signs one intent and may be used once: the contract does not remember seals, so the
      // sentinel does. A seal that already appeared in an earlier act, accepted or refused, is a replay.
      const first = seen.get(a.seal);
      if (first === undefined) seen.set(a.seal, a.index);
      if (accepted && first !== undefined) {
        findings.push({ index: a.index, agent: a.agent, problem: `replayed seal: first used in act #${first}`, tx: l.transactionHash });
      } else if (accepted) {
        const v = verifySeal(a.seal, publicKey, { to: a.to, amount: a.amount, agent: a.agent, vault, kind });
        if (!v.ok) findings.push({ index: a.index, agent: a.agent, problem: `forged seal: ${v.why}`, tx: l.transactionHash });
      }
    }
  }
  const onchain = await publicClient.readContract({ address: vault, abi, functionName: "journalHead" });
  const headOk = onchain === head;
  log(`sentinel: ${logs.length} acts, journal head ${headOk ? "matches" : "DOES NOT MATCH"} chain (${onchain.slice(0, 18)}…)`);
  // blind = the journal read is not the vault's whole journal: a seal first used in an act that was
  // not read cannot be recognised, so "no replay found" proves nothing. Nobody is frozen on this alone.
  const blind = partial || !headOk;
  if (blind) {
    const why = !logs.length ? "no act read" : logs[0].args.index !== 0n ? `first act read is #${logs[0].args.index}, not #0` : missing.length ? `gap before act #${missing[0]}` : "recomputed head differs from the vault's";
    log(`sentinel: HISTORY INCOMPLETE (${why}): replay detection is BLIND for earlier seals. Read from block 0.`);
  }

  const frozen = [];
  for (const f of findings) {
    log(`sentinel: act #${f.index} ${f.problem}  ${explorerTx(f.tx)}`);
    if (!act || !f.agent) continue;
    const s = await publicClient.readContract({ address: vault, abi, functionName: "sessions", args: [f.agent] });
    if (!s[3]) continue; // already revoked
    const hash = await wallet("guardian").writeContract({ address: vault, abi, functionName: "revokeSession", args: [f.agent] });
    const r = await publicClient.waitForTransactionReceipt({ hash });
    log(`sentinel: agent ${f.agent} FROZEN by guardian (block ${r.blockNumber})  ${explorerTx(hash)}`);
    frozen.push({ agent: f.agent, hash, block: r.blockNumber, act: f });
  }
  return { acts: logs.length, headOk, blind, findings, frozen };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const vault = process.argv[2];
  const fi = process.argv.indexOf("--from");
  const fromBlock = fi > 0 ? BigInt(process.argv[fi + 1]) : 0n;
  const once = process.argv.includes("--once");
  do {
    await scan(vault, { fromBlock });
    if (!once) await new Promise((r) => setTimeout(r, 5000));
  } while (!once);
}
