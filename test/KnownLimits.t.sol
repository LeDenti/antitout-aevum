// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ImmuneVault, IERC20} from "../src/ImmuneVault.sol";
import {MockUSD8, MockPQVerifier} from "./ImmuneVault.t.sol";

/// Known limits of the deployed contract, written as tests so that nobody has to take
/// the README's word for them. Each test passes today; each one names who closes the gap.
contract KnownLimitsTest is Test {
    MockUSD8 usd8;
    ImmuneVault vault;

    address owner = makeAddr("owner");
    address guardian = makeAddr("guardian");
    address agent = makeAddr("agent");
    address supplier = makeAddr("supplier");
    address freelancer = makeAddr("freelancer");

    uint128 constant U = 1e6;
    bytes32 constant PQKEY = keccak256("pq public key");

    function setUp() public {
        vm.warp(1_800_000_000);
        usd8 = new MockUSD8();
        vault = new ImmuneVault(IERC20(address(usd8)), owner, guardian, 3, 1 hours, 50 * U);
        usd8.mint(address(vault), 1_000 * U);
        vm.startPrank(owner);
        vault.grantSession(agent, 100 * U, 150 * U, uint64(block.timestamp + 7 days), PQKEY);
        vault.setRecipient(supplier, true);
        vault.setRecipient(freelancer, true);
        vm.stopPrank();
    }

    /// The contract does not remember seals: the same seal pays twice. A thief holding
    /// the agent's ECDSA key can therefore replay an old, valid seal (same payee, same
    /// amount), inside the caps. Closed off-chain: the sentinel flags any seal that
    /// appears in a second act and the guardian revokes the agent.
    function test_limit_same_seal_is_accepted_twice_onchain() public {
        bytes32 seal = keccak256("one sealed record");
        vm.startPrank(agent);
        assertEq(vault.pay(supplier, 20 * U, seal), vault.OK());
        assertEq(vault.pay(supplier, 20 * U, seal), vault.OK());
        vm.stopPrank();
        assertEq(usd8.balanceOf(supplier), 40 * U);
        (,, uint32 strikes,) = vault.health(agent);
        assertEq(strikes, 0, "an accepted replay leaves no strike");
    }

    /// A seal that was refused once (here: over the daily cap) is accepted later.
    function test_limit_refused_seal_is_accepted_later() public {
        bytes32 seal = keccak256("refused, then replayed");
        vm.startPrank(agent);
        for (uint256 i = 0; i < 3; i++) {
            assertEq(vault.pay(supplier, 40 * U, keccak256(abi.encode("fresh", i))), vault.OK());
        }
        assertEq(vault.pay(supplier, 40 * U, seal), vault.OVER_DAILY_CAP());
        vm.warp(block.timestamp + 25 hours);
        assertEq(vault.pay(supplier, 40 * U, seal), vault.OK());
        vm.stopPrank();
    }

    /// `payVerified` proves that the registered ML-DSA-65 key signed `record`, but the
    /// contract does not read the record: payee and amount are free. The sentinel checks
    /// that binding off-chain; binding it on-chain needs a structured record (roadmap).
    function test_limit_payVerified_does_not_bind_record_to_payment() public {
        MockPQVerifier v = new MockPQVerifier();
        bytes memory pk = "pq public key";
        bytes memory rec = "pay 1 tUSD8 to supplier";
        bytes memory sig = "signature";
        v.setGood(pk, rec, sig);
        vm.prank(owner);
        vault.setPQVerifier(v);

        vm.prank(agent);
        assertEq(vault.payVerified(freelancer, 30 * U, rec, pk, sig), vault.OK());
        assertEq(usd8.balanceOf(freelancer), 30 * U);
    }
}
